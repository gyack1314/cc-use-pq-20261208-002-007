import { randomUUID } from 'node:crypto';
import { fail, integer, oneOf, positiveLimit, shape, text, word } from '../support/values.js';
import { dutyHolders, knownRecipient, redirectRow } from './handover.js';

export function publishBulletin(store, config, now, body) {
  const row = store.run('INSERT INTO bulletins(reach, window_start, kind, incident, body) VALUES (?,?,?,?,?)',
    body.reach, body.windowStart, body.kind, body.incident ?? 0, JSON.stringify(body)
  );
  const id = Number(row.lastInsertRowid);
  for (const holder of dutyHolders(store, config, body.reach, body.kind, body.incident ?? 0)) {
    store.run("INSERT INTO deliveries(recipient, bulletin, state, attempt, due) VALUES (?,?,'pending',0,?)",
      holder, id, now);
  }
  return id;
}

function requireRecipient(store, config, value) {
  const recipient = word(value, 'recipient');
  if (!knownRecipient(store, config, recipient)) {
    fail('unknown-recipient', 'recipient has no duty assignment', 404);
  }
  return recipient;
}

function unresolved(store, recipient) {
  return store.get(
    "SELECT * FROM deliveries WHERE recipient = ? AND state IN ('pending','leased') ORDER BY bulletin LIMIT 1",
    recipient
  );
}

function deliveryResult(row) {
  return {
    recipient: row.recipient,
    bulletin: row.bulletin,
    state: row.state,
    attempt: row.attempt,
    due: row.due,
    leaseUntil: row.lease_until,
    reason: row.reason
  };
}

function endAttempt(store, config, row, outcome, note, now) {
  const exhausted = outcome !== 'ack' && row.attempt >= config.retryLimit;
  let state = outcome === 'ack' ? 'acknowledged' : exhausted ? 'exhausted' : 'pending';
  let due = state === 'pending' ? now + config.retryBaseMs * (2 ** (row.attempt - 1)) : now;
  store.run('UPDATE delivery_attempts SET resolved_at = ?, outcome = ?, note = ? WHERE token = ?',
    now, outcome, note, row.token);
  let reason = note;
  if (outcome !== 'ack') {
    const bulletin = store.get('SELECT reach, kind, incident FROM bulletins WHERE id = ?', row.bulletin);
    if (!dutyHolders(store, config, bulletin.reach, bulletin.kind, bulletin.incident).includes(row.recipient)) {
      // 交接后旧席位要求重试或认领到期：工作转交现任责任席位，而不是回到旧席位待办。
      const origin = redirectRow(store, config, { ...row, ...bulletin }, now);
      state = 'transferred';
      due = now;
      reason = 'handover:' + origin;
    }
  }
  if (state !== 'transferred') {
    store.run('UPDATE deliveries SET state = ?, due = ?, token = NULL, lease_until = NULL, reason = ? WHERE recipient = ? AND bulletin = ?',
      state, due, reason, row.recipient, row.bulletin
    );
  }
  store.audit(now, 'delivery-' + outcome, row.recipient + '/' + row.bulletin, {
    attempt: row.attempt, state, due, reason
  });
  return deliveryResult({ ...row, state, due, lease_until: null, reason });
}

function lease(store, row, config, now) {
  const token = randomUUID();
  const attempt = row.attempt + 1;
  const until = now + config.leaseMs;
  store.run("UPDATE deliveries SET state = 'leased', attempt = ?, lease_until = ?, token = ?, reason = NULL WHERE recipient = ? AND bulletin = ?",
    attempt, until, token, row.recipient, row.bulletin);
  store.run('INSERT INTO delivery_attempts(token, recipient, bulletin, number, leased_at, lease_until) VALUES (?,?,?,?,?,?)',
    token, row.recipient, row.bulletin, attempt, now, until);
  const { body } = store.get('SELECT body FROM bulletins WHERE id = ?', row.bulletin);
  store.audit(now, 'delivery-leased', row.recipient + '/' + row.bulletin, { attempt, until });
  return {
    delivery: { recipient: row.recipient, id: row.bulletin, token, attempt, leaseUntil: until, bulletin: JSON.parse(body) },
    readyAt: null
  };
}

export function claim(store, config, input, now) {
  shape(input, ['recipient'], [], 'duty claim');
  const recipient = requireRecipient(store, config, input.recipient);
  let row = unresolved(store, recipient);
  if (row?.state === 'leased') {
    if (row.lease_until > now) {
      return { delivery: null, readyAt: row.lease_until };
    }
    endAttempt(store, config, row, 'expired', 'lease expired', now);
    row = unresolved(store, recipient);
  }
  if (!row || row.due > now) {
    return { delivery: null, readyAt: row?.due ?? null };
  }
  return lease(store, row, config, now);
}

export function settle(store, config, input, now) {
  shape(input, ['recipient', 'token', 'outcome'], ['note'], 'duty settlement');
  const recipient = requireRecipient(store, config, input.recipient);
  const token = word(input.token, 'lease token');
  const outcome = oneOf(input.outcome, ['ack', 'retry'], 'outcome');
  const note = input.note === undefined ? null : text(input.note, 'settlement note');
  const attempt = store.get('SELECT * FROM delivery_attempts WHERE token = ? AND recipient = ?', token, recipient);
  if (!attempt) {
    fail('unknown-lease', 'no attempt matches this recipient and token', 404);
  }
  if (attempt.outcome === 'expired' || now < attempt.leased_at
      || (attempt.outcome === null && attempt.lease_until <= now)) {
    fail('expired-lease', 'delivery lease is no longer held', 409);
  }
  if (attempt.outcome !== null) {
    if (attempt.outcome !== outcome || attempt.note !== note) {
      fail('settlement-conflict', 'attempt has already been settled differently', 409);
    }
    return { duplicate: true, bulletin: attempt.bulletin, outcome };
  }
  const row = store.get("SELECT * FROM deliveries WHERE token = ? AND recipient = ? AND state = 'leased'", token, recipient);
  if (!row) {
    fail('expired-lease', 'delivery lease has been superseded', 409);
  }
  return { duplicate: false, outcome, delivery: endAttempt(store, config, row, outcome, note, now) };
}

export function deliveryHistory(store, config, input) {
  shape(input, ['recipient'], ['after', 'state', 'limit'], 'delivery query');
  const recipient = requireRecipient(store, config, input.recipient);
  const after = integer(input.after ?? 0, 'after bulletin');
  const limit = positiveLimit(input.limit ?? 50);
  const fields = 'SELECT deliveries.*, bulletins.body FROM deliveries JOIN bulletins ON bulletins.id = deliveries.bulletin';
  const filter = ' WHERE recipient = ? AND bulletin > ?';
  const order = ' ORDER BY bulletin LIMIT ?';
  const rows = input.state === undefined
    ? store.all(fields + filter + order, recipient, after, limit + 1)
    : store.all(fields + filter + ' AND state = ?' + order, recipient, after,
      oneOf(input.state, ['pending', 'leased', 'acknowledged', 'exhausted', 'transferred'], 'delivery state'), limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => ({ ...deliveryResult(row), body: JSON.parse(row.body) })),
    next: rows.length > limit ? page.at(-1).bulletin : null
  };
}

export function attemptHistory(store, config, input) {
  shape(input, ['recipient', 'bulletin'], [], 'attempt query');
  const recipient = requireRecipient(store, config, input.recipient);
  const bulletin = integer(input.bulletin, 'bulletin', 1);
  const row = store.get('SELECT * FROM deliveries WHERE recipient = ? AND bulletin = ?', recipient, bulletin);
  if (!row) {
    fail('missing-delivery', 'no bulletin for this recipient', 404);
  }
  const attempts = store.all(
    'SELECT number, leased_at, lease_until, resolved_at, outcome, note FROM delivery_attempts WHERE recipient = ? AND bulletin = ? ORDER BY number',
    recipient, bulletin
  );
  return {
    delivery: deliveryResult(row),
    attempts: attempts.map((entry) => ({
      number: entry.number, leasedAt: entry.leased_at, leaseUntil: entry.lease_until,
      resolvedAt: entry.resolved_at, outcome: entry.outcome, note: entry.note
    }))
  };
}

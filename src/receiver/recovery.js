import { canonical, distinct, fail, integer, list, shape, text, word } from '../support/values.js';
import { inspectBoot } from './clock.js';

const MAX_REQUEST = 512;

function getPlan(store, plan) {
  const header = store.get('SELECT * FROM recovery_plans WHERE id = ?', plan);
  if (!header) {
    fail('missing-recovery', 'no recovery request with this id', 404);
  }
  return header;
}

function compact(items) {
  const ranges = [];
  for (const { sequence } of items) {
    const last = ranges.at(-1);
    if (last && last.to + 1 === sequence) {
      last.to = sequence;
    } else {
      ranges.push({ from: sequence, to: sequence });
    }
  }
  return ranges;
}

function readItems(store, header) {
  return store.all(
    'SELECT item.*, frame.received_at AS archived_at FROM recovery_items item'
      + ' LEFT JOIN frames frame ON frame.device = ? AND frame.marker = ? AND frame.sequence = item.sequence'
      + ' WHERE item.plan = ? ORDER BY item.sequence',
    header.device, header.marker, header.id
  );
}

function reportState(store, header) {
  const items = readItems(store, header);
  const remaining = items.filter(({ arrived_at, declared_at }) => arrived_at === null && declared_at === null);
  const declarations = items.filter(({ declared_at }) => declared_at !== null);
  const missing = declarations.filter(({ arrived_at }) => arrived_at === null);
  const recovered = items.length - remaining.length - missing.length;
  const state = header.cancelled_at !== null ? 'cancelled'
    : remaining.length ? 'open' : missing.length ? 'partially-unavailable' : 'complete';
  return {
    id: header.id,
    device: header.device,
    boot: header.marker,
    openedAt: header.opened_at,
    requested: { from: header.first_sequence, to: header.last_sequence },
    state,
    targetFrames: items.length,
    recovered,
    outstanding: header.cancelled_at === null ? compact(remaining) : [],
    unavailable: compact(missing),
    cancelledAt: header.cancelled_at,
    cancelReason: header.cancel_reason,
    declarations: declarations.map((row) => ({
      sequence: row.sequence, at: row.declared_at, reason: row.note, laterReceivedAt: row.arrived_at
    })),
    afterCancellation: header.cancelled_at === null ? [] : items.filter(
      ({ arrived_at, archived_at }) => arrived_at === null && archived_at !== null
    ).map(({ sequence, archived_at }) => ({ sequence, receivedAt: archived_at }))
  };
}

function startFields(input) {
  shape(input, ['id', 'device', 'boot', 'from', 'to'], [], 'recovery request');
  const id = word(input.id, 'recovery id');
  const device = integer(input.device, 'device serial', 1, 0xffffffff);
  const boot = integer(input.boot, 'boot marker', 1, 0xffffffff);
  const from = integer(input.from, 'first sequence', 0, 0xffffffff);
  const to = integer(input.to, 'last sequence', from, Math.min(0xffffffff, from + MAX_REQUEST - 1));
  return { id, device, boot, from, to };
}

export function requestRecovery(store, input, config, now) {
  const { id, device, boot, from, to } = startFields(input);
  const existing = store.get('SELECT * FROM recovery_plans WHERE id = ?', id);
  if (existing) {
    if (existing.device !== device || existing.marker !== boot
        || existing.first_sequence !== from || existing.last_sequence !== to) {
      fail('recovery-conflict', 'request id already describes a different range', 409);
    }
    return { created: false, report: reportState(store, existing) };
  }
  const earlier = store.get(
    'SELECT p.id FROM recovery_plans p JOIN recovery_items i ON i.plan = p.id'
    + ' WHERE p.device = ? AND p.marker = ? AND p.cancelled_at IS NULL'
    + ' AND i.arrived_at IS NULL AND i.declared_at IS NULL LIMIT 1',
    device, boot
  );
  if (earlier) {
    fail('recovery-active', 'finish or cancel the current boot recovery request', 409);
  }
  const inventory = inspectBoot(store, device, boot, from, to);
  if (inventory.maxSequence === null || to > inventory.maxSequence) {
    fail('recovery-future', 'request can include only sequences up to the latest observed frame', 409);
  }
  store.run('INSERT INTO recovery_plans(id, device, marker, opened_at, first_sequence, last_sequence) VALUES (?,?,?,?,?,?)',
    id, device, boot, now, from, to);
  for (const interval of inventory.missing) {
    for (let sequence = interval.from; sequence <= interval.to; sequence += 1) {
      store.run('INSERT INTO recovery_items(plan, sequence) VALUES (?,?)', id, sequence);
    }
  }
  const header = getPlan(store, id);
  const report = reportState(store, header);
  store.audit(now, 'recovery-requested', id, {
    device, boot, range: report.requested, targetFrames: report.targetFrames
  });
  return { created: true, report };
}

export function noticeFrame(store, device, marker, sequence, receivedAt) {
  const result = store.run(
    'UPDATE recovery_items SET arrived_at = ? WHERE sequence = ? AND arrived_at IS NULL'
    + ' AND plan IN (SELECT id FROM recovery_plans WHERE device = ? AND marker = ? AND cancelled_at IS NULL)',
    receivedAt, sequence, device, marker
  );
  if (result.changes) {
    store.audit(receivedAt, 'recovery-frame-arrived', device + '/' + marker + '/' + sequence, { requests: result.changes });
  }
}

export function recordUnavailable(store, input, config, now) {
  shape(input, ['id', 'sequences', 'reason'], [], 'recovery disposition');
  const header = getPlan(store, word(input.id, 'recovery id'));
  if (header.cancelled_at !== null) {
    fail('recovery-cancelled', 'request was cancelled', 409);
  }
  const sequences = distinct(list(input.sequences, 'missing sequences', 1, MAX_REQUEST)
    .map((value) => integer(value, 'sequence', header.first_sequence, header.last_sequence)), 'missing sequences');
  const reason = text(input.reason, 'unavailable reason');
  const entries = new Map(readItems(store, header).map((row) => [row.sequence, row]));
  const changed = [];
  const alreadyReceived = [];
  for (const sequence of sequences) {
    const item = entries.get(sequence);
    if (!item) {
      fail('not-requested', 'sequence was never missing on this request', 409);
    }
    if (item.arrived_at !== null) {
      alreadyReceived.push(sequence);
      continue;
    }
    if (item.declared_at !== null) {
      if (item.note !== reason) {
        fail('unavailable-conflict', 'sequence already has a different disposition', 409);
      }
      continue;
    }
    store.run('UPDATE recovery_items SET declared_at = ?, note = ? WHERE plan = ? AND sequence = ?',
      now, reason, header.id, sequence);
    changed.push(sequence);
  }
  if (changed.length) {
    store.audit(now, 'recovery-unavailable', header.id, { sequences: changed, reason });
  }
  return { changed, alreadyReceived, report: reportState(store, header) };
}

export function cancelRecovery(store, input, config, now) {
  shape(input, ['id', 'reason'], [], 'recovery cancellation');
  const id = word(input.id, 'recovery id');
  const header = getPlan(store, id);
  const reason = text(input.reason, 'cancellation reason');
  if (header.cancelled_at !== null) {
    if (header.cancel_reason !== reason) {
      fail('cancellation-conflict', 'request was cancelled with a different reason', 409);
    }
    return { changed: false, report: reportState(store, header) };
  }
  if (reportState(store, header).state !== 'open') {
    fail('recovery-resolved', 'only an open request can be cancelled', 409);
  }
  store.run('UPDATE recovery_plans SET cancelled_at = ?, cancel_reason = ? WHERE id = ?', now, reason, id);
  store.audit(now, 'recovery-cancelled', id, { reason });
  return { changed: true, report: reportState(store, getPlan(store, id)) };
}

export function recoveryInfo(store, input) {
  shape(input, ['id'], [], 'recovery lookup');
  return reportState(store, getPlan(store, word(input.id, 'recovery id')));
}

export function outstandingForBoot(store, input) {
  shape(input, ['device', 'boot'], [], 'recovery work query');
  const device = integer(input.device, 'device serial', 1, 0xffffffff);
  const boot = integer(input.boot, 'boot marker', 1, 0xffffffff);
  const headers = store.all(
    'SELECT * FROM recovery_plans WHERE device = ? AND marker = ? AND cancelled_at IS NULL'
    + ' AND EXISTS (SELECT 1 FROM recovery_items WHERE plan = recovery_plans.id AND arrived_at IS NULL AND declared_at IS NULL)'
    + ' ORDER BY opened_at, id',
    device, boot
  );
  const open = headers.map((header) => reportState(store, header));
  const fingerprint = canonical(open.map(({ id, outstanding }) => ({ id, outstanding })));
  return { device, boot, open, workKey: Buffer.from(fingerprint).toString('base64url') };
}


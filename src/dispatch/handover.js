import { canonical, distinct, fail, integer, list, oneOf, positiveLimit, shape, text, word } from '../support/values.js';

// 交接后某河段的现任责任席位：部署值班的席位被已生效交接逐次替换。
export function recipientsFor(store, config, reach) {
  let holders = config.recipients.filter((recipient) => recipient.reaches.includes(reach))
    .map((recipient) => recipient.id);
  const rows = store.all(
    'SELECT hr.successors FROM handover_reaches hr JOIN handovers h ON h.id = hr.handover'
    + ' WHERE hr.reach = ? AND hr.applied_at IS NOT NULL'
    + ' ORDER BY hr.effective_at, h.filed_at, hr.handover',
    reach
  );
  for (const row of rows) {
    holders = JSON.parse(row.successors);
  }
  return holders;
}

export function knownRecipient(store, config, recipient) {
  if (config.recipients.some(({ id }) => id === recipient)) {
    return true;
  }
  return store.all('SELECT successors FROM handover_reaches')
    .some((row) => JSON.parse(row.successors).includes(recipient));
}

// 一条通知当前应由哪些席位办理：警情类通知跟随交接时记录的责任方，其余跟随河段现任责任席位。
export function dutyHolders(store, config, reach, kind, incident) {
  if (kind.startsWith('incident-')) {
    const record = store.get('SELECT holders FROM incident_duty WHERE reach = ? AND incident = ?', reach, incident);
    if (record) {
      return JSON.parse(record.holders);
    }
  }
  return recipientsFor(store, config, reach);
}

function latestHandoverForReach(store, reach) {
  const row = store.get(
    'SELECT hr.handover FROM handover_reaches hr JOIN handovers h ON h.id = hr.handover'
    + ' WHERE hr.reach = ? AND hr.applied_at IS NOT NULL'
    + ' ORDER BY hr.effective_at DESC, h.filed_at DESC, hr.handover DESC LIMIT 1',
    reach
  );
  return row ? row.handover : 'roster';
}

// 为接班席位补一条可领取的投递；已办结或仍在办理的投递不重复、不重开。
export function ensureLiveRow(store, recipient, bulletin, now, origin) {
  const existing = store.get('SELECT state FROM deliveries WHERE recipient = ? AND bulletin = ?', recipient, bulletin);
  if (existing) {
    if (existing.state !== 'transferred') {
      return false;
    }
    store.run(
      "UPDATE deliveries SET state = 'pending', attempt = 0, due = ?, token = NULL, lease_until = NULL, reason = ?"
      + ' WHERE recipient = ? AND bulletin = ?',
      now, 'handover:' + origin, recipient, bulletin
    );
    return true;
  }
  store.run("INSERT INTO deliveries(recipient, bulletin, state, attempt, due, reason) VALUES (?,?,'pending',0,?,?)",
    recipient, bulletin, now, 'handover:' + origin);
  return true;
}

// 把一条投递终止在原席位名下（留痕），并为现任责任席位补齐待办。
export function transferRow(store, row, holders, now, origin) {
  store.run(
    "UPDATE deliveries SET state = 'transferred', due = ?, token = NULL, lease_until = NULL, reason = ?"
    + ' WHERE recipient = ? AND bulletin = ?',
    now, 'handover:' + origin, row.recipient, row.bulletin
  );
  const created = [];
  for (const holder of holders) {
    if (ensureLiveRow(store, holder, row.bulletin, now, origin)) {
      created.push(holder);
    }
  }
  store.audit(now, 'delivery-transferred', row.recipient + '/' + row.bulletin, { to: created, handover: origin });
  return created;
}

// 认领到期或重试后，原席位已不再是责任方时，把办理结果引向现任责任席位。
export function redirectRow(store, config, row, now) {
  const holders = dutyHolders(store, config, row.reach, row.kind, row.incident);
  const origin = latestHandoverForReach(store, row.reach);
  transferRow(store, row, holders, now, origin);
  return origin;
}

function applyHandoverReach(store, config, item, now) {
  const prior = recipientsFor(store, config, item.reach);
  const successors = JSON.parse(item.successors);
  store.run('UPDATE handover_reaches SET applied_at = ? WHERE handover = ? AND reach = ?',
    now, item.handover, item.reach);
  let incident = null;
  const state = store.get('SELECT alarm, incident FROM watch_state WHERE reach = ?', item.reach);
  if (state.alarm !== 'clear') {
    const existing = store.get('SELECT holders FROM incident_duty WHERE reach = ? AND incident = ?',
      item.reach, state.incident);
    const holders = item.incident_mode === 'continue'
      ? (existing ? JSON.parse(existing.holders) : prior)
      : successors;
    if (existing) {
      store.run('UPDATE incident_duty SET holders = ?, source = ?, mode = ?, recorded_at = ? WHERE reach = ? AND incident = ?',
        canonical(holders), item.handover, item.incident_mode, now, item.reach, state.incident);
    } else {
      store.run('INSERT INTO incident_duty(reach, incident, holders, source, mode, recorded_at) VALUES (?,?,?,?,?,?)',
        item.reach, state.incident, canonical(holders), item.handover, item.incident_mode, now);
    }
    incident = { incident: state.incident, holders, mode: item.incident_mode };
  }
  const transferred = [];
  const created = [];
  const pending = store.all(
    "SELECT deliveries.recipient, deliveries.bulletin, bulletins.kind, bulletins.incident"
    + " FROM deliveries JOIN bulletins ON bulletins.id = deliveries.bulletin"
    + " WHERE bulletins.reach = ? AND deliveries.state = 'pending' ORDER BY deliveries.bulletin, deliveries.recipient",
    item.reach
  );
  for (const row of pending) {
    const holders = dutyHolders(store, config, item.reach, row.kind, row.incident);
    if (holders.includes(row.recipient)) {
      continue;
    }
    transferred.push({ bulletin: row.bulletin, from: row.recipient });
    for (const holder of transferRow(store, row, holders, now, item.handover)) {
      created.push({ bulletin: row.bulletin, to: holder });
    }
  }
  const effect = { prior, successors, incident, transferred, created };
  store.run('UPDATE handover_reaches SET effect = ? WHERE handover = ? AND reach = ?',
    canonical(effect), item.handover, item.reach);
  store.audit(now, 'handover-applied', item.handover + '/' + item.reach, effect);
}

function applyDueHandovers(store, config, now) {
  const due = store.all(
    'SELECT hr.* FROM handover_reaches hr JOIN handovers h ON h.id = hr.handover'
    + ' WHERE hr.applied_at IS NULL AND h.withdrawn_at IS NULL AND hr.effective_at <= ?'
    + ' ORDER BY hr.effective_at, h.filed_at, hr.handover, hr.reach',
    now
  );
  for (const item of due) {
    applyHandoverReach(store, config, item, now);
  }
}

// 旧席位认领已到期而责任已经转移的投递，在此终止并转交现任责任席位；
// 责任未变的到期认领仍由原席位下次领取时按既有流程处理。
function redirectExpiredLeases(store, config, now) {
  const rows = store.all(
    "SELECT deliveries.recipient, deliveries.bulletin, deliveries.token, deliveries.attempt,"
    + " bulletins.reach, bulletins.kind, bulletins.incident"
    + " FROM deliveries JOIN bulletins ON bulletins.id = deliveries.bulletin"
    + " WHERE deliveries.state = 'leased' AND deliveries.lease_until <= ?"
    + ' ORDER BY deliveries.bulletin, deliveries.recipient',
    now
  );
  for (const row of rows) {
    if (dutyHolders(store, config, row.reach, row.kind, row.incident).includes(row.recipient)) {
      continue;
    }
    store.run("UPDATE delivery_attempts SET resolved_at = ?, outcome = 'expired', note = 'lease expired' WHERE token = ?",
      now, row.token);
    store.audit(now, 'delivery-expired', row.recipient + '/' + row.bulletin, {
      attempt: row.attempt, state: 'transferred', reason: 'lease expired'
    });
    redirectRow(store, config, row, now);
  }
}

// 每个值班相关操作开工前对齐交接状态：先生效到期的交接，再归位逾期的认领。
export function syncDuty(store, config, now) {
  applyDueHandovers(store, config, now);
  redirectExpiredLeases(store, config, now);
}

function getHandover(store, id) {
  const handover = store.get('SELECT * FROM handovers WHERE id = ?', id);
  if (!handover) {
    fail('missing-handover', 'no handover filed with this id', 404);
  }
  return handover;
}

function handoverView(store, handover) {
  const reaches = store.all(
    'SELECT * FROM handover_reaches WHERE handover = ? ORDER BY effective_at, reach', handover.id
  ).map((row) => ({
    reach: row.reach,
    successors: JSON.parse(row.successors),
    effectiveAt: row.effective_at,
    incidentMode: row.incident_mode,
    appliedAt: row.applied_at,
    effect: row.effect === null ? null : JSON.parse(row.effect)
  }));
  return {
    id: handover.id,
    reason: handover.reason,
    filedAt: handover.filed_at,
    withdrawnAt: handover.withdrawn_at,
    withdrawReason: handover.withdraw_reason,
    reaches
  };
}

function readSuccessors(value) {
  const successors = Array.isArray(value)
    ? list(value, 'successors', 1, 8).map((entry) => word(entry, 'successor'))
    : [word(value, 'successor')];
  return distinct(successors, 'successors');
}

export function fileHandover(store, config, input, now) {
  shape(input, ['id', 'reason', 'reaches'], [], 'handover filing');
  const id = word(input.id, 'handover id');
  const reason = text(input.reason, 'handover reason');
  const reaches = list(input.reaches, 'handover reaches', 1, 24).map((entry) => {
    shape(entry, ['reach', 'to', 'effectiveAt'], ['incident'], 'handover reach');
    const reach = word(entry.reach, 'reach');
    if (!config.reaches.some((policy) => policy.id === reach)) {
      fail('unknown-reach', 'unknown monitored reach', 404);
    }
    return {
      reach,
      to: readSuccessors(entry.to),
      effectiveAt: integer(entry.effectiveAt, 'handover effective time'),
      incident: entry.incident === undefined ? 'transfer' : oneOf(entry.incident, ['continue', 'transfer'], 'incident mode')
    };
  });
  distinct(reaches.map(({ reach }) => reach), 'handover reaches');
  const document = canonical({ id, reason, reaches });
  const existing = store.get('SELECT * FROM handovers WHERE id = ?', id);
  if (existing) {
    if (existing.document !== document) {
      fail('handover-conflict', 'handover id already describes a different filing', 409);
    }
    return { created: false, handover: handoverView(store, existing) };
  }
  store.run('INSERT INTO handovers(id, reason, filed_at, document) VALUES (?,?,?,?)', id, reason, now, document);
  for (const entry of reaches) {
    store.run(
      'INSERT INTO handover_reaches(handover, reach, successors, effective_at, incident_mode) VALUES (?,?,?,?,?)',
      id, entry.reach, canonical(entry.to), entry.effectiveAt, entry.incident
    );
  }
  store.audit(now, 'handover-filed', id, { reason, reaches });
  applyDueHandovers(store, config, now);
  return { created: true, handover: handoverView(store, getHandover(store, id)) };
}

export function withdrawHandover(store, config, input, now) {
  shape(input, ['id', 'reason'], [], 'handover withdrawal');
  const id = word(input.id, 'handover id');
  const reason = text(input.reason, 'withdrawal reason');
  const handover = getHandover(store, id);
  if (handover.withdrawn_at !== null) {
    if (handover.withdraw_reason !== reason) {
      fail('withdrawal-conflict', 'handover was withdrawn with a different reason', 409);
    }
    return { changed: false, handover: handoverView(store, handover) };
  }
  const remaining = store.get(
    'SELECT count(*) AS pending FROM handover_reaches WHERE handover = ? AND applied_at IS NULL', id
  ).pending;
  if (!remaining) {
    fail('handover-concluded', 'every reach of this handover is already effective', 409);
  }
  store.run('UPDATE handovers SET withdrawn_at = ?, withdraw_reason = ? WHERE id = ?', now, reason, id);
  store.audit(now, 'handover-withdrawn', id, { reason, remainingReaches: remaining });
  return { changed: true, handover: handoverView(store, getHandover(store, id)) };
}

export function handoverInfo(store, input) {
  shape(input, ['id'], [], 'handover lookup');
  return handoverView(store, getHandover(store, word(input.id, 'handover id')));
}

export function handoverList(store, input) {
  shape(input, [], ['after', 'limit'], 'handover list');
  const after = input.after === undefined ? 0
    : store.get('SELECT rowid FROM handovers WHERE id = ?', word(input.after, 'after handover'))?.rowid;
  if (after === undefined) {
    fail('missing-handover', 'no handover filed with this id', 404);
  }
  const limit = positiveLimit(input.limit ?? 50);
  const rows = store.all('SELECT * FROM handovers WHERE rowid > ? ORDER BY rowid LIMIT ?', after, limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => handoverView(store, row)),
    next: rows.length > limit ? page.at(-1).id : null
  };
}

// 值班主管核对当前责任：每河段现任席位、在办警情归属、有效认领与巡查任务。
export function dutyStatus(store, config, input, now) {
  shape(input, [], ['reach'], 'duty query');
  const reach = input.reach === undefined ? null : word(input.reach, 'reach');
  const policies = config.reaches.filter((policy) => reach === null || policy.id === reach);
  if (!policies.length) {
    fail('unknown-reach', 'unknown monitored reach', 404);
  }
  const reaches = policies.map((policy) => {
    const state = store.get('SELECT * FROM watch_state WHERE reach = ?', policy.id);
    const holders = recipientsFor(store, config, policy.id);
    const active = state.alarm === 'clear' ? null : state.incident;
    let incidentDuty = null;
    if (active !== null) {
      const record = store.get('SELECT * FROM incident_duty WHERE reach = ? AND incident = ?', policy.id, active);
      incidentDuty = {
        incident: active,
        holders: record ? JSON.parse(record.holders) : holders,
        source: record ? record.source : 'roster',
        mode: record ? record.mode : null
      };
    }
    const leased = store.all(
      "SELECT deliveries.recipient, deliveries.bulletin, deliveries.attempt, deliveries.lease_until"
      + " FROM deliveries JOIN bulletins ON bulletins.id = deliveries.bulletin"
      + " WHERE bulletins.reach = ? AND deliveries.state = 'leased' AND deliveries.lease_until > ?"
      + ' ORDER BY deliveries.bulletin, deliveries.recipient',
      policy.id, now
    ).map((row) => ({
      recipient: row.recipient, bulletin: row.bulletin, attempt: row.attempt, leaseUntil: row.lease_until
    }));
    const patrols = store.all(
      'SELECT p.id, p.assignee, p.state, p.proof_at, i.incident, i.confirmed_at, i.confirmed_by'
      + ' FROM patrol_items i JOIN patrols p ON p.id = i.patrol WHERE i.reach = ? ORDER BY p.id',
      policy.id
    ).map((row) => ({
      id: row.id,
      assignee: row.assignee,
      incident: row.incident,
      state: row.state,
      proofAt: row.proof_at,
      confirmedAt: row.confirmed_at,
      confirmedBy: row.confirmed_by
    }));
    const pendingHandovers = store.all(
      'SELECT hr.handover, hr.effective_at, hr.successors, hr.incident_mode'
      + ' FROM handover_reaches hr JOIN handovers h ON h.id = hr.handover'
      + ' WHERE hr.reach = ? AND hr.applied_at IS NULL AND h.withdrawn_at IS NULL'
      + ' ORDER BY hr.effective_at, hr.handover',
      policy.id
    ).map((row) => ({
      handover: row.handover,
      effectiveAt: row.effective_at,
      successors: JSON.parse(row.successors),
      incidentMode: row.incident_mode
    }));
    return {
      reach: policy.id,
      holders,
      alarm: state.alarm,
      activeIncident: active,
      incidentDuty,
      leased,
      patrols,
      pendingHandovers
    };
  });
  return { now, reaches };
}

import { canonical, distinct, fail, integer, list, positiveLimit, shape, text, word } from '../support/values.js';
import { dutyHolders, recipientsFor } from './handover.js';

const MAX_PROOF_DOCUMENT = 4000;

// 进入人工巡查且巡查未被确认的警情，挂起自动解除。
export function patrolBlocksClearing(store, reach, incident) {
  return Boolean(store.get(
    'SELECT 1 AS blocked FROM patrol_items WHERE reach = ? AND incident = ? AND confirmed_at IS NULL LIMIT 1',
    reach, incident
  ));
}

function getPatrol(store, id) {
  const patrol = store.get('SELECT * FROM patrols WHERE id = ?', id);
  if (!patrol) {
    fail('missing-patrol', 'no patrol task with this id', 404);
  }
  return patrol;
}

function patrolView(store, patrol) {
  const items = store.all('SELECT * FROM patrol_items WHERE patrol = ? ORDER BY reach', patrol.id);
  return {
    id: patrol.id,
    assignee: patrol.assignee,
    note: patrol.note,
    dispatchedAt: patrol.dispatched_at,
    state: patrol.state,
    proof: patrol.proof === null ? null : JSON.parse(patrol.proof),
    proofAt: patrol.proof_at,
    items: items.map((item) => ({
      reach: item.reach,
      incident: item.incident,
      confirmedAt: item.confirmed_at,
      confirmedBy: item.confirmed_by,
      note: item.note
    }))
  };
}

function readItems(input) {
  const items = list(input, 'patrol items', 1, 12).map((entry) => {
    shape(entry, ['reach'], ['incident'], 'patrol item');
    return {
      reach: word(entry.reach, 'reach'),
      incident: entry.incident === undefined ? null : integer(entry.incident, 'incident', 1)
    };
  });
  distinct(items.map(({ reach }) => reach), 'patrol reaches');
  return items;
}

function resolveItems(store, config, items) {
  return items.map(({ reach, incident }) => {
    if (!config.reaches.some((policy) => policy.id === reach)) {
      fail('unknown-reach', 'unknown monitored reach', 404);
    }
    const state = store.get('SELECT alarm, incident FROM watch_state WHERE reach = ?', reach);
    const active = state.alarm === 'clear' ? null : state.incident;
    const resolved = incident === null ? active : incident;
    if (resolved === null || resolved !== active) {
      fail('patrol-incident', 'reach has no such active incident', 409);
    }
    return { reach, incident: resolved };
  });
}

export function dispatchPatrol(store, config, input, now) {
  shape(input, ['id', 'assignee', 'items'], ['note'], 'patrol dispatch');
  const id = word(input.id, 'patrol id');
  const assignee = word(input.assignee, 'patrol assignee');
  const note = input.note === undefined ? null : text(input.note, 'patrol note');
  const items = readItems(input.items);
  const document = canonical({ id, assignee, items, note });
  const existing = store.get('SELECT * FROM patrols WHERE id = ?', id);
  if (existing) {
    if (existing.document !== document) {
      fail('patrol-conflict', 'patrol id already describes a different task', 409);
    }
    return { created: false, patrol: patrolView(store, existing) };
  }
  const resolved = resolveItems(store, config, items);
  for (const { reach, incident } of resolved) {
    if (!recipientsFor(store, config, reach).includes(assignee)) {
      fail('unqualified-assignee', 'assignee is not currently responsible for ' + reach, 409);
    }
    if (store.get('SELECT patrol FROM patrol_items WHERE reach = ? AND incident = ?', reach, incident)) {
      fail('patrol-duplicate-incident', 'incident already has a patrol task', 409);
    }
  }
  store.run("INSERT INTO patrols(id, assignee, note, dispatched_at, document, state) VALUES (?,?,?,?,?,'dispatched')",
    id, assignee, note, now, document);
  for (const { reach, incident } of resolved) {
    store.run('INSERT INTO patrol_items(patrol, reach, incident) VALUES (?,?,?)', id, reach, incident);
  }
  store.audit(now, 'patrol-dispatched', id, { assignee, items: resolved });
  return { created: true, patrol: patrolView(store, getPatrol(store, id)) };
}

function readProof(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail('invalid-input', 'patrol proof must be an object');
  }
  const document = canonical(value);
  if (document.length > MAX_PROOF_DOCUMENT) {
    fail('invalid-input', 'patrol proof is too large');
  }
  return document;
}

export function submitProof(store, config, input, now) {
  shape(input, ['id', 'proof'], [], 'patrol proof');
  const id = word(input.id, 'patrol id');
  const patrol = getPatrol(store, id);
  const proof = readProof(input.proof);
  if (patrol.proof !== null) {
    if (patrol.proof !== proof) {
      fail('proof-conflict', 'patrol already has a different proof', 409);
    }
    return { duplicate: true, patrol: patrolView(store, patrol) };
  }
  store.run("UPDATE patrols SET proof = ?, proof_at = ?, state = 'proved' WHERE id = ?", proof, now, id);
  store.audit(now, 'patrol-proof', id, { assignee: patrol.assignee, proofAt: now });
  return { duplicate: false, patrol: patrolView(store, getPatrol(store, id)) };
}

export function confirmPatrol(store, config, input, now) {
  shape(input, ['id', 'reach', 'by'], ['note'], 'patrol confirmation');
  const id = word(input.id, 'patrol id');
  const reach = word(input.reach, 'reach');
  const by = word(input.by, 'confirmer');
  const note = input.note === undefined ? null : text(input.note, 'confirmation note');
  const patrol = getPatrol(store, id);
  const item = store.get('SELECT * FROM patrol_items WHERE patrol = ? AND reach = ?', id, reach);
  if (!item) {
    fail('missing-patrol-item', 'patrol does not cover this reach', 404);
  }
  if (item.confirmed_at !== null) {
    if (item.confirmed_by !== by || item.note !== note) {
      fail('confirm-conflict', 'patrol item was already confirmed differently', 409);
    }
    return { duplicate: true, patrol: patrolView(store, patrol) };
  }
  if (patrol.proof_at === null) {
    fail('proof-required', 'patrol proof has not been submitted', 409);
  }
  if (!dutyHolders(store, config, reach, 'incident-opened', item.incident).includes(by)) {
    fail('not-responsible', 'confirmer is not responsible for this incident', 403);
  }
  store.run('UPDATE patrol_items SET confirmed_at = ?, confirmed_by = ?, note = ? WHERE patrol = ? AND reach = ?',
    now, by, note, id, reach);
  const remaining = store.get(
    'SELECT count(*) AS open FROM patrol_items WHERE patrol = ? AND confirmed_at IS NULL', id
  ).open;
  if (!remaining) {
    store.run("UPDATE patrols SET state = 'confirmed' WHERE id = ?", id);
  }
  store.audit(now, 'patrol-confirmed', id + '/' + reach, { incident: item.incident, by, note });
  return { duplicate: false, patrol: patrolView(store, getPatrol(store, id)) };
}

export function patrolInfo(store, input) {
  shape(input, ['id'], [], 'patrol lookup');
  return patrolView(store, getPatrol(store, word(input.id, 'patrol id')));
}

export function patrolList(store, input) {
  shape(input, [], ['reach', 'after', 'limit'], 'patrol list');
  const reach = input.reach === undefined ? null : word(input.reach, 'reach');
  if (reach !== null && !store.get('SELECT reach FROM watch_state WHERE reach = ?', reach)) {
    fail('unknown-reach', 'unknown monitored reach', 404);
  }
  const after = input.after === undefined ? 0
    : store.get('SELECT rowid FROM patrols WHERE id = ?', word(input.after, 'after patrol'))?.rowid;
  if (after === undefined) {
    fail('missing-patrol', 'no patrol task with this id', 404);
  }
  const limit = positiveLimit(input.limit ?? 50);
  const rows = reach === null
    ? store.all('SELECT * FROM patrols WHERE rowid > ? ORDER BY rowid LIMIT ?', after, limit + 1)
    : store.all(
      'SELECT p.* FROM patrols p WHERE p.rowid > ?'
      + ' AND EXISTS (SELECT 1 FROM patrol_items i WHERE i.patrol = p.id AND i.reach = ?)'
      + ' ORDER BY p.rowid LIMIT ?',
      after, reach, limit + 1
    );
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => patrolView(store, row)),
    next: rows.length > limit ? page.at(-1).id : null
  };
}

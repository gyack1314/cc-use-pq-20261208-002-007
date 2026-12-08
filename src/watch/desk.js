import { fail, integer, shape, word } from '../support/values.js';
import { readWindow } from './evidence.js';
import { stateView } from './state.js';

export function dashboard(store, config, input, now) {
  shape(input, [], ['reach'], 'watch query');
  const reach = input.reach === undefined ? null : word(input.reach, 'reach');
  const policies = config.reaches.filter((policy) => reach === null || policy.id === reach);
  if (!policies.length) {
    fail('unknown-reach', 'unknown monitored reach', 404);
  }
  const reaches = policies.map((policy) => {
    const row = store.get('SELECT * FROM watch_state WHERE reach = ?', policy.id);
    const state = stateView(row);
    const from = row.next_start;
    const end = from + config.windowMs;
    const last = store.get('SELECT start, end, signal, sealed_at FROM sealed_windows WHERE reach = ? ORDER BY start DESC LIMIT 1',
      policy.id);
    const oldest = store.get("SELECT min(bulletins.window_start) AS start FROM deliveries JOIN bulletins"
      + " ON deliveries.bulletin = bulletins.id WHERE bulletins.reach = ? AND deliveries.state IN ('pending','leased')",
      policy.id).start;
    return {
      ...state,
      mostRecent: last ? { start: last.start, end: last.end, signal: last.signal, sealedAt: last.sealed_at } : null,
      oldestUnresolvedBulletinWindow: oldest,
      dueWindows: Math.max(0, Math.floor((now - config.latenessMs - from) / config.windowMs)),
      collecting: { from, to: end, eligibleToSealAt: end + config.latenessMs }
    };
  });
  return { now, reaches };
}

export function preview(store, config, input, now) {
  shape(input, ['reach'], ['asOf'], 'preview query');
  const reach = word(input.reach, 'reach');
  const policy = config.reaches.find(({ id }) => id === reach);
  if (!policy) {
    fail('unknown-reach', 'unknown monitored reach', 404);
  }
  const asOf = integer(input.asOf ?? now, 'preview end', 0, now);
  const row = store.get('SELECT * FROM watch_state WHERE reach = ?', reach);
  const start = row.next_start;
  const end = start + config.windowMs;
  if (asOf < start) {
    return { reach, start, end, asOf, status: 'scheduled', evidence: null };
  }
  const evidence = readWindow(store, policy, config, start, Math.min(end, asOf + 1));
  return { reach, start, end, asOf, status: 'collecting', evidence };
}


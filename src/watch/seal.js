import { compare, fail, integer, positiveLimit, shape, timeRange, word } from '../support/values.js';
import { publishBulletin } from '../dispatch/outbox.js';
import { patrolBlocksClearing } from '../dispatch/patrol.js';
import { surveyAt } from '../survey/catalog.js';
import { readWindow } from './evidence.js';
import { decide, stateView } from './state.js';

const MAX_WINDOW_PAGE = 200;
const CLOSE_CAP = 48;
const WINDOW_RANGE = 32 * 86400000;

function sealWindow(store, config, policy, previous, now) {
  const start = previous.next_start;
  const end = start + config.windowMs;
  const evidence = readWindow(store, policy, config, start, end);
  const hold = previous.alarm !== 'clear' && patrolBlocksClearing(store, policy.id, previous.incident);
  const { next, changes } = decide(previous, evidence.signal, policy, hold);
  next.next_start = end;
  const state = stateView(next);
  const detail = { ...evidence, state, changes };
  store.run('INSERT INTO sealed_windows(reach, start, end, sealed_at, signal, detail) VALUES (?,?,?,?,?,?)',
    policy.id, start, end, now, detail.signal, JSON.stringify(detail));
  store.run('UPDATE watch_state SET next_start = ?, alarm = ?, missing = ?, rise_count = ?, clear_count = ?, incident = ? WHERE reach = ?',
    end, next.alarm, next.missing, next.rise_count, next.clear_count, next.incident, policy.id);
  const bulletinIds = changes.map((kind) => publishBulletin(store, config, now, {
    reach: policy.id,
    windowStart: start,
    windowEnd: end,
    kind,
    incident: kind.startsWith('incident-') ? next.incident : state.activeIncident,
    alarm: state.alarm,
    signal: evidence.signal,
    measures: evidence.measures
  }));
  store.audit(now, 'window-sealed', policy.id + '/' + start, {
    signal: evidence.signal, alarm: next.alarm, bulletinIds
  });
  return {
    next,
    summary: { reach: policy.id, start, end, signal: detail.signal, alarm: next.alarm, bulletinIds }
  };
}

function chooseReach(states, through, windowMs) {
  const due = [...states.values()].filter((state) => state.next_start + windowMs <= through);
  due.sort((a, b) => a.next_start - b.next_start || compare(a.reach, b.reach));
  return due[0];
}

export function closeWindows(store, config, input, now) {
  shape(input, [], ['through', 'limit'], 'close request');
  const limit = positiveLimit(input.limit ?? CLOSE_CAP, CLOSE_CAP);
  const through = Math.min(integer(input.through ?? now, 'close through'), now - config.latenessMs);
  if (!surveyAt(store, config.startAt)) {
    fail('survey-required', 'release the initial survey before sealing observations', 409);
  }
  const policies = new Map(config.reaches.map((policy) => [policy.id, policy]));
  const states = new Map(store.all('SELECT * FROM watch_state').map((row) => [row.reach, row]));
  const windows = [];
  for (let index = 0; index < limit; index += 1) {
    const previous = chooseReach(states, through, config.windowMs);
    if (!previous) {
      break;
    }
    const { next, summary } = sealWindow(store, config, policies.get(previous.reach), previous, now);
    states.set(previous.reach, next);
    windows.push(summary);
  }
  return {
    through,
    windows,
    more: Boolean(chooseReach(states, through, config.windowMs))
  };
}

export function windowsForReach(store, input) {
  shape(input, ['reach', 'from', 'to'], ['after', 'limit'], 'window query');
  const reach = word(input.reach, 'reach');
  if (!store.get('SELECT reach FROM watch_state WHERE reach = ?', reach)) {
    fail('unknown-reach', 'unknown monitored reach', 404);
  }
  const [from, to] = timeRange(input.from, input.to, WINDOW_RANGE);
  const after = integer(input.after ?? from - 1, 'after', from - 1, to - 1);
  const limit = positiveLimit(input.limit ?? 30, MAX_WINDOW_PAGE);
  const rows = store.all(
    'SELECT start, end, sealed_at, detail FROM sealed_windows WHERE reach = ? AND start >= ? AND start < ? AND start > ? ORDER BY start LIMIT ?',
    reach, from, to, after, limit + 1
  );
  const page = rows.slice(0, limit);
  return {
    reach,
    items: page.map((row) => ({
      start: row.start,
      end: row.end,
      sealedAt: row.sealed_at,
      ...JSON.parse(row.detail)
    })),
    next: rows.length > limit ? page.at(-1).start : null
  };
}


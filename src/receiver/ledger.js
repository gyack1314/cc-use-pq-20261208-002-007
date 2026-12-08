import { fail, integer, oneOf, positiveLimit, shape, timeRange, word } from '../support/values.js';

const MAX_RANGE = 8 * 86400000;

function sampleView(row) {
  return {
    device: row.device,
    boot: row.marker,
    channel: row.channel,
    tick: row.tick,
    sequence: row.sequence,
    capturedAt: row.captured_at,
    revision: row.revision,
    station: row.station,
    reach: row.reach,
    metric: row.metric,
    raw: row.raw,
    flags: row.flags,
    value: row.value,
    reason: row.reason,
    late: Boolean(row.late)
  };
}

function sampleCursor(cursor, from, to) {
  if (cursor === undefined) {
    return [from, 0, 0, 0, 0];
  }
  if (typeof cursor !== 'string' || !/^\d+(\/\d+){4}$/.test(cursor)) {
    fail('invalid-cursor', 'malformed sample cursor');
  }
  const [stamp, device, marker, tick, channel] = cursor.split('/').map(Number);
  integer(stamp, 'cursor time', from, to - 1);
  integer(device, 'cursor serial', 1, 0xffffffff);
  integer(marker, 'cursor boot', 1, 0xffffffff);
  integer(tick, 'cursor tick', 0, 604799999);
  integer(channel, 'cursor channel', 1, 63);
  return [stamp, device, marker, tick, channel];
}

export function observationLedger(store, input) {
  shape(input, ['from', 'to'], ['station', 'reach', 'metric', 'status', 'limit', 'cursor'], 'observation query');
  const [from, to] = timeRange(input.from, input.to, MAX_RANGE);
  const limit = positiveLimit(input.limit ?? 100);
  const after = sampleCursor(input.cursor, from, to);
  const terms = ['captured_at >= ?', 'captured_at < ?', '(captured_at, device, marker, tick, channel) > (?,?,?,?,?)'];
  const parameters = [from, to, ...after];
  for (const field of ['station', 'reach', 'metric']) {
    if (input[field] !== undefined) {
      const value = field === 'metric' ? oneOf(input.metric, ['stage', 'rain'], 'metric') : word(input[field], field);
      terms.push(field + ' = ?');
      parameters.push(value);
    }
  }
  const allowed = {
    usable: '(reason IS NULL AND late = 0)',
    rejected: 'reason IS NOT NULL',
    late: 'late = 1'
  };
  if (input.status !== undefined) {
    terms.push(allowed[oneOf(input.status, Object.keys(allowed), 'observation status')]);
  }
  const rows = store.all(
    'SELECT * FROM samples WHERE ' + terms.join(' AND ')
    + ' ORDER BY captured_at, device, marker, tick, channel LIMIT ?',
    ...parameters, limit + 1
  );
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(sampleView),
    next: rows.length > limit ? [last.captured_at, last.device, last.marker, last.tick, last.channel].join('/') : null
  };
}

export function auditLedger(store, input) {
  shape(input, [], ['after', 'kind', 'limit'], 'audit query');
  const after = integer(input.after ?? 0, 'after');
  const limit = positiveLimit(input.limit ?? 100);
  const kind = input.kind === undefined ? null : word(input.kind, 'audit kind');
  const rows = kind === null
    ? store.all('SELECT * FROM audit WHERE id > ? ORDER BY id LIMIT ?', after, limit + 1)
    : store.all('SELECT * FROM audit WHERE id > ? AND kind = ? ORDER BY id LIMIT ?', after, kind, limit + 1);
  const page = rows.slice(0, limit);
  return {
    items: page.map((row) => ({ ...row, detail: JSON.parse(row.detail) })),
    next: rows.length > limit ? page.at(-1).id : null
  };
}


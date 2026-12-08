import { digest, fail, integer, oneOf, positiveLimit, shape, word } from '../support/values.js';
import { decodeFrame } from '../wire/burst.js';

function storedWindow(store, reach, start) {
  const row = store.get('SELECT * FROM sealed_windows WHERE reach = ? AND start = ?', reach, start);
  if (!row) {
    fail('unsealed-window', 'no sealed evidence for that window', 404);
  }
  return row;
}

function referencedFrame(store, pointer) {
  const frame = store.get(
    'SELECT raw, digest, received_at FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
    pointer.device, pointer.boot, pointer.sequence
  );
  if (!frame) {
    fail('evidence-missing', 'sealed evidence references a missing frame', 500);
  }
  const raw = Buffer.from(frame.raw);
  if (digest(raw) !== frame.digest) {
    fail('evidence-digest', 'archived frame digest does not match', 500);
  }
  const decoded = decodeFrame(raw);
  if (decoded.device !== pointer.device || decoded.boot !== pointer.boot || decoded.sequence !== pointer.sequence) {
    fail('evidence-mismatch', 'archived frame identity does not match the sealed evidence', 500);
  }
  return { frame, decoded };
}

function checkCandidate(store, pointer) {
  const { frame, decoded } = referencedFrame(store, pointer);
  const sample = decoded.samples.find((entry) => entry.channel === pointer.channel && entry.tick === pointer.tick);
  const observation = store.get(
    'SELECT * FROM samples WHERE device = ? AND marker = ? AND channel = ? AND tick = ?',
    pointer.device, pointer.boot, pointer.channel, pointer.tick
  );
  if (!sample || !observation || observation.sequence !== pointer.sequence
      || sample.raw !== observation.raw || sample.flags !== observation.flags
      || observation.revision !== pointer.revision || observation.captured_at !== pointer.capturedAt
      || observation.value !== pointer.value || observation.reason !== null || observation.late) {
    fail('evidence-mismatch', 'archived observation does not match the sealed evidence', 500);
  }
  return {
    ...pointer,
    raw: sample.raw,
    flags: sample.flags,
    frameFingerprint: frame.digest,
    receivedAt: frame.received_at
  };
}

export function traceWindow(store, input) {
  shape(input, ['reach', 'start', 'station', 'metric'], [], 'evidence trace');
  const reach = word(input.reach, 'reach');
  const start = integer(input.start, 'window start');
  const station = word(input.station, 'station');
  const metric = oneOf(input.metric, ['stage', 'rain'], 'metric');
  const window = storedWindow(store, reach, start);
  const detail = JSON.parse(window.detail);
  const measure = detail.stations.find((entry) => entry.station === station && entry.metric === metric);
  if (!measure) {
    fail('missing-station-evidence', 'station and metric were not expected for this window', 404);
  }
  const evidence = measure.evidence.map((pointer) => checkCandidate(store, pointer));
  const corrections = store.get(
    'SELECT count(*) AS observations, sum(reason IS NULL) AS usable FROM samples'
      + ' WHERE reach = ? AND station = ? AND metric = ? AND late = 1 AND captured_at >= ? AND captured_at < ?',
    reach, station, metric, start, window.end
  );
  return {
    reach,
    start,
    end: window.end,
    station,
    metric,
    signal: detail.signal,
    qualified: measure.qualified,
    observed: measure.observed,
    rejectedAtSeal: measure.rejected,
    evidence,
    lateSinceSeal: { total: corrections.observations, calibrated: corrections.usable ?? 0 }
  };
}

export function bulletinEvidence(store, input) {
  shape(input, ['bulletin'], ['after', 'limit'], 'bulletin evidence');
  const id = integer(input.bulletin, 'bulletin', 1);
  const summary = store.get('SELECT * FROM bulletins WHERE id = ?', id);
  if (!summary) {
    fail('missing-bulletin', 'bulletin has not been published', 404);
  }
  const after = input.after === undefined ? '' : word(input.after, 'after recipient');
  const limit = positiveLimit(input.limit ?? 24, 64);
  const window = storedWindow(store, summary.reach, summary.window_start);
  const rows = store.all(
    'SELECT recipient, state, due, attempt, lease_until, reason FROM deliveries'
      + ' WHERE bulletin = ? AND recipient > ? ORDER BY recipient LIMIT ?',
    id, after, limit + 1
  );
  const recipients = rows.slice(0, limit);
  return {
    id,
    body: JSON.parse(summary.body),
    publishedAt: window.sealed_at,
    window: { start: window.start, end: window.end, signal: window.signal },
    recipients: recipients.map((row) => ({
      recipient: row.recipient, state: row.state, due: row.due, attempt: row.attempt,
      leaseUntil: row.lease_until, reason: row.reason
    })),
    next: rows.length > limit ? recipients.at(-1).recipient : null
  };
}


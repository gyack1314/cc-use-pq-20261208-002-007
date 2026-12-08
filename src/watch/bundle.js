import { canonical, digest, fail, integer, list, oneOf, shape, word } from '../support/values.js';
import { decodeFrame } from '../wire/burst.js';
import { eventTime } from '../receiver/clock.js';
import { interpret, surveyAt } from '../survey/catalog.js';
import { frameEvidence } from '../receiver/intake.js';
import { traceWindow } from './trace.js';

function frameId({ device, boot, sequence }) {
  return [device, boot, sequence].join('/');
}

function clockId({ device, boot }) {
  return [device, boot].join('/');
}

function portableClock(store, pointer) {
  const row = store.get('SELECT * FROM boots WHERE device = ? AND marker = ?', pointer.device, pointer.boot);
  if (!row) {
    fail('missing-clock', 'selected frame has no clock anchor', 500);
  }
  return {
    device: row.device,
    boot: row.marker,
    anchor_at: row.anchor_at,
    anchor_tick: row.anchor_tick,
    ppm: row.ppm
  };
}

export function exportBundle(store, config, input) {
  const trace = traceWindow(store, input);
  const frames = new Map();
  const clocks = new Map();
  const surveys = new Map();
  for (const pointer of trace.evidence) {
    const frameKey = frameId(pointer);
    const bootKey = clockId(pointer);
    if (!frames.has(frameKey)) {
      const frame = frameEvidence(store, pointer.device, pointer.boot, pointer.sequence);
      frames.set(frameKey, { key: frameKey, ...frame });
    }
    if (!clocks.has(bootKey)) {
      clocks.set(bootKey, { key: bootKey, ...portableClock(store, pointer) });
    }
    if (!surveys.has(pointer.revision)) {
      const survey = surveyAt(store, pointer.capturedAt);
      if (survey?.revision !== pointer.revision) {
        fail('missing-survey-proof', 'selected frame survey differs from the effective survey', 500);
      }
      surveys.set(pointer.revision, survey);
    }
  }
  const bounds = store.get(
    'SELECT end, sealed_at FROM sealed_windows WHERE reach = ? AND start = ?', trace.reach, trace.start
  );
  const { lateSinceSeal, ...sealed } = trace;
  const payload = {
    schema: 1,
    collecting: {
      slotMs: config.slotMs,
      minimumSlots: config.reaches.find(({ id }) => id === sealed.reach).minimumSlots,
      sealedAt: bounds.sealed_at
    },
    sealed,
    frames: [...frames.values()],
    clocks: [...clocks.values()],
    surveys: [...surveys.values()]
  };
  return { payload, sha256: digest(canonical(payload)) };
}

function evidenceIndex(input, label, id) {
  const indexed = new Map();
  for (const entry of list(input, label, 0, 120)) {
    const key = id(entry);
    if (indexed.has(key)) {
      fail('bad-bundle', 'repeated ' + label + ' identity');
    }
    indexed.set(key, entry);
  }
  return indexed;
}

function proveFrame(entry, pointer, window) {
  if (!entry || typeof entry.bytes !== 'string' || entry.bytes.length > 900) {
    fail('bad-bundle', 'selected frame bytes are absent or invalid');
  }
  const buffer = Buffer.from(entry.bytes, 'base64');
  if (buffer.toString('base64') !== entry.bytes) {
    fail('bad-bundle', 'invalid frame encoding');
  }
  const fingerprint = digest(buffer);
  if (entry.receipt?.fingerprint !== fingerprint || pointer.frameFingerprint !== fingerprint
      || entry.receipt.receivedAt !== pointer.receivedAt || pointer.receivedAt > window.collecting.sealedAt) {
    fail('bad-bundle', 'frame receipt differs from the selected evidence');
  }
  const frame = decodeFrame(buffer);
  if (frameId(frame) !== frameId(pointer)) {
    fail('bad-bundle', 'frame identity differs from the selected evidence');
  }
  return frame;
}

function proveObservation(pointer, pack, indexes, seen) {
  const frame = proveFrame(indexes.frames.get(frameId(pointer)), pointer, pack);
  const clock = indexes.clocks.get(clockId(pointer));
  const survey = indexes.surveys.get(pointer.revision);
  const sample = frame.samples.find((entry) => entry.tick === pointer.tick && entry.channel === pointer.channel);
  if (!clock || clockId(clock) !== clockId(pointer) || !sample || !survey
      || sample.raw !== pointer.raw || sample.flags !== pointer.flags) {
    fail('bad-bundle', 'sample, clock or survey differs from the archive reference');
  }
  const captured = eventTime(clock, sample.tick);
  const { sealed, collecting } = pack;
  const slot = Math.floor((captured - sealed.start) / collecting.slotMs);
  if (captured !== pointer.capturedAt || slot !== pointer.slot || seen.has(slot) || captured < sealed.start
      || captured >= sealed.end || survey.effectiveAt > captured) {
    fail('bad-bundle', 'observation is outside its claimed time or slot');
  }
  const result = interpret(survey, pointer.device, sample);
  if (result.reason !== null || result.value !== pointer.value || result.metric !== sealed.metric
      || result.reach !== sealed.reach || result.station !== sealed.station) {
    fail('bad-bundle', 'calibrated evidence differs from the archived binding');
  }
  seen.add(slot);
  return result.value;
}

function provePayload(pack) {
  shape(pack, ['schema', 'collecting', 'sealed', 'frames', 'clocks', 'surveys'], [], 'evidence payload');
  if (pack.schema !== 1) {
    fail('bad-bundle', 'unknown evidence bundle version');
  }
  const { sealed, collecting } = pack;
  shape(collecting, ['slotMs', 'minimumSlots', 'sealedAt'], [], 'collection rules');
  shape(sealed, [
    'reach', 'start', 'end', 'station', 'metric', 'signal', 'qualified', 'observed', 'rejectedAtSeal', 'evidence'
  ], [], 'sealed evidence');
  word(sealed.reach, 'reach');
  word(sealed.station, 'station');
  oneOf(sealed.metric, ['stage', 'rain'], 'metric');
  oneOf(sealed.signal, ['alarm', 'watch', 'hold', 'clear', 'gap'], 'window signal');
  const start = integer(sealed.start, 'window start');
  const end = integer(sealed.end, 'window end', start + 1);
  integer(collecting.sealedAt, 'sealed time', end);
  integer(collecting.slotMs, 'slot length', 1000, end - start);
  integer(collecting.minimumSlots, 'minimum slots', 1, 120);
  const indexes = {
    frames: evidenceIndex(pack.frames, 'frame', (row) => row.key),
    clocks: evidenceIndex(pack.clocks, 'clock', (row) => row.key),
    surveys: evidenceIndex(pack.surveys, 'survey', (row) => row.revision)
  };
  const seen = new Set();
  const values = list(sealed.evidence, 'selected observations', 0, 120)
    .map((pointer) => proveObservation(pointer, pack, indexes, seen));
  let calculated = null;
  if (values.length) {
    calculated = sealed.metric === 'stage' ? Math.max(...values) : values.reduce((a, b) => a + b, 0);
  }
  if (calculated !== sealed.observed || (values.length >= collecting.minimumSlots) !== sealed.qualified) {
    fail('bad-bundle', 'aggregate differs from the supplied observations');
  }
  return {
    station: sealed.station,
    window: sealed.start,
    selected: values.length,
    observed: calculated,
    qualified: sealed.qualified
  };
}

export function verifyBundle(input) {
  shape(input, ['payload', 'sha256'], [], 'evidence bundle');
  const expected = digest(canonical(input.payload));
  if (expected !== input.sha256) {
    fail('bad-bundle', 'evidence bundle checksum does not match');
  }
  return { ...provePayload(input.payload), sha256: expected };
}


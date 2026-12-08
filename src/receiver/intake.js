import { digest, fail } from '../support/values.js';
import { decodeFrame } from '../wire/burst.js';
import { interpret, surveyAt } from '../survey/catalog.js';
import { eventTime, lookupBoot } from './clock.js';
import { noticeFrame } from './recovery.js';

function frameKey(frame) {
  return [frame.device, frame.boot, frame.sequence];
}

function sameSample(old, { raw, flags }) {
  return old.raw === raw && old.flags === flags;
}

function assignSamples(store, frame, boot, config) {
  const samples = [];
  const registry = new Map();
  const closedBounds = new Map();
  let repeated = 0;
  for (const row of frame.samples) {
    const prior = store.get(
      'SELECT raw, flags FROM samples WHERE device = ? AND marker = ? AND tick = ? AND channel = ?',
      frame.device, frame.boot, row.tick, row.channel
    );
    if (prior) {
      if (!sameSample(prior, row)) {
        fail('sample-conflict', 'sample tick and channel already identify another reading', 409);
      }
      repeated += 1;
      continue;
    }
    const capturedAt = eventTime(boot, row.tick);
    if (!registry.has(capturedAt)) {
      registry.set(capturedAt, surveyAt(store, capturedAt));
    }
    const result = interpret(registry.get(capturedAt), frame.device, row);
    const { reach } = result;
    if (reach && !closedBounds.has(reach)) {
      closedBounds.set(reach, store.get('SELECT next_start FROM watch_state WHERE reach = ?', reach).next_start);
    }
    const late = reach !== null && capturedAt < closedBounds.get(reach);
    if (capturedAt < config.startAt) {
      result.reason = 'before-deployment';
    }
    samples.push({ ...row, ...result, capturedAt, late });
  }
  return { samples, repeated };
}

function makeReceipt(frame, fingerprint, receivedAt, sentAt, samples, repeated) {
  const rejected = {};
  let usable = 0;
  let late = 0;
  for (const sample of samples) {
    if (sample.reason !== null) {
      rejected[sample.reason] = (rejected[sample.reason] ?? 0) + 1;
    } else if (!sample.late) {
      usable += 1;
    }
    late += Number(sample.late);
  }
  return {
    device: frame.device,
    boot: frame.boot,
    sequence: frame.sequence,
    fingerprint,
    receivedAt,
    sentAt,
    recorded: samples.length,
    repeated,
    usable,
    late,
    rejected
  };
}

export function receive(store, buffer, config, receivedAt) {
  const frame = decodeFrame(buffer);
  const fingerprint = digest(buffer);
  const key = frameKey(frame);
  const prior = store.get('SELECT digest, receipt FROM frames WHERE device = ? AND marker = ? AND sequence = ?', ...key);
  if (prior) {
    if (prior.digest !== fingerprint) {
      fail('sequence-conflict', 'frame sequence already identifies different bytes', 409);
    }
    return { duplicate: true, receipt: JSON.parse(prior.receipt) };
  }
  const boot = lookupBoot(store, frame.device, frame.boot);
  const sentAt = eventTime(boot, frame.sentTick);
  if (sentAt > receivedAt + config.maxFutureMs) {
    fail('clock-ahead', 'frame send time exceeds the receiver clock tolerance', 409);
  }
  const { samples, repeated } = assignSamples(store, frame, boot, config);
  const receipt = makeReceipt(frame, fingerprint, receivedAt, sentAt, samples, repeated);
  store.run('INSERT INTO frames(device, marker, sequence, received_at, sent_at, digest, raw, receipt) VALUES (?,?,?,?,?,?,?,?)',
    ...key, receivedAt, sentAt, fingerprint, buffer, JSON.stringify(receipt));
  for (const sample of samples) {
    store.run(
      'INSERT INTO samples(device, marker, sequence, tick, channel, captured_at, revision, station, reach, metric, raw, flags, value, reason, late) '
      + 'VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ...key, sample.tick, sample.channel, sample.capturedAt, sample.revision, sample.station, sample.reach,
      sample.metric, sample.raw, sample.flags, sample.value, sample.reason, Number(sample.late)
    );
  }
  store.run('UPDATE boots SET max_sequence = max(max_sequence, ?) WHERE device = ? AND marker = ?',
    frame.sequence, frame.device, frame.boot);
  store.audit(receivedAt, 'frame-accepted', key.join('/'), {
    fingerprint, recorded: receipt.recorded, repeated, late: receipt.late, rejected: receipt.rejected
  });
  noticeFrame(store, frame.device, frame.boot, frame.sequence, receivedAt);
  return { duplicate: false, receipt };
}

export function frameEvidence(store, device, marker, sequence) {
  const row = store.get('SELECT raw, receipt FROM frames WHERE device = ? AND marker = ? AND sequence = ?',
    device, marker, sequence);
  if (!row) {
    fail('missing-frame', 'frame has not been received', 404);
  }
  return { receipt: JSON.parse(row.receipt), bytes: Buffer.from(row.raw).toString('base64') };
}


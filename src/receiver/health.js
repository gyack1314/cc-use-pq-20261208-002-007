import { fail, integer, positiveLimit, shape, word } from '../support/values.js';
import { surveyAt } from '../survey/catalog.js';

const DAY = 86400000;

function recentFrame(store, device, from, at) {
  const row = store.get(
    'SELECT marker, sequence, received_at, sent_at FROM frames WHERE device = ? AND received_at BETWEEN ? AND ?'
      + ' ORDER BY received_at DESC, marker DESC, sequence DESC LIMIT 1',
    device, from, at
  );
  return row ? {
    boot: row.marker,
    sequence: row.sequence,
    receivedAt: row.received_at,
    sentAt: row.sent_at
  } : null;
}

function lastMeasurement(store, device, channel, from, at, goodOnly) {
  const terms = goodOnly ? ' AND samples.reason IS NULL AND samples.late = 0' : '';
  const row = store.get(
    'SELECT samples.*, frames.received_at FROM samples JOIN frames ON frames.device = samples.device'
      + ' AND frames.marker = samples.marker AND frames.sequence = samples.sequence'
      + ' WHERE samples.device = ? AND samples.channel = ? AND samples.station = ?'
      + ' AND samples.metric = ? AND samples.reach = ? AND samples.captured_at BETWEEN ? AND ?'
      + ' AND frames.received_at <= ?' + terms
      + ' ORDER BY samples.captured_at DESC, samples.marker DESC, samples.tick DESC LIMIT 1',
    device, channel.channel, channel.station, channel.metric, channel.reach, from, at, at
  );
  return row ? {
    boot: row.marker,
    sequence: row.sequence,
    tick: row.tick,
    capturedAt: row.captured_at,
    receivedAt: row.received_at,
    late: Boolean(row.late),
    revision: row.revision,
    value: row.value,
    reason: row.reason
  } : null;
}

function channelHealth(store, device, binding, from, at, freshFrom) {
  const newest = lastMeasurement(store, device, binding, from, at, false);
  const usable = lastMeasurement(store, device, binding, from, at, true);
  let condition;
  if (newest === null) {
    condition = 'no-observation';
  } else if (newest.capturedAt < freshFrom) {
    condition = 'stale';
  } else if (newest.reason !== null) {
    condition = 'quality-rejected';
  } else if (newest.late) {
    condition = 'archive-only';
  } else {
    condition = 'current';
  }
  return {
    channel: binding.channel,
    station: binding.station,
    reach: binding.reach,
    metric: binding.metric,
    condition,
    latest: newest,
    latestLiveQualified: usable
  };
}

function deviceHealth(store, entry, from, at, freshFrom) {
  const lastFrame = recentFrame(store, entry.serial, from, at);
  const recovery = store.get(
    'SELECT count(*) AS count FROM recovery_items i JOIN recovery_plans p ON p.id = i.plan'
      + ' WHERE p.device = ? AND p.cancelled_at IS NULL AND i.arrived_at IS NULL AND i.declared_at IS NULL',
    entry.serial
  );
  return {
    device: entry.serial,
    link: !lastFrame ? 'unheard' : lastFrame.receivedAt >= freshFrom ? 'active' : 'stale',
    lastFrame,
    outstandingRecoveryFrames: recovery.count,
    channels: entry.channels.map((channel) => channelHealth(store, entry.serial, channel, from, at, freshFrom))
  };
}

export function deviceReadiness(store, input, at) {
  shape(input, [], ['reach', 'lookbackMs', 'freshMs', 'after', 'limit'], 'device readiness query');
  const survey = surveyAt(store, at);
  if (!survey) {
    fail('missing-survey', 'no survey effective at that time', 404);
  }
  const lookback = integer(input.lookbackMs ?? DAY, 'readiness lookback', 1000, 7 * DAY);
  const fresh = integer(input.freshMs ?? Math.min(lookback, 900000), 'freshness budget', 1000, lookback);
  const reach = input.reach === undefined ? null : word(input.reach, 'reach');
  const after = integer(input.after ?? 0, 'after device', 0, 0xffffffff);
  const limit = positiveLimit(input.limit ?? 24, 128);
  const selected = [];
  for (const device of survey.devices) {
    if (device.serial <= after) {
      continue;
    }
    const channels = device.channels.filter((channel) => reach === null || channel.reach === reach);
    if (channels.length) {
      selected.push({ serial: device.serial, channels });
    }
  }
  const devices = selected.slice(0, limit).map((device) => deviceHealth(
    store, device, Math.max(0, at - lookback), at, Math.max(0, at - fresh)
  ));
  return {
    asOf: at,
    survey: survey.revision,
    devices,
    next: selected.length > limit ? devices.at(-1).device : null
  };
}


import { canonical, compare, distinct, fail, integer, list, oneOf, roundRatio, shape, word } from '../support/values.js';
import { QUALITY } from '../wire/burst.js';

const METRICS = ['stage', 'rain'];
const RAW_LIMIT = 1000000;

function readCurve(points, metric) {
  const low = metric === 'stage' ? -10000 : 0;
  const curve = list(points, 'calibration points', 2, 16).map((point) => {
    shape(point, ['raw', 'value'], [], 'calibration point');
    return {
      raw: integer(point.raw, 'calibration raw', -RAW_LIMIT, RAW_LIMIT),
      value: integer(point.value, 'calibration value', low, 100000)
    };
  });
  for (let i = 1; i < curve.length; i += 1) {
    if (curve[i].raw <= curve[i - 1].raw || curve[i].value < curve[i - 1].value) {
      fail('invalid-survey', 'calibration must have increasing raw points and nondecreasing values');
    }
  }
  return curve;
}

function readChannel(channel, reachIds) {
  shape(channel, ['channel', 'station', 'reach', 'metric', 'curve'], [], 'channel binding');
  const metric = oneOf(channel.metric, METRICS, 'metric');
  const reach = word(channel.reach, 'reach');
  if (!reachIds.has(reach)) {
    fail('invalid-survey', 'unknown monitored reach: ' + reach);
  }
  return {
    channel: integer(channel.channel, 'channel', 1, 63),
    station: word(channel.station, 'station'),
    reach,
    metric,
    curve: readCurve(channel.curve, metric)
  };
}

function readSurvey(input, config) {
  shape(input, ['revision', 'effectiveAt', 'devices'], [], 'survey');
  const reachIds = new Set(config.reaches.map(({ id }) => id));
  const devices = list(input.devices, 'devices', 1, 128).map((device) => {
    shape(device, ['serial', 'channels'], [], 'registered device');
    const serial = integer(device.serial, 'device serial', 1, 0xffffffff);
    const channels = list(device.channels, 'channel bindings', 1, 63)
      .map((channel) => readChannel(channel, reachIds))
      .sort((a, b) => a.channel - b.channel);
    distinct(channels.map(({ channel }) => channel), 'channels on serial ' + serial);
    return { serial, channels };
  }).sort((a, b) => a.serial - b.serial);
  distinct(devices.map(({ serial }) => serial), 'registered devices');
  const bindings = devices.flatMap((device) => device.channels);
  distinct(bindings.map(({ station, metric }) => station + '/' + metric), 'station and metric binding');
  const reaches = new Map();
  for (const { station, reach } of bindings) {
    if (reaches.has(station) && reaches.get(station) !== reach) {
      fail('invalid-survey', 'all instruments at a station must belong to the same reach');
    }
    reaches.set(station, reach);
  }
  return {
    revision: word(input.revision, 'survey revision'),
    effectiveAt: integer(input.effectiveAt, 'survey effective time', config.startAt),
    devices
  };
}

export function releaseSurvey(store, input, config, now) {
  const survey = readSurvey(input, config);
  const document = canonical(survey);
  const existing = store.get('SELECT document FROM surveys WHERE revision = ?', survey.revision);
  if (existing) {
    if (existing.document !== document) {
      fail('survey-conflict', 'survey revision already identifies different bindings', 409);
    }
    return { created: false, survey };
  }
  const latest = store.get('SELECT max(effective_at) AS stamp FROM surveys').stamp;
  const observed = store.get('SELECT max(captured_at) AS stamp FROM samples').stamp;
  const sealedThrough = store.get('SELECT max(next_start) AS stamp FROM watch_state').stamp;
  if ((latest !== null && survey.effectiveAt <= latest)
      || (observed !== null && survey.effectiveAt <= observed)
      || survey.effectiveAt < sealedThrough) {
    fail('survey-retroactive', 'survey would change already interpreted observations or closed windows', 409);
  }
  if (latest === null && survey.effectiveAt !== config.startAt) {
    fail('invalid-survey', 'the initial survey must start with the deployment');
  }
  store.run('INSERT INTO surveys(effective_at, revision, document) VALUES (?,?,?)',
    survey.effectiveAt, survey.revision, document);
  store.audit(now, 'survey-released', survey.revision, {
    effectiveAt: survey.effectiveAt,
    serials: survey.devices.map(({ serial }) => serial)
  });
  return { created: true, survey };
}

export function surveyAt(store, stamp) {
  const row = store.get('SELECT document FROM surveys WHERE effective_at <= ? ORDER BY effective_at DESC LIMIT 1', stamp);
  return row ? JSON.parse(row.document) : null;
}

export function hasRegisteredDevice(store, serial, stamp) {
  return surveyAt(store, stamp)?.devices.some((device) => device.serial === serial) ?? false;
}

export function selectedSurveys(store, from, to) {
  const first = surveyAt(store, from);
  const subsequent = store.all(
    'SELECT document FROM surveys WHERE effective_at > ? AND effective_at < ? ORDER BY effective_at', from, to
  ).map(({ document }) => JSON.parse(document));
  return first ? [first, ...subsequent] : subsequent;
}

export function expectedStations(store, reach, from, to) {
  const expected = new Map();
  for (const survey of selectedSurveys(store, from, to)) {
    for (const device of survey.devices) {
      for (const channel of device.channels) {
        if (channel.reach === reach) {
          const key = channel.station + '/' + channel.metric;
          expected.set(key, { station: channel.station, metric: channel.metric });
        }
      }
    }
  }
  return [...expected.values()].sort((a, b) => compare(a.station, b.station) || compare(a.metric, b.metric));
}

function calibratedValue(raw, curve) {
  if (raw < curve[0].raw || raw > curve.at(-1).raw) {
    return null;
  }
  for (let index = 1; index < curve.length; index += 1) {
    const right = curve[index];
    if (raw <= right.raw) {
      const left = curve[index - 1];
      return left.value + roundRatio((raw - left.raw) * (right.value - left.value), right.raw - left.raw);
    }
  }
  return curve.at(-1).value;
}

export function interpret(survey, serial, sample) {
  const channel = survey?.devices.find((device) => device.serial === serial)?.channels
    .find((entry) => entry.channel === sample.channel);
  const base = {
    revision: survey?.revision ?? null,
    station: channel?.station ?? null,
    reach: channel?.reach ?? null,
    metric: channel?.metric ?? null,
    value: null
  };
  if (!channel) {
    return { ...base, reason: survey ? 'unbound-channel' : 'no-survey' };
  }
  if (sample.flags & QUALITY.maintenance) {
    return { ...base, reason: 'maintenance' };
  }
  if (sample.flags & QUALITY.unstable) {
    return { ...base, reason: 'unstable' };
  }
  if (sample.flags & QUALITY.clipped) {
    return { ...base, reason: 'clipped' };
  }
  const value = calibratedValue(sample.raw, channel.curve);
  return { ...base, value, reason: value === null ? 'outside-calibration' : null };
}


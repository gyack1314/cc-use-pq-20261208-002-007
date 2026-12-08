import { expectedStations } from '../survey/catalog.js';

function blankStation({ station, metric }) {
  return {
    station,
    metric,
    rejected: {},
    slots: new Map()
  };
}

function observe(aggregate, row, start, slotMs) {
  if (row.reason !== null) {
    aggregate.rejected[row.reason] = (aggregate.rejected[row.reason] ?? 0) + 1;
    return;
  }
  const index = Math.floor((row.captured_at - start) / slotMs);
  aggregate.slots.set(index, {
    slot: index,
    value: row.value,
    capturedAt: row.captured_at,
    revision: row.revision,
    device: row.device,
    boot: row.marker,
    sequence: row.sequence,
    tick: row.tick,
    channel: row.channel
  });
}

function summarize(aggregate, minimumSlots) {
  const evidence = [...aggregate.slots.values()];
  const { station, metric, rejected } = aggregate;
  const qualified = evidence.length >= minimumSlots;
  let observed = null;
  if (evidence.length) {
    observed = metric === 'stage'
      ? Math.max(...evidence.map(({ value }) => value))
      : evidence.reduce((sum, { value }) => sum + value, 0);
  }
  return { station, metric, qualified, slots: evidence.length, rejected, observed, evidence };
}

export function readWindow(store, policy, config, start, end) {
  const aggregates = new Map(expectedStations(store, policy.id, start, end)
    .map((entry) => [entry.station + '/' + entry.metric, blankStation(entry)]));
  const records = store.iterate(
    'SELECT * FROM samples WHERE reach = ? AND captured_at >= ? AND captured_at < ? AND late = 0'
    + ' ORDER BY captured_at, device, marker, tick, channel',
    policy.id, start, end
  );
  for (const record of records) {
    const aggregate = aggregates.get(record.station + '/' + record.metric);
    if (!aggregate) {
      throw new Error('sample binding is inconsistent with effective surveys');
    }
    observe(aggregate, record, start, config.slotMs);
  }
  const stations = [...aggregates.values()].map((entry) => summarize(entry, policy.minimumSlots));
  const stage = stations.filter(({ metric, qualified }) => metric === 'stage' && qualified);
  const rain = stations.filter(({ metric, qualified }) => metric === 'rain' && qualified);
  const alarmVotes = stage.filter(({ observed }) => observed >= policy.stageAlarm).length;
  const warningVotes = stage.filter(({ observed }) => observed >= policy.stageWarning).length;
  const rainWarning = rain.some(({ observed }) => observed >= policy.rainWarning);
  const rainAvailable = rain.length > 0 || stations.every(({ metric }) => metric !== 'rain');
  const coverage = stage.length >= policy.minimumGauges;
  let signal = 'hold';
  if (!coverage) {
    signal = 'gap';
  } else if (alarmVotes >= policy.minimumGauges) {
    signal = 'alarm';
  } else if (warningVotes >= policy.minimumGauges || rainWarning) {
    signal = 'watch';
  } else if (rainAvailable && stage.every(({ observed }) => observed <= policy.stageClear)) {
    signal = 'clear';
  }
  return {
    signal,
    coverage,
    measures: { qualifiedStage: stage.length, qualifiedRain: rain.length, alarmVotes, warningVotes, rainWarning },
    stations
  };
}


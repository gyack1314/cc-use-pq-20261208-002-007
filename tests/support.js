import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RiverStation } from '../src/host/station.js';
import { encodeFrame } from '../src/wire/burst.js';

export const START = 1800000000000;
export const WINDOW = 60000;
export const DEADLINE = 70000;
export const fixture = () => JSON.parse(readFileSync(new URL('../fixtures/riverbend.json', import.meta.url), 'utf8'));

export function testStation(context, configuration = fixture()) {
  const dir = mkdtempSync(join(tmpdir(), 'riverwatch-test-'));
  const path = join(dir, 'station.sqlite');
  let time = START;
  let station = new RiverStation(path, () => time);
  const start = station.initialize(configuration);
  context.after(() => {
    station.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    get station() {
      return station;
    },
    start,
    at(offset) {
      time = START + offset;
    },
    restart() {
      station.close();
      station = new RiverStation(path, () => time);
    },
    path,
    clock: () => time,
    register(device, boot = 1, fields = {}) {
      return station.boot({ device, boot, anchorAt: START, anchorTick: 0, ppm: 0, ...fields });
    },
    record(device, sequence, samples, fields = {}) {
      return station.frame(makeFrame(device, sequence, samples, fields));
    },
    archive(raw) {
      return station.frameInfo(raw);
    }
  };
}

export function makeFrame(device, sequence, samples, fields = {}) {
  return encodeFrame({
    device, boot: 1, sequence, sentTick: samples.at(-1).tick, samples, ...fields
  });
}

export function raw(tick, value, channel = 1, flags = 0) {
  return { tick, channel, raw: value, flags };
}

export function bars(tick, stage, rain) {
  return [
    raw(tick + 1000, stage),
    ...(rain === undefined ? [] : [raw(tick + 1000, rain, 2)]),
    raw(tick + 31000, stage),
    ...(rain === undefined ? [] : [raw(tick + 31000, rain, 2)])
  ];
}

export function beginGauges(rig) {
  for (const device of [41, 42, 94]) {
    rig.register(device);
  }
}

export function watchWindow(rig, index, level, rain = 0, lower = level) {
  const offset = WINDOW * index;
  rig.at(offset + DEADLINE);
  rig.record(41, index, bars(offset, level, rain));
  rig.record(42, index, bars(offset, lower));
  rig.record(94, index, [raw(offset + 1000, 200)]);
  return rig.station.seal({});
}

export function bendWindows(rig, count) {
  return rig.station.windows({ reach: 'bend', from: START, to: START + WINDOW * count }).items;
}


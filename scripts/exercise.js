import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RiverStation } from '../src/host/station.js';
import { listener } from '../src/host/http.js';
import { encodeFrame } from '../src/wire/burst.js';
import { verifyBundle } from '../src/watch/bundle.js';

const deployment = JSON.parse(readFileSync(new URL('../fixtures/riverbend.json', import.meta.url), 'utf8'));
const start = deployment.deployment.startAt;
const folder = mkdtempSync(join(tmpdir(), 'riverwatch-'));
const path = join(folder, 'station.sqlite');
let now = start;
let station;
let server;
let origin;

async function bootHost() {
  station = new RiverStation(path, () => now);
  server = listener(station);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  origin = 'http://127.0.0.1:' + server.address().port;
}

async function stopHost() {
  if (server?.listening) {
    const closed = once(server, 'close');
    server.close();
    await closed;
  }
  station?.close();
  station = null;
}

async function call(path, payload, expected = 200) {
  const buffer = Buffer.isBuffer(payload);
  const method = payload === undefined ? 'GET' : 'POST';
  const response = await fetch(origin + '/v1/' + path, {
    method,
    headers: payload === undefined ? {} : { 'content-type': buffer ? 'application/octet-stream' : 'application/json' },
    body: payload === undefined ? undefined : buffer ? payload : JSON.stringify(payload)
  });
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

function frame(device, sequence, readings) {
  const samples = readings.map(([tick, raw, channel = 1]) => ({ tick, raw, channel, flags: 0 }));
  return encodeFrame({ device, boot: 8, sequence, sentTick: samples.at(-1).tick, samples });
}

try {
  await bootHost();
  station.initialize(deployment);
  for (const device of [41, 42]) {
    await call('boots', { device, boot: 8, anchorAt: start, anchorTick: 0, ppm: 0 }, 201);
  }
  now = start + 69000;
  const upper = frame(41, 0, [[1000, 760], [1000, 4, 2], [31000, 780], [31000, 6, 2]]);
  await call('frame', upper, 201);
  await call('frame', frame(42, 2, [[31000, 810]]), 201);
  const recovery = await call('recovery', { id: 'returned-buffer', device: 42, boot: 8, from: 0, to: 2 }, 201);
  assert.deepEqual(recovery.report.outstanding, [{ from: 0, to: 1 }]);
  assert.equal((await call('seal', {})).windows.length, 0);
  now = start + 70000;
  await call('spool', {
    device: 42,
    spool: 'harvest-a',
    frames: [frame(42, 0, [[1000, 790]]).toString('base64')]
  }, 201);
  const sealed = await call('seal', {});
  const bend = sealed.windows.find(({ reach }) => reach === 'bend');
  assert.equal(bend.signal, 'alarm');
  const assigned = (await call('claims', { recipient: 'east-desk' })).delivery;
  assert.equal(assigned.id, bend.bulletinIds[0]);
  await stopHost();
  await bootHost();
  assert.equal((await call('frame', upper)).duplicate, true);
  now += 1;
  await call('frame', frame(42, 1, [[51000, 990]]), 201);
  const disposition = await call('recovery?id=returned-buffer');
  assert.equal(disposition.state, 'complete');
  const trace = await call('trace?reach=bend&start=' + start + '&station=bend-lower&metric=stage');
  assert.equal(trace.lateSinceSeal.total, 1);
  assert.equal(trace.observed, 810);
  const bundle = await call('evidence-pack?reach=bend&start=' + start + '&station=bend-lower&metric=stage');
  assert.equal(verifyBundle(bundle).observed, 810);
  await call('settlements', { recipient: 'east-desk', token: assigned.token, outcome: 'ack' });
  const delivery = (await call('deliveries?recipient=east-desk')).items[0];
  assert.equal(delivery.state, 'acknowledged');
  console.log(JSON.stringify({
    reach: bend.reach,
    sealedSignal: bend.signal,
    lateArchived: trace.lateSinceSeal.total,
    recoveredFrames: disposition.recovered,
    evidenceSha256: bundle.sha256,
    dutyReceipt: delivery.state
  }));
} finally {
  await stopHost();
  rmSync(folder, { recursive: true, force: true });
}


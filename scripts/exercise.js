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
  // 交接班：bend 河段交给 day-desk，立即生效，未办结警情一并转移
  const shiftBody = {
    id: 'shift-day',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: now, incident: 'transfer' }]
  };
  const shift = await call('handovers', shiftBody, 201);
  assert.deepEqual(shift.handover.reaches[0].effect.incident.holders, ['day-desk']);
  assert.equal((await call('handovers', shiftBody)).created, false);
  const dutyNow = await call('duty?reach=bend');
  assert.deepEqual(dutyNow.reaches[0].holders, ['day-desk']);
  assert.deepEqual(dutyNow.reaches[0].incidentDuty.holders, ['day-desk']);
  // 旧席位未领取的投递留下转移痕迹，branch 河段不受影响
  const nightDesk = (await call('deliveries?recipient=night-desk')).items;
  assert.deepEqual(nightDesk.map((item) => [item.bulletin, item.state]), [[1, 'transferred'], [2, 'pending']]);
  // 水位回落，上一警情由新班办结
  now = start + 130000;
  await call('frame', frame(41, 1, [[61000, 200], [61000, 0, 2], [91000, 200], [91000, 0, 2]]), 201);
  await call('frame', frame(42, 3, [[61000, 200], [91000, 200]]), 201);
  await call('seal', {});
  now = start + 190000;
  await call('frame', frame(41, 2, [[121000, 200], [121000, 0, 2], [151000, 200], [151000, 0, 2]]), 201);
  await call('frame', frame(42, 4, [[121000, 200], [151000, 200]]), 201);
  await call('seal', {});
  assert.equal((await call('duty?reach=bend')).reaches[0].activeIncident, null);
  // 新一次河段变化由新班领取：bend 再次超警，开出警情 2
  now = start + 250000;
  await call('frame', frame(41, 3, [[181000, 800], [181000, 0, 2], [211000, 800], [211000, 0, 2]]), 201);
  await call('frame', frame(42, 5, [[181000, 800], [211000, 800]]), 201);
  await call('seal', {});
  assert.equal((await call('duty?reach=bend')).reaches[0].activeIncident, 2);
  // 主管把警情 2 挂上跨班巡查任务，随后 bend 再次交接给 evening-desk
  const patrol = await call('patrols', { id: 'patrol-bend-2', assignee: 'day-desk', items: [{ reach: 'bend' }] }, 201);
  assert.equal(patrol.patrol.items[0].incident, 2);
  await call('handovers', {
    id: 'shift-evening',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['evening-desk'], effectiveAt: now, incident: 'transfer' }]
  }, 201);
  await stopHost();
  await bootHost();
  // 水位回落但巡查未确认：解除被挂起，警情仍在
  now = start + 310000;
  await call('frame', frame(41, 4, [[241000, 200], [241000, 0, 2], [271000, 200], [271000, 0, 2]]), 201);
  await call('frame', frame(42, 6, [[241000, 200], [271000, 200]]), 201);
  await call('seal', {});
  now = start + 370000;
  await call('frame', frame(41, 5, [[301000, 200], [301000, 0, 2], [331000, 200], [331000, 0, 2]]), 201);
  await call('frame', frame(42, 7, [[301000, 200], [331000, 200]]), 201);
  await call('seal', {});
  const heldDuty = await call('duty?reach=bend');
  assert.equal(heldDuty.reaches[0].activeIncident, 2);
  assert.equal(heldDuty.reaches[0].patrols[0].state, 'dispatched');
  // 交班前派出、交班后送回的巡查证明保留原查看人，处置决定由当前责任方承接
  const proved = await call('patrols/proof', { id: 'patrol-bend-2', proof: { at: now, note: 'bank inspected' } });
  assert.equal(proved.patrol.assignee, 'day-desk');
  await call('patrols/confirm', { id: 'patrol-bend-2', reach: 'bend', by: 'day-desk' }, 403);
  const confirmed = await call('patrols/confirm', { id: 'patrol-bend-2', reach: 'bend', by: 'evening-desk' });
  assert.equal(confirmed.patrol.state, 'confirmed');
  // 确认后下一次合格窗口正式解除
  now = start + 430000;
  await call('frame', frame(41, 6, [[361000, 200], [361000, 0, 2], [391000, 200], [391000, 0, 2]]), 201);
  await call('frame', frame(42, 8, [[361000, 200], [391000, 200]]), 201);
  await call('seal', {});
  const finalDuty = await call('duty?reach=bend');
  assert.equal(finalDuty.reaches[0].activeIncident, null);
  // 新旧班按各自仍承担的职责领取：警情 2 的通知归 evening-desk
  const evening = (await call('claims', { recipient: 'evening-desk' })).delivery;
  assert.equal(evening.bulletin.kind, 'incident-opened');
  assert.equal(evening.bulletin.incident, 2);
  // 警情 1 的通知留在 day-desk 名下，交接留痕可分别核对
  const dayItems = (await call('deliveries?recipient=day-desk')).items;
  assert.deepEqual(dayItems.map((item) => [item.bulletin, item.state]), [[1, 'pending'], [3, 'pending'], [4, 'transferred']]);
  assert.equal((await call('audit?kind=handover-applied')).items.length, 2);
  console.log(JSON.stringify({
    reach: bend.reach,
    sealedSignal: bend.signal,
    lateArchived: trace.lateSinceSeal.total,
    recoveredFrames: disposition.recovered,
    evidenceSha256: bundle.sha256,
    dutyReceipt: delivery.state,
    handoverHolders: finalDuty.reaches[0].holders,
    patrolState: confirmed.patrol.state
  }));
} finally {
  await stopHost();
  rmSync(folder, { recursive: true, force: true });
}


import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { listener } from '../src/host/http.js';
import { RiverStation } from '../src/host/station.js';
import { BASE_SCHEMA } from '../src/store/schema.js';
import { bars, beginGauges, bendWindows, DEADLINE, fixture, makeFrame, raw, START, testStation, watchWindow, WINDOW } from './support.js';

function solo() {
  const config = fixture();
  config.deployment.recipients = [{ id: 'night-desk', reaches: ['bend', 'branch'] }];
  return config;
}

async function web(t, station) {
  const errors = [];
  const server = listener(station, (err) => errors.push(err));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    await closed;
    assert.deepEqual(errors, []);
  });
  return (route, options = {}) => fetch('http://127.0.0.1:' + server.address().port + route, options);
}

test('handover transfers unclaimed notices but keeps valid claims with the old seat', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  const leased = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.ok(leased);
  const filed = rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  assert.equal(filed.created, true);
  const reach = filed.handover.reaches[0];
  assert.ok(reach.appliedAt !== null);
  assert.deepEqual(reach.effect.prior, ['east-desk', 'night-desk']);
  assert.deepEqual(reach.effect.incident.holders, ['day-desk']);
  assert.deepEqual(reach.effect.transferred, [{ bulletin: 1, from: 'east-desk' }]);
  assert.deepEqual(reach.effect.created, [{ bulletin: 1, to: 'day-desk' }]);
  // 有效认领不受交接影响，仍挂在旧席位下
  assert.equal(rig.station.deliveries({ recipient: 'night-desk' }).items[0].state, 'leased');
  // 未领取的投递终止在原席位名下并留痕
  const east = rig.station.deliveries({ recipient: 'east-desk' }).items;
  assert.equal(east[0].state, 'transferred');
  assert.equal(east[0].reason, 'handover:shift-1');
  // 新席位按原次序接管待办
  const inherited = rig.station.claim({ recipient: 'day-desk' }).delivery;
  assert.equal(inherited.id, leased.id);
  assert.equal(inherited.attempt, 1);
  // 旧令牌在认领有效期内仍可签收，同一条通知各自只有一项办理结果
  assert.equal(rig.station.settle({ recipient: 'night-desk', token: leased.token, outcome: 'ack' }).delivery.state,
    'acknowledged');
  assert.equal(rig.station.settle({ recipient: 'day-desk', token: inherited.token, outcome: 'ack' }).delivery.state,
    'acknowledged');
  assert.equal(rig.station.claim({ recipient: 'east-desk' }).delivery, null);
  const duty = rig.station.duty({ reach: 'bend' }).reaches[0];
  assert.deepEqual(duty.holders, ['day-desk']);
  assert.deepEqual(duty.incidentDuty.holders, ['day-desk']);
});

test('expired claim of a transferred reach moves to the new seat and kills the old token', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  const first = rig.station.claim({ recipient: 'night-desk' }).delivery;
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  // 认领仍有效时新席位看不到这件工作
  assert.equal(rig.station.claim({ recipient: 'day-desk' }).delivery, null);
  rig.at(DEADLINE + 1001);
  const inherited = rig.station.claim({ recipient: 'day-desk' }).delivery;
  assert.equal(inherited.id, first.id);
  assert.equal(inherited.attempt, 1);
  assert.throws(() => rig.station.settle({ recipient: 'night-desk', token: first.token, outcome: 'ack' }),
    { code: 'expired-lease' });
  assert.equal(rig.station.deliveries({ recipient: 'night-desk' }).items[0].state, 'transferred');
  assert.equal(rig.station.attempts({ recipient: 'night-desk', bulletin: first.id }).attempts[0].outcome, 'expired');
  assert.equal(rig.station.settle({ recipient: 'day-desk', token: inherited.token, outcome: 'ack' }).delivery.state,
    'acknowledged');
});

test('a retry from the old seat after handover redirects the notice instead of requeuing it', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  const first = rig.station.claim({ recipient: 'night-desk' }).delivery;
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  const retried = rig.station.settle({ recipient: 'night-desk', token: first.token, outcome: 'retry', note: 'shift ended' });
  assert.equal(retried.delivery.state, 'transferred');
  const inherited = rig.station.claim({ recipient: 'day-desk' }).delivery;
  assert.equal(inherited.id, first.id);
  assert.equal(rig.station.claim({ recipient: 'night-desk' }).delivery, null);
});

test('continue mode keeps the open incident with the old shift while the reach moves on', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  assert.equal(rig.station.deliveries({ recipient: 'night-desk' }).items[0].body.kind, 'incident-opened');
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + WINDOW + DEADLINE, incident: 'continue' }]
  });
  const duty = rig.station.duty({ reach: 'bend' }).reaches[0];
  assert.deepEqual(duty.holders, ['day-desk']);
  assert.deepEqual(duty.incidentDuty.holders, ['night-desk']);
  assert.equal(duty.incidentDuty.source, 'shift-1');
  // 同一警情的升级仍归旧班，不能分给互不知情的两人
  watchWindow(rig, 2, 800);
  const night = rig.station.deliveries({ recipient: 'night-desk' }).items;
  assert.equal(night.at(-1).body.kind, 'incident-escalated');
  assert.equal(night.at(-1).body.incident, 1);
  assert.equal(rig.station.deliveries({ recipient: 'day-desk' }).items.length, 0);
  // 河段本身的覆盖变化归新班
  rig.at(3 * WINDOW + DEADLINE);
  rig.station.seal({});
  assert.equal(rig.station.deliveries({ recipient: 'day-desk' }).items[0].body.kind, 'coverage-lost');
  // 续办警情的解除也归旧班
  watchWindow(rig, 4, 200);
  watchWindow(rig, 5, 200);
  const nightBend = rig.station.deliveries({ recipient: 'night-desk' }).items
    .filter((item) => item.body.reach === 'bend');
  assert.deepEqual(nightBend.map((item) => item.body.kind),
    ['incident-opened', 'incident-escalated', 'incident-cleared']);
  // 新发生的警情归新班
  watchWindow(rig, 6, 450);
  watchWindow(rig, 7, 450);
  const day = rig.station.deliveries({ recipient: 'day-desk' }).items;
  assert.deepEqual(day.map((item) => item.body.kind),
    ['coverage-lost', 'coverage-restored', 'incident-opened']);
  assert.equal(day.at(-1).body.incident, 2);
});

test('handover never reopens incidents that already closed', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  watchWindow(rig, 2, 200);
  watchWindow(rig, 3, 200);
  const before = rig.station.watch({ reach: 'bend' }).reaches[0];
  assert.equal(before.activeIncident, null);
  assert.equal(before.lastIncident, 1);
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + 4 * WINDOW + DEADLINE, incident: 'transfer' }]
  });
  const after = rig.station.watch({ reach: 'bend' }).reaches[0];
  assert.equal(after.activeIncident, null);
  assert.equal(after.lastIncident, 1);
  assert.equal(rig.station.duty({ reach: 'bend' }).reaches[0].incidentDuty, null);
});

test('staged handover applies per reach and withdrawal cancels the rest', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  rig.at(DEADLINE);
  const now = START + DEADLINE;
  const filed = rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [
      { reach: 'bend', to: ['day-desk'], effectiveAt: now, incident: 'transfer' },
      { reach: 'branch', to: ['day-desk'], effectiveAt: now + 2 * WINDOW, incident: 'transfer' }
    ]
  });
  assert.ok(filed.handover.reaches[0].appliedAt !== null);
  assert.equal(filed.handover.reaches[1].appliedAt, null);
  assert.deepEqual(rig.station.duty({ reach: 'branch' }).reaches[0].holders, ['night-desk']);
  assert.deepEqual(rig.station.duty({ reach: 'branch' }).reaches[0].pendingHandovers.map((h) => h.handover), ['shift-1']);
  assert.equal(rig.station.withdrawHandover({ id: 'shift-1', reason: 'patrol plan revised' }).changed, true);
  assert.equal(rig.station.withdrawHandover({ id: 'shift-1', reason: 'patrol plan revised' }).changed, false);
  assert.throws(() => rig.station.withdrawHandover({ id: 'shift-1', reason: 'different' }),
    { code: 'withdrawal-conflict' });
  rig.at(DEADLINE + 3 * WINDOW);
  rig.station.seal({});
  // 撤回后分期生效的河段不再易手，已生效的河段保持交接
  assert.deepEqual(rig.station.duty({ reach: 'branch' }).reaches[0].holders, ['night-desk']);
  assert.deepEqual(rig.station.duty({ reach: 'branch' }).reaches[0].pendingHandovers, []);
  assert.deepEqual(rig.station.duty({ reach: 'bend' }).reaches[0].holders, ['day-desk']);
  rig.station.fileHandover({
    id: 'shift-2',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'branch', to: ['day-desk'], effectiveAt: START + DEADLINE + 3 * WINDOW, incident: 'transfer' }]
  });
  assert.throws(() => rig.station.withdrawHandover({ id: 'shift-2', reason: 'too late' }),
    { code: 'handover-concluded' });
});

test('manual patrol holds clearing until a responsible holder confirms the proof', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  const patrol = rig.station.dispatchPatrol({ id: 'patrol-1', assignee: 'night-desk', items: [{ reach: 'bend' }] });
  assert.equal(patrol.created, true);
  assert.equal(patrol.patrol.items[0].incident, 1);
  assert.equal(patrol.patrol.state, 'dispatched');
  watchWindow(rig, 2, 200);
  watchWindow(rig, 3, 200);
  // 水位回落但巡查未确认：解除被挂起，警情仍在
  const windows = bendWindows(rig, 4);
  assert.deepEqual(windows[3].changes, ['incident-clearing-held']);
  assert.equal(windows[3].state.alarm, 'watch');
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].activeIncident, 1);
  assert.deepEqual(rig.station.deliveries({ recipient: 'night-desk' }).items.map((item) => item.body.kind),
    ['incident-opened', 'incident-clearing-held']);
  // 挂起通知不重复发布
  watchWindow(rig, 4, 200);
  assert.deepEqual(bendWindows(rig, 5)[4].changes, []);
  assert.equal(rig.station.deliveries({ recipient: 'night-desk' }).items.length, 2);
  // 先登记巡查证明，再由责任人确认；签收投递不等于巡查确认
  assert.throws(() => rig.station.patrolConfirm({ id: 'patrol-1', reach: 'bend', by: 'night-desk' }),
    { code: 'proof-required' });
  const proved = rig.station.patrolProof({ id: 'patrol-1', proof: { at: START + 5 * WINDOW, note: 'bank inspected' } });
  assert.equal(proved.patrol.state, 'proved');
  assert.throws(() => rig.station.patrolConfirm({ id: 'patrol-1', reach: 'bend', by: 'day-desk' }),
    { code: 'not-responsible' });
  assert.equal(rig.station.duty({ reach: 'bend' }).reaches[0].patrols[0].state, 'proved');
  const confirmed = rig.station.patrolConfirm({ id: 'patrol-1', reach: 'bend', by: 'night-desk' });
  assert.equal(confirmed.patrol.state, 'confirmed');
  watchWindow(rig, 5, 200);
  assert.deepEqual(bendWindows(rig, 6)[5].changes, ['incident-cleared']);
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].activeIncident, null);
});

test('cross-reach patrol proof survives handover and the then-responsible party confirms', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  const recordWindow = (index, bendStage, branchStage) => {
    const offset = WINDOW * index;
    rig.at(offset + DEADLINE);
    rig.record(41, index, bars(offset, bendStage, 0));
    rig.record(42, index, bars(offset, bendStage));
    rig.record(94, index, [raw(offset + 1000, branchStage)]);
    return rig.station.seal({});
  };
  recordWindow(0, 450, 450);
  recordWindow(1, 450, 450);
  const patrol = rig.station.dispatchPatrol({
    id: 'patrol-x',
    assignee: 'night-desk',
    items: [{ reach: 'bend' }, { reach: 'branch' }]
  });
  assert.equal(patrol.created, true);
  assert.throws(() => rig.station.dispatchPatrol({ id: 'patrol-y', assignee: 'day-desk', items: [{ reach: 'bend' }] }),
    { code: 'unqualified-assignee' });
  // 交班发生在巡查进行中：bend 由新班接手，branch 仍归旧班
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + 2 * WINDOW + DEADLINE, incident: 'transfer' }]
  });
  recordWindow(2, 200, 200);
  recordWindow(3, 200, 200);
  assert.equal(rig.station.duty({ reach: 'bend' }).reaches[0].activeIncident, 1);
  assert.equal(rig.station.duty({ reach: 'branch' }).reaches[0].activeIncident, 1);
  // 交班后才送回的巡查证明保留原查看人
  const proved = rig.station.patrolProof({ id: 'patrol-x', proof: { at: START + 4 * WINDOW, note: 'joint inspection' } });
  assert.equal(proved.patrol.assignee, 'night-desk');
  // 处置决定由当时有权负责该警情的一方承接
  assert.throws(() => rig.station.patrolConfirm({ id: 'patrol-x', reach: 'bend', by: 'night-desk' }),
    { code: 'not-responsible' });
  rig.station.patrolConfirm({ id: 'patrol-x', reach: 'bend', by: 'day-desk' });
  // 同一份证明对仍由旧班负责的河段继续有效，且不被两班各自重复登记
  const done = rig.station.patrolConfirm({ id: 'patrol-x', reach: 'branch', by: 'night-desk' });
  assert.equal(done.patrol.state, 'confirmed');
  recordWindow(4, 200, 200);
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].activeIncident, null);
  assert.equal(rig.station.watch({ reach: 'branch' }).reaches[0].activeIncident, null);
  const view = rig.station.patrolInfo({ id: 'patrol-x' });
  assert.equal(view.assignee, 'night-desk');
  assert.deepEqual(view.items.map((item) => [item.reach, item.confirmedBy]),
    [['bend', 'day-desk'], ['branch', 'night-desk']]);
});

test('roster filings and patrol receipts survive redelivery', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  const filing = {
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + WINDOW + DEADLINE, incident: 'transfer' }]
  };
  assert.equal(rig.station.fileHandover(filing).created, true);
  const again = rig.station.fileHandover(filing);
  assert.equal(again.created, false);
  assert.deepEqual(again.handover, rig.station.handoverInfo({ id: 'shift-1' }));
  assert.throws(() => rig.station.fileHandover({
    ...filing,
    reaches: [{ reach: 'branch', to: ['day-desk'], effectiveAt: START, incident: 'transfer' }]
  }), { code: 'handover-conflict' });
  const dispatch = { id: 'patrol-1', assignee: 'day-desk', items: [{ reach: 'bend' }] };
  assert.equal(rig.station.dispatchPatrol(dispatch).created, true);
  assert.equal(rig.station.dispatchPatrol(dispatch).created, false);
  assert.throws(() => rig.station.dispatchPatrol({ ...dispatch, assignee: 'night-desk' }),
    { code: 'patrol-conflict' });
  const proof = { id: 'patrol-1', proof: { at: START + 3 * WINDOW, note: 'inspected' } };
  assert.equal(rig.station.patrolProof(proof).duplicate, false);
  assert.equal(rig.station.patrolProof(proof).duplicate, true);
  assert.throws(() => rig.station.patrolProof({ id: 'patrol-1', proof: { at: 1 } }), { code: 'proof-conflict' });
  const confirm = { id: 'patrol-1', reach: 'bend', by: 'day-desk' };
  assert.equal(rig.station.patrolConfirm(confirm).duplicate, false);
  assert.equal(rig.station.patrolConfirm(confirm).duplicate, true);
  assert.throws(() => rig.station.patrolConfirm({ ...confirm, note: 'changed' }), { code: 'confirm-conflict' });
});

test('handover state survives restart for supervisor verification', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  rig.restart();
  const handover = rig.station.handoverInfo({ id: 'shift-1' });
  assert.ok(handover.reaches[0].appliedAt !== null);
  assert.deepEqual(handover.reaches[0].effect.transferred, [{ bulletin: 1, from: 'night-desk' }]);
  assert.deepEqual(handover.reaches[0].effect.created, [{ bulletin: 1, to: 'day-desk' }]);
  assert.deepEqual(handover.reaches[0].effect.incident.holders, ['day-desk']);
  const inherited = rig.station.claim({ recipient: 'day-desk' }).delivery;
  assert.equal(inherited.id, 1);
  assert.equal(inherited.bulletin.kind, 'incident-opened');
  const applied = rig.station.audit({ kind: 'handover-applied' }).items;
  assert.equal(applied.length, 1);
  assert.equal(applied[0].reference, 'shift-1/bend');
  assert.equal(rig.station.handoverList({}).items.length, 1);
});

test('renaming a seat mid-incident keeps the same incident and its history', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  rig.station.fileHandover({
    id: 'rename-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['desk-bend-a'], effectiveAt: START + WINDOW + DEADLINE, incident: 'transfer' }]
  });
  watchWindow(rig, 2, 800);
  const items = rig.station.deliveries({ recipient: 'desk-bend-a' }).items;
  assert.equal(items.at(-1).body.kind, 'incident-escalated');
  assert.equal(items.at(-1).body.incident, 1);
  const desk = rig.station.watch({ reach: 'bend' }).reaches[0];
  assert.equal(desk.activeIncident, 1);
  assert.equal(desk.lastIncident, 1);
});

test('http exposes handover, duty and patrol routes', async (t) => {  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  const call = await web(t, rig.station);
  const post = (route, body) => call(route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const filing = {
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: 'day-desk', effectiveAt: START + DEADLINE }]
  };
  assert.equal((await post('/v1/handovers', filing)).status, 201);
  const again = await post('/v1/handovers', filing);
  assert.equal(again.status, 200);
  assert.equal((await again.json()).created, false);
  const duty = await (await call('/v1/duty?reach=bend')).json();
  assert.deepEqual(duty.reaches[0].holders, ['day-desk']);
  const info = await (await call('/v1/handover?id=shift-1')).json();
  assert.equal(info.reaches[0].incidentMode, 'transfer');
  assert.equal((await (await call('/v1/handovers')).json()).items.length, 1);
  assert.equal((await call('/v1/handover?id=nope')).status, 404);
  assert.equal((await post('/v1/patrols', { id: 'patrol-1', assignee: 'day-desk', items: [{ reach: 'bend' }] })).status, 201);
  assert.equal((await post('/v1/patrols/proof', { id: 'patrol-1', proof: { note: 'inspected' } })).status, 200);
  assert.equal((await post('/v1/patrols/confirm', { id: 'patrol-1', reach: 'bend', by: 'day-desk' })).status, 200);
  const patrol = await (await call('/v1/patrol?id=patrol-1')).json();
  assert.equal(patrol.state, 'confirmed');
  assert.equal((await (await call('/v1/patrols?reach=bend')).json()).items.length, 1);
  assert.equal((await post('/v1/handovers/withdraw', { id: 'shift-1', reason: 'revised' })).status, 409);
});

test('a reach returning to the original seat revives the transferred delivery once', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 900);
  const filing = (id, to) => rig.station.fileHandover({
    id,
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: [to], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  filing('h1', 'day-desk');
  assert.equal(rig.station.deliveries({ recipient: 'night-desk' }).items[0].state, 'transferred');
  filing('h2', 'night-desk');
  // 河段回到原席位：被转移的投递原样复活，而不是另起一件
  const revived = rig.station.deliveries({ recipient: 'night-desk' }).items;
  assert.equal(revived.length, 1);
  assert.equal(revived[0].state, 'pending');
  assert.equal(revived[0].reason, 'handover:h2');
  assert.equal(rig.station.deliveries({ recipient: 'day-desk' }).items[0].state, 'transferred');
  const claim = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.equal(claim.id, 1);
  assert.equal(claim.attempt, 1);
  assert.equal(rig.station.claim({ recipient: 'day-desk' }).delivery, null);
});

test('claim renewal, withdrawal and clearing time collide with a consistent duty view', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  rig.station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [
      { reach: 'bend', to: ['day-desk'], effectiveAt: START + WINDOW + DEADLINE, incident: 'continue' },
      { reach: 'branch', to: ['day-desk'], effectiveAt: START + 10 * WINDOW, incident: 'transfer' }
    ]
  });
  const first = rig.station.claim({ recipient: 'night-desk' }).delivery;
  rig.at(WINDOW + DEADLINE + 1001);
  // 接班请求撤回、旧班认领到期与续领撞在同一时刻
  assert.equal(rig.station.withdrawHandover({ id: 'shift-1', reason: 'branch stays' }).changed, true);
  assert.equal(rig.station.claim({ recipient: 'night-desk' }).readyAt, START + WINDOW + DEADLINE + 2001);
  rig.at(WINDOW + DEADLINE + 2001);
  const renewed = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.equal(renewed.id, first.id);
  assert.equal(renewed.attempt, 2);
  // 续办警情的有效认领仍归旧班，巡查责任与待生效交接一目了然
  const duty = rig.station.duty({ reach: 'bend' }).reaches[0];
  assert.deepEqual(duty.incidentDuty.holders, ['night-desk']);
  assert.deepEqual(duty.leased.map((entry) => entry.recipient), ['night-desk']);
  assert.deepEqual(duty.pendingHandovers, []);
  assert.equal(rig.station.settle({ recipient: 'night-desk', token: renewed.token, outcome: 'ack' }).delivery.state,
    'acknowledged');
  watchWindow(rig, 2, 200);
  watchWindow(rig, 3, 200);
  const nightBend = rig.station.deliveries({ recipient: 'night-desk' }).items
    .filter((item) => item.body.reach === 'bend');
  assert.equal(nightBend.at(-1).body.kind, 'incident-cleared');
  assert.equal(rig.station.duty({ reach: 'bend' }).reaches[0].activeIncident, null);
});

test('a patrol task can be redelivered after its incident closed', (t) => {
  const rig = testStation(t, solo());
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  watchWindow(rig, 1, 450);
  const dispatch = { id: 'patrol-1', assignee: 'night-desk', items: [{ reach: 'bend' }] };
  assert.equal(rig.station.dispatchPatrol(dispatch).created, true);
  rig.station.patrolProof({ id: 'patrol-1', proof: { note: 'inspected' } });
  rig.station.patrolConfirm({ id: 'patrol-1', reach: 'bend', by: 'night-desk' });
  watchWindow(rig, 2, 200);
  watchWindow(rig, 3, 200);
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].activeIncident, null);
  // 警情已办结后重送同一张任务单，仍返回原回执
  const again = rig.station.dispatchPatrol(dispatch);
  assert.equal(again.created, false);
  assert.equal(again.patrol.state, 'confirmed');
});

test('a version 1 station database migrates and keeps its history', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'riverwatch-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'station.sqlite');
  const db = new DatabaseSync(path);
  db.exec(BASE_SCHEMA);
  db.exec('PRAGMA user_version = 1');
  db.close();
  let time = START;
  const station = new RiverStation(path, () => time);
  t.after(() => station.close());
  station.initialize(fixture());
  station.boot({ device: 41, boot: 1, anchorAt: START, anchorTick: 0, ppm: 0 });
  station.boot({ device: 42, boot: 1, anchorAt: START, anchorTick: 0, ppm: 0 });
  time = START + DEADLINE;
  station.frame(makeFrame(41, 0, bars(0, 900, 0)));
  station.frame(makeFrame(42, 0, bars(0, 900)));
  station.seal({});
  const filed = station.fileHandover({
    id: 'shift-1',
    reason: 'patrol area adjustment',
    reaches: [{ reach: 'bend', to: ['day-desk'], effectiveAt: START + DEADLINE, incident: 'transfer' }]
  });
  assert.equal(filed.created, true);
  assert.deepEqual(station.duty({ reach: 'bend' }).reaches[0].holders, ['day-desk']);
  assert.equal(station.claim({ recipient: 'day-desk' }).delivery.bulletin.kind, 'incident-opened');
});

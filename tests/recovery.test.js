import assert from 'node:assert/strict';
import test from 'node:test';
import { RiverStation } from '../src/host/station.js';
import { QUALITY } from '../src/wire/burst.js';
import { beginGauges, fixture, makeFrame, raw, START, testStation } from './support.js';

test('startup, duplicate boot and frame retry retain original receipts after reopening', (t) => {
  const rig = testStation(t);
  assert.equal(rig.start.deployment.created, true);
  assert.equal(rig.station.initialize(fixture()).survey.created, false);
  assert.equal(rig.register(41).created, true);
  rig.at(18000);
  const bytes = makeFrame(41, 2, [raw(1000, 100), raw(1000, 7, 2)]);
  const original = rig.station.frame(bytes);
  const result = rig.station.bootInfo({ device: 41, boot: 1, from: 0, to: 20 });
  assert.deepEqual(result.missing, [{ from: 0, to: 1 }]);
  assert.deepEqual(result.observed, [{ sequence: 2, receivedAt: START + 18000 }]);
  rig.restart();
  rig.at(49000);
  assert.equal(rig.register(41).created, false);
  assert.deepEqual(rig.station.frame(bytes), { duplicate: true, receipt: original.receipt });
  const frame = rig.archive({ device: 41, boot: 1, sequence: 2 });
  assert.equal(frame.bytes, bytes.toString('base64'));
  assert.equal(frame.receipt.receivedAt, START + 18000);
  assert.deepEqual(rig.station.audit({ kind: 'frame-accepted' }).items.map(({ reference }) => reference), ['41/1/2']);
});

test('startup rejects invalid initial survey without committing a deployment', (t) => {
  const rig = testStation(t);
  const input = fixture();
  input.deployment.maxFutureMs = 0;
  assert.throws(() => rig.station.initialize(input), { code: 'deployment-conflict' });
  const peer = new RiverStation(':memory:', rig.clock);
  t.after(() => peer.close());
  input.survey.devices[0].channels[0].reach = 'unknown';
  assert.throws(() => peer.initialize(input), { code: 'invalid-survey' });
  assert.throws(() => peer.watch({}), { code: 'station-unconfigured' });
  assert.equal(peer.initialize(fixture()).survey.created, true);
});

test('conflicting sequence, clock lead and conflicting sample leave no partial records', (t) => {
  const rig = testStation(t);
  rig.register(41);
  assert.throws(() => rig.register(41, 1, { ppm: 2 }), { code: 'boot-conflict' });
  assert.throws(() => rig.record(41, 0, [raw(100, 200)], { boot: 2 }), { code: 'unknown-boot' });
  assert.throws(() => rig.record(41, 0, [raw(5001, 200)]), { code: 'clock-ahead' });
  rig.at(12000);
  rig.record(41, 0, [raw(100, 200)]);
  assert.throws(() => rig.record(41, 0, [raw(101, 200)]), { code: 'sequence-conflict' });
  assert.throws(() => rig.record(41, 1, [raw(1, 10), raw(100, 201)]), { code: 'sample-conflict' });
  assert.throws(() => rig.archive({ device: 41, boot: 1, sequence: 1 }), { code: 'missing-frame' });
  assert.equal(rig.station.observations({ from: START, to: START + 1000 }).items.length, 1);
  const accepted = rig.record(41, 1, [raw(1, 10), raw(100, 200)]);
  assert.equal(accepted.receipt.repeated, 1);
  assert.equal(accepted.receipt.recorded, 1);
  assert.equal(rig.station.bootInfo({ device: 41, boot: 1, from: 0, to: 1 }).missing.length, 0);
});

test('gateway spools are atomic across frames including recovery and audit effects', (t) => {
  const rig = testStation(t);
  rig.register(41);
  rig.at(10000);
  const last = makeFrame(41, 2, [raw(2000, 20)]);
  rig.station.frame(last);
  rig.station.requestRecovery({ id: 'return-a', device: 41, boot: 1, from: 0, to: 2 });
  const first = makeFrame(41, 0, [raw(800, 8)]);
  const conflict = makeFrame(41, 2, [raw(2000, 21)]);
  const asSpool = (...buffers) => ({
    device: 41, spool: 'ram-buffer', frames: buffers.map((item) => item.toString('base64'))
  });
  assert.throws(() => rig.station.spool(asSpool(first, conflict)), { code: 'sequence-conflict' });
  assert.throws(() => rig.station.spoolInfo({ device: 41, spool: 'ram-buffer' }), { code: 'missing-spool' });
  assert.throws(() => rig.station.frameInfo({ device: 41, boot: 1, sequence: 0 }), { code: 'missing-frame' });
  assert.deepEqual(rig.station.recoveryInfo({ id: 'return-a' }).outstanding, [{ from: 0, to: 1 }]);
  const accepted = rig.station.spool(asSpool(first, last));
  assert.deepEqual([accepted.receipt.newFrames, accepted.receipt.knownFrames, accepted.receipt.observations], [1, 1, 1]);
  assert.deepEqual(rig.station.recoveryInfo({ id: 'return-a' }).outstanding, [{ from: 1, to: 1 }]);
  rig.restart();
  assert.deepEqual(rig.station.spool(asSpool(first, last)).receipt, accepted.receipt);
  assert.throws(() => rig.station.spool(asSpool(last, first)), { code: 'spool-conflict' });
  assert.throws(() => rig.station.spool(asSpool(first, first)), { code: 'invalid-spool' });
  assert.deepEqual(rig.station.audit({ kind: 'recovery-frame-arrived' }).items.map(({ reference }) => reference), ['41/1/0']);
});

test('dispositions keep evidence when warehouse frames arrive after they were reported unavailable', (t) => {
  const rig = testStation(t);
  rig.register(41);
  rig.at(8000);
  rig.record(41, 4, [raw(7000, 700)]);
  const input = { id: 'damaged-buffer', device: 41, boot: 1, from: 1, to: 4 };
  assert.deepEqual(rig.station.requestRecovery(input).report.outstanding, [{ from: 1, to: 3 }]);
  assert.equal(rig.station.requestRecovery(input).created, false);
  assert.throws(() => rig.station.requestRecovery({ ...input, id: 'overlap' }), { code: 'recovery-active' });
  const initial = rig.station.recoveryWork({ device: 41, boot: 1 });
  assert.equal(initial.open.length, 1);
  assert.throws(() => rig.station.recordUnavailable({ id: input.id, sequences: [1, 4], reason: 'flash unreadable' }),
    { code: 'not-requested' });
  assert.equal(rig.station.recoveryInfo({ id: input.id }).declarations.length, 0);
  rig.station.recordUnavailable({ id: input.id, sequences: [1, 2], reason: 'flash unreadable' });
  rig.at(20000);
  rig.record(41, 3, [raw(6000, 600)]);
  assert.equal(rig.station.recoveryInfo({ id: input.id }).state, 'partially-unavailable');
  assert.notEqual(rig.station.recoveryWork({ device: 41, boot: 1 }).workKey, initial.workKey);
  rig.at(21000);
  rig.record(41, 1, [raw(3000, 300)]);
  const report = rig.station.recoveryInfo({ id: input.id });
  assert.deepEqual(report.unavailable, [{ from: 2, to: 2 }]);
  assert.deepEqual(report.declarations[0], {
    sequence: 1, at: START + 8000, reason: 'flash unreadable', laterReceivedAt: START + 21000
  });
  assert.equal(report.recovered, 2);
  rig.record(41, 2, [raw(4000, 400)]);
  assert.equal(rig.station.recoveryInfo({ id: input.id }).state, 'complete');
});

test('cancelled recovery is historical while the next plan can still satisfy the same gap', (t) => {
  const rig = testStation(t);
  rig.register(41);
  rig.at(8000);
  rig.record(41, 2, [raw(7000, 70)]);
  const input = { id: 'visit-a', device: 41, boot: 1, from: 0, to: 2 };
  rig.station.requestRecovery(input);
  assert.equal(rig.station.cancelRecovery({ id: input.id, reason: 'access closed' }).changed, true);
  assert.equal(rig.station.cancelRecovery({ id: input.id, reason: 'access closed' }).changed, false);
  rig.station.requestRecovery({ ...input, id: 'visit-b' });
  rig.at(10000);
  rig.record(41, 0, [raw(1000, 10)]);
  const cancelled = rig.station.recoveryInfo({ id: input.id });
  assert.equal(cancelled.state, 'cancelled');
  assert.deepEqual(cancelled.outstanding, []);
  assert.deepEqual(cancelled.afterCancellation, [{ sequence: 0, receivedAt: START + 10000 }]);
  assert.deepEqual(rig.station.recoveryInfo({ id: 'visit-b' }).outstanding, [{ from: 1, to: 1 }]);
});

test('paged ledger uses all sample identity parts and keeps rejected zero distinct from unknown', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  rig.at(2000);
  rig.record(42, 0, [raw(1000, 900)]);
  rig.record(41, 0, [raw(1000, 0), raw(1000, 100, 2, QUALITY.clipped)]);
  const query = { from: START, to: START + 1001, reach: 'bend', limit: 1 };
  const first = rig.station.observations(query);
  assert.equal(first.items[0].value, 0);
  assert.equal(first.items[0].device, 41);
  const second = rig.station.observations({ ...query, cursor: first.next });
  assert.equal(second.items[0].reason, 'clipped');
  assert.equal(second.items[0].value, null);
  const third = rig.station.observations({ ...query, cursor: second.next });
  assert.equal(third.items[0].device, 42);
  assert.equal(third.next, null);
  assert.throws(() => rig.station.observations({ ...query, cursor: 'bad' }), { code: 'invalid-cursor' });
  assert.equal(rig.station.observations({ ...query, status: 'rejected' }).items.length, 1);
});

test('link recency and measurement recency are independent and retain loss context', (t) => {
  const rig = testStation(t);
  rig.register(41);
  rig.at(47000);
  rig.record(41, 2, [raw(2000, 80), raw(45000, 350, 1, QUALITY.maintenance)]);
  rig.station.requestRecovery({ id: 'drive-check', device: 41, boot: 1, from: 0, to: 2 });
  const query = { reach: 'bend', freshMs: 6000, limit: 1 };
  const page = rig.station.deviceReadiness(query);
  const [device] = page.devices;
  assert.equal(device.link, 'active');
  assert.equal(device.channels[0].condition, 'quality-rejected');
  assert.equal(device.channels[0].latestLiveQualified.capturedAt, START + 2000);
  assert.equal(device.channels[1].condition, 'no-observation');
  assert.equal(device.outstandingRecoveryFrames, 2);
  assert.equal(page.next, 41);
  const more = rig.station.deviceReadiness({ ...query, after: page.next });
  assert.equal(more.devices[0].link, 'unheard');
});


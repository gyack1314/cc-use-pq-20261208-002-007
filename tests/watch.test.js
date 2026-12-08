import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { RiverStation } from '../src/host/station.js';
import { beginGauges, bars, bendWindows, DEADLINE, fixture, raw, START, testStation, watchWindow, WINDOW } from './support.js';

test('waiting until the lateness deadline retains a recovered gauge in an immutable window', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  rig.at(DEADLINE - 1);
  rig.record(41, 0, bars(0, 900, 0));
  assert.equal(rig.station.preview({ reach: 'bend' }).evidence.signal, 'gap');
  assert.deepEqual(rig.station.seal({}).windows, []);
  rig.record(42, 2, [raw(31000, 760)]);
  rig.station.requestRecovery({ id: 'recover-low', device: 42, boot: 1, from: 0, to: 2 });
  assert.equal(rig.station.preview({ reach: 'bend' }).evidence.signal, 'gap');
  rig.at(DEADLINE);
  rig.record(42, 0, [raw(1000, 750)]);
  assert.equal(rig.station.recoveryInfo({ id: 'recover-low' }).recovered, 1);
  assert.equal(rig.station.preview({ reach: 'bend' }).evidence.signal, 'alarm');
  const result = rig.station.seal({});
  const alarm = result.windows.find(({ reach }) => reach === 'bend');
  assert.equal(alarm.signal, 'alarm');
  assert.equal(alarm.bulletinIds.length, 1);
  const original = bendWindows(rig, 1);
  assert.deepEqual(original[0].changes, ['incident-opened']);
  assert.equal(original[0].measures.alarmVotes, 2);
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].activeIncident, 1);
  rig.at(DEADLINE + 2);
  const late = rig.record(42, 1, [raw(58000, 950)]);
  assert.equal(late.receipt.late, 1);
  assert.equal(rig.station.recoveryInfo({ id: 'recover-low' }).state, 'complete');
  const trace = rig.station.trace({ reach: 'bend', start: START, station: 'bend-lower', metric: 'stage' });
  assert.deepEqual(trace.evidence.map(({ sequence, value }) => [sequence, value]), [[0, 750], [2, 760]]);
  assert.equal(trace.evidence[1].frameFingerprint.length, 64);
  assert.equal(trace.lateSinceSeal.calibrated, 1);
  assert.equal(trace.observed, 760);
  assert.deepEqual(bendWindows(rig, 1), original);
});

test('coverage interlock resets confirmation, preserves active alarm, and clears after consecutive proof', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  watchWindow(rig, 0, 450);
  rig.at(WINDOW + DEADLINE);
  rig.record(41, 1, bars(WINDOW, 900, 0));
  rig.station.seal({});
  watchWindow(rig, 2, 500);
  watchWindow(rig, 3, 500);
  watchWindow(rig, 4, 850);
  rig.at(WINDOW * 5 + DEADLINE);
  rig.station.seal({});
  watchWindow(rig, 6, 100);
  watchWindow(rig, 7, 300);
  const windows = bendWindows(rig, 8);
  assert.deepEqual(windows.map(({ signal }) => signal),
    ['watch', 'gap', 'watch', 'watch', 'alarm', 'gap', 'clear', 'clear']);
  assert.deepEqual(windows.map(({ state }) => state.alarm),
    ['clear', 'clear', 'clear', 'watch', 'alarm', 'alarm', 'alarm', 'clear']);
  assert.deepEqual(windows[2].changes, ['coverage-restored']);
  assert.deepEqual(windows[4].changes, ['incident-escalated']);
  assert.deepEqual(windows[7].changes, ['incident-cleared']);
  const body = rig.station.deliveries({ recipient: 'east-desk' }).items.map(({ body }) => body);
  assert.deepEqual(body.filter(({ kind }) => kind.startsWith('incident-')).map(({ incident }) => incident), [1, 1, 1]);
});

test('sample selection respects slot replacement, rain accumulation, and no-clear with missing rain', (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  rig.at(DEADLINE);
  rig.record(41, 0, [
    raw(1000, 800), raw(1000, 10, 2),
    raw(2000, 290), raw(2000, 28, 2),
    raw(31000, 300), raw(31000, 23, 2)
  ]);
  rig.record(42, 0, bars(0, 290));
  const preview = rig.station.preview({ reach: 'bend' }).evidence;
  assert.equal(preview.signal, 'watch');
  const rain = preview.stations.find(({ metric }) => metric === 'rain');
  const upper = preview.stations.find(({ station, metric }) => station === 'bend-upper' && metric === 'stage');
  assert.deepEqual(rain.evidence.map(({ value }) => value), [28, 23]);
  assert.equal(rain.observed, 51);
  assert.equal(upper.observed, 300);
  rig.station.seal({});
  rig.at(WINDOW + DEADLINE);
  rig.record(41, 1, bars(WINDOW, 200));
  rig.record(42, 1, bars(WINDOW, 200));
  rig.station.seal({});
  assert.equal(bendWindows(rig, 2)[1].signal, 'hold');
});

test('chronological chunking of closure makes simultaneous recipients deterministic', (t) => {
  const rig = testStation(t);
  rig.at(WINDOW * 4 + DEADLINE);
  const first = rig.station.seal({ limit: 1 });
  assert.deepEqual(first.windows.map(({ reach }) => reach), ['bend']);
  assert.equal(first.more, true);
  const second = rig.station.seal({ limit: 3 });
  assert.deepEqual(second.windows.map(({ reach, start }) => [reach, start - START]), [
    ['branch', 0], ['bend', WINDOW], ['branch', WINDOW]
  ]);
  const page = rig.station.windows({ reach: 'bend', from: START, to: START + 2 * WINDOW, limit: 1 });
  assert.equal(page.next, START);
  assert.equal(rig.station.windows({ reach: 'bend', from: START, to: START + 2 * WINDOW, after: page.next }).items[0].start,
    START + WINDOW);
  const desk = rig.station.watch({ reach: 'bend' }).reaches[0];
  assert.equal(desk.dueWindows, 3);
  assert.equal(desk.oldestUnresolvedBulletinWindow, START);
});

test('claim expiration, retry and duplicate settlement preserve order and recipient independence', (t) => {
  const rig = testStation(t);
  rig.at(DEADLINE);
  rig.station.seal({});
  const first = rig.station.claim({ recipient: 'night-desk' }).delivery;
  const east = rig.station.claim({ recipient: 'east-desk' }).delivery;
  assert.equal(east.id, first.id);
  assert.throws(() => rig.station.settle({ recipient: 'east-desk', token: first.token, outcome: 'ack' }),
    { code: 'unknown-lease' });
  rig.restart();
  assert.equal(rig.station.claim({ recipient: 'night-desk' }).readyAt, START + DEADLINE + 1000);
  rig.at(DEADLINE + 1000);
  assert.throws(() => rig.station.settle({ recipient: 'night-desk', token: first.token, outcome: 'ack' }),
    { code: 'expired-lease' });
  assert.deepEqual(rig.station.claim({ recipient: 'night-desk' }),
    { delivery: null, readyAt: START + DEADLINE + 2000 });
  rig.at(DEADLINE + 2000);
  const second = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.equal(second.id, first.id);
  assert.equal(second.attempt, 2);
  assert.notEqual(second.token, first.token);
  const request = { recipient: 'night-desk', token: second.token, outcome: 'ack', note: 'heard on duty' };
  assert.equal(rig.station.settle(request).delivery.state, 'acknowledged');
  assert.equal(rig.station.settle(request).duplicate, true);
  assert.throws(() => rig.station.settle({ ...request, outcome: 'retry' }), { code: 'settlement-conflict' });
  const follow = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.equal(follow.bulletin.reach, 'branch');
  assert.equal(rig.station.attempts({ recipient: 'night-desk', bulletin: first.id }).attempts[0].outcome, 'expired');
  const bulletin = rig.station.bulletin({ bulletin: first.id, after: 'east-desk', limit: 1 });
  assert.deepEqual(bulletin.recipients.map(({ recipient, state }) => [recipient, state]), [
    ['night-desk', 'acknowledged']
  ]);
});

test('an exhausted attempt becomes auditable and unblocks the next notice', (t) => {
  const input = fixture();
  input.deployment.retryLimit = 1;
  const rig = testStation(t, input);
  rig.at(DEADLINE);
  rig.station.seal({});
  const first = rig.station.claim({ recipient: 'night-desk' }).delivery;
  const outcome = rig.station.settle({ recipient: 'night-desk', token: first.token, outcome: 'retry', note: 'radio unavailable' });
  assert.equal(outcome.delivery.state, 'exhausted');
  const next = rig.station.claim({ recipient: 'night-desk' }).delivery;
  assert.notEqual(next.id, first.id);
  assert.equal(next.bulletin.reach, 'branch');
  assert.equal(rig.station.deliveries({ recipient: 'night-desk', state: 'exhausted' }).items[0].reason, 'radio unavailable');
});

test('a second active handle cannot duplicate a claim or seal already published windows', (t) => {
  const rig = testStation(t);
  rig.at(DEADLINE);
  const peer = new RiverStation(rig.path, rig.clock);
  try {
    assert.equal(rig.station.seal({}).windows.length, 2);
    assert.equal(peer.seal({}).windows.length, 0);
    const first = peer.claim({ recipient: 'east-desk' }).delivery;
    assert.ok(first);
    assert.equal(rig.station.claim({ recipient: 'east-desk' }).delivery, null);
    rig.station.settle({ recipient: 'east-desk', token: first.token, outcome: 'ack' });
    assert.equal(peer.attempts({ recipient: 'east-desk', bulletin: first.id }).attempts.length, 1);
  } finally {
    peer.close();
  }
});

test('sqlite rollback recovers a child process exiting between publication writes', (t) => {
  const rig = testStation(t);
  rig.at(DEADLINE);
  const module = new URL('../src/host/station.js', import.meta.url).href;
  const code = [
    'import { RiverStation } from ' + JSON.stringify(module),
    'const station = new RiverStation(process.argv[1], () => ' + (START + DEADLINE) + ')',
    'station.store.transaction(() => {',
    "  station.store.run('UPDATE watch_state SET next_start = next_start + 60000')",
    "  station.store.audit(" + (START + DEADLINE) + ", 'abandoned', 'child', {})",
    '  process.exit(19)',
    '})'
  ].join('\n');
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code, rig.path], { encoding: 'utf8' });
  assert.equal(child.status, 19, child.stderr);
  rig.restart();
  assert.equal(rig.station.audit({ kind: 'abandoned' }).items.length, 0);
  assert.equal(rig.station.watch({ reach: 'bend' }).reaches[0].nextWindow, START);
  assert.equal(rig.station.seal({}).windows.length, 2);
  assert.equal(rig.station.deliveries({ recipient: 'east-desk' }).items.length, 1);
});


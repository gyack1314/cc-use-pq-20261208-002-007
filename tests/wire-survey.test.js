import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, decodeFrame, encodeFrame, QUALITY } from '../src/wire/burst.js';
import { validateDeployment } from '../src/survey/deployment.js';
import { eventTime } from '../src/receiver/clock.js';
import { interpret } from '../src/survey/catalog.js';
import { fixture, makeFrame, raw, START, testStation } from './support.js';

function repairChecksum(bytes) {
  bytes.writeUInt32BE(checksum(bytes.subarray(0, -4)), bytes.length - 4);
}

test('binary protocol preserves unsigned serials and signed measurements', () => {
  assert.equal(checksum(Buffer.from('123456789')), 0xcbf43926);
  const bytes = makeFrame(0xffffffff, 0xfffffffe, [
    raw(400, -75, 4),
    raw(400, 2147483647, 61, QUALITY.unstable),
    raw(604799999, -2147483648, 8, QUALITY.clipped)
  ], { boot: 0xfeedbeef });
  assert.equal(bytes.subarray(0, 4).toString('hex'), '52570100');
  assert.equal(bytes.readUInt32BE(4), 0xffffffff);
  assert.deepEqual(decodeFrame(bytes), {
    device: 0xffffffff,
    boot: 0xfeedbeef,
    sequence: 0xfffffffe,
    sentTick: 604799999,
    samples: [
      raw(400, -75, 4),
      raw(400, 2147483647, 61, QUALITY.unstable),
      raw(604799999, -2147483648, 8, QUALITY.clipped)
    ]
  });
});

test('wire validation tests the length, version, reserved bits and checksum independently', () => {
  const bytes = makeFrame(41, 2, [raw(100, 5)]);
  assert.throws(() => decodeFrame(bytes.subarray(0, -1)), { code: 'invalid-frame' });
  const corrupted = Buffer.from(bytes);
  corrupted[31] ^= 1;
  assert.throws(() => decodeFrame(corrupted), { code: 'bad-crc' });
  const version = Buffer.from(bytes);
  version[2] = 2;
  repairChecksum(version);
  assert.throws(() => decodeFrame(version), { code: 'invalid-frame-version' });
  const flags = Buffer.from(bytes);
  flags[21] = 1;
  repairChecksum(flags);
  assert.throws(() => decodeFrame(flags), { code: 'invalid-frame' });
  const count = Buffer.from(bytes);
  count[20] = 2;
  repairChecksum(count);
  assert.throws(() => decodeFrame(count), { code: 'invalid-frame' });
});

test('valid checksum cannot bypass row ordering and send tick checks', () => {
  const bytes = makeFrame(41, 1, [raw(150, 55), raw(240, 88)]);
  const unordered = Buffer.from(bytes);
  unordered.writeUInt32BE(300, 22);
  unordered.writeUInt32BE(400, 16);
  repairChecksum(unordered);
  assert.throws(() => decodeFrame(unordered), /ascending order/);
  const tooEarly = Buffer.from(bytes);
  tooEarly.writeUInt32BE(239, 16);
  repairChecksum(tooEarly);
  assert.throws(() => decodeFrame(tooEarly), /exceeds send tick/);
  const repeated = Buffer.from(bytes);
  repeated.writeUInt32BE(150, 32);
  repairChecksum(repeated);
  assert.throws(() => decodeFrame(repeated), /duplicate channel and tick/);
  assert.throws(() => encodeFrame({ device: 0, boot: 1, sequence: 0, samples: [] }), /device serial/);
});

test('clock applies corrections on both sides of nonzero anchors', () => {
  const clock = { anchor_at: START, anchor_tick: 10000, ppm: 500 };
  assert.equal(eventTime(clock, 0), START - 10005);
  assert.equal(eventTime(clock, 9999), START - 1);
  assert.equal(eventTime(clock, 10000), START);
  assert.equal(eventTime(clock, 12000), START + 2001);
  assert.equal(eventTime({ ...clock, ppm: -500 }, 20000), START + 9995);
});

test('configuration constrains cadence, watch quorum and ownership', () => {
  const a = fixture().deployment;
  assert.equal(validateDeployment(a).reaches[0].minimumGauges, 2);
  assert.throws(() => validateDeployment({ ...a, slotMs: 13000 }), { code: 'invalid-config' });
  assert.throws(() => validateDeployment({ ...a, startAt: START + 1 }), /boundaries/);
  a.recipients = [{ id: 'east-desk', reaches: ['bend'] }];
  assert.throws(() => validateDeployment(a), /no duty assignment/);
  a.recipients[0].reaches = ['different'];
  assert.throws(() => validateDeployment(a), /unknown reach/);
});

test('surveys reject duplicate physical contributions and retain valid initial revision', (t) => {
  const rig = testStation(t);
  const input = fixture().survey;
  input.revision = 'bank-2';
  input.effectiveAt = START + 60000;
  input.devices[1].channels[0].station = 'bend-upper';
  assert.throws(() => rig.station.survey(input), /station and metric binding/);
  assert.equal(rig.station.surveyInfo({ at: START + 60000 }).revision, 'bank-1');
  input.devices[1].channels[0].station = 'bend-alternate';
  const first = rig.station.survey(input);
  assert.equal(first.created, true);
  input.devices.reverse();
  assert.equal(rig.station.survey(input).created, false);
  input.devices[0].channels[0].curve[1].value = 999;
  assert.throws(() => rig.station.survey(input), { code: 'survey-conflict' });
  assert.equal(rig.station.surveyInfo({ at: START + 59999 }).revision, 'bank-1');
});

test('catalog interpolates local offsets and preserves zero and diagnostic reasons', () => {
  const old = fixture().survey;
  old.devices[0].channels[0].curve = [
    { raw: -20, value: -60 }, { raw: 0, value: 0 }, { raw: 10, value: 35 }
  ];
  const decided = (reading, channel = 1, flags = 0) => interpret(old, 41, raw(0, reading, channel, flags));
  assert.equal(decided(-15).value, -45);
  assert.equal(decided(0).value, 0);
  assert.equal(decided(1).value, 4);
  assert.equal(decided(10).value, 35);
  assert.equal(decided(11).reason, 'outside-calibration');
  assert.equal(decided(4, 6).reason, 'unbound-channel');
  assert.equal(decided(2, 1, QUALITY.maintenance | QUALITY.clipped).reason, 'maintenance');
  assert.equal(interpret(null, 41, raw(0, 4)).reason, 'no-survey');
});

test('a straddling burst uses the survey at each sample time, including exact boundary', (t) => {
  const rig = testStation(t);
  const next = fixture().survey;
  next.revision = 'offset-2';
  next.effectiveAt = START + 30000;
  next.devices[0].channels[0].curve[1].value = 2000;
  rig.station.survey(next);
  rig.register(41);
  rig.at(35000);
  const result = rig.record(41, 0, [raw(29999, 400), raw(30000, 400), raw(30001, 400)]);
  assert.equal(result.receipt.usable, 3);
  const rows = rig.station.observations({ from: START, to: START + 40000 }).items;
  assert.deepEqual(rows.map(({ capturedAt, value, revision }) => [capturedAt - START, value, revision]), [
    [29999, 400, 'bank-1'], [30000, 800, 'offset-2'], [30001, 800, 'offset-2']
  ]);
  next.effectiveAt = START + 30001;
  next.revision = 'offset-too-late';
  assert.throws(() => rig.station.survey(next), { code: 'survey-retroactive' });
});

test('past boot registration can resume after a catalog moves on', (t) => {
  const rig = testStation(t);
  const next = fixture().survey;
  next.revision = 'replacement';
  next.effectiveAt = START + 60000;
  next.devices = next.devices.filter((item) => item.serial !== 41);
  rig.station.survey(next);
  rig.at(70000);
  assert.equal(rig.register(41).created, true);
  assert.throws(() => rig.register(41, 2, { anchorAt: START + 60000 }), { code: 'unregistered-device' });
  const frame = rig.record(41, 0, [raw(59000, 55), raw(61000, 72)]);
  assert.equal(frame.receipt.usable, 1);
  assert.equal(frame.receipt.rejected['unbound-channel'], 1);
});


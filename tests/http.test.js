import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { listener } from '../src/host/http.js';
import { canonical, digest } from '../src/support/values.js';
import { verifyBundle } from '../src/watch/bundle.js';
import { beginGauges, makeFrame, raw, START, testStation, watchWindow } from './support.js';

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

test('http inputs enforce caller boundary, byte format and request shape', async (t) => {
  const rig = testStation(t);
  rig.register(41);
  rig.at(9000);
  const call = await web(t, rig.station);
  const crossSite = await call('/v1/watch', { headers: { origin: 'https://invalid.example' } });
  assert.equal(crossSite.status, 403);
  const wrong = await call('/v1/frame', { method: 'POST', body: '{}' });
  assert.equal(wrong.status, 415);
  const oversize = await call('/v1/frame', {
    method: 'POST', body: Buffer.alloc(2000), headers: { 'content-type': 'application/octet-stream' }
  });
  assert.equal(oversize.status, 413);
  const body = makeFrame(41, 0, [raw(1000, 650)]);
  const headers = { 'content-type': 'application/octet-stream' };
  assert.equal((await call('/v1/frame', { method: 'POST', headers, body })).status, 201);
  const retry = await call('/v1/frame', { method: 'POST', headers, body });
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).duplicate, true);
  const unsupported = await call('/v1/frame', { method: 'DELETE' });
  assert.equal(unsupported.status, 405);
  assert.equal(unsupported.headers.get('allow'), 'GET, POST');
  const ledger = await call('/v1/observations?from=' + START + '&to=' + (START + 2000));
  assert.equal((await ledger.json()).items[0].value, 650);
  const duplicateQuery = await call('/v1/watch?reach=bend&reach=bend');
  assert.equal(duplicateQuery.status, 400);
  const invalidUtf8 = await call('/v1/seal', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: Buffer.from([123, 0xff, 125])
  });
  assert.equal(invalidUtf8.status, 400);
});

test('portable evidence verifies raw samples and projection after transfer', async (t) => {
  const rig = testStation(t);
  beginGauges(rig);
  watchWindow(rig, 0, 905, 0);
  const call = await web(t, rig.station);
  const route = '/v1/evidence-pack?reach=bend&station=bend-upper&metric=stage&start=' + START;
  const first = await call(route);
  assert.equal(first.status, 200);
  const packed = await first.json();
  assert.deepEqual(verifyBundle(packed), {
    station: 'bend-upper', window: START, selected: 2, observed: 905, qualified: true, sha256: packed.sha256
  });
  rig.record(41, 2, [raw(39000, 991)]);
  assert.equal((await (await call(route)).json()).sha256, packed.sha256);
  const tampered = structuredClone(packed);
  tampered.payload.sealed.evidence[0].value = 12;
  assert.throws(() => verifyBundle(tampered), /checksum/);
  tampered.sha256 = digest(canonical(tampered.payload));
  assert.throws(() => verifyBundle(tampered), /calibrated evidence/);
  assert.equal((await call(route.replace('bend-upper', 'unknown'))).status, 404);
});


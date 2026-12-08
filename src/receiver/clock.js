import { fail, integer, roundRatio, shape } from '../support/values.js';
import { hasRegisteredDevice } from '../survey/catalog.js';
import { MAX_TICK } from '../wire/burst.js';

function bootFields(input) {
  shape(input, ['device', 'boot', 'anchorTick', 'anchorAt', 'ppm'], [], 'boot registration');
  return {
    device: integer(input.device, 'device serial', 1, 0xffffffff),
    marker: integer(input.boot, 'boot marker', 1, 0xffffffff),
    anchor_tick: integer(input.anchorTick, 'anchor tick', 0, MAX_TICK),
    anchor_at: integer(input.anchorAt, 'anchor time', 0, Number.MAX_SAFE_INTEGER - 2 * MAX_TICK),
    ppm: integer(input.ppm, 'correction in ppm', -500, 500)
  };
}

function sameClock(a, b) {
  return a.anchor_tick === b.anchor_tick && a.anchor_at === b.anchor_at && a.ppm === b.ppm;
}

export function lookupBoot(store, device, marker) {
  const row = store.get('SELECT * FROM boots WHERE device = ? AND marker = ?', device, marker);
  if (!row) {
    fail('unknown-boot', 'register the frame boot before receiving observations', 409);
  }
  return row;
}

function publicBoot(row) {
  return {
    device: row.device,
    boot: row.marker,
    openedAt: row.opened_at,
    anchorAt: row.anchor_at,
    anchorTick: row.anchor_tick,
    ppm: row.ppm,
    maxSequence: row.max_sequence < 0 ? null : row.max_sequence
  };
}

export function bootStart(store, input, config, now) {
  const boot = bootFields(input);
  const existing = store.get('SELECT * FROM boots WHERE device = ? AND marker = ?', boot.device, boot.marker);
  if (existing) {
    if (!sameClock(boot, existing)) {
      fail('boot-conflict', 'boot marker already identifies a different clock', 409);
    }
    return { created: false, boot: publicBoot(existing) };
  }
  if (boot.anchor_at > now + config.maxFutureMs || eventTime(boot, 0) < 0) {
    fail('clock-anchor', 'boot anchor is outside the supported time range');
  }
  if (!hasRegisteredDevice(store, boot.device, Math.max(boot.anchor_at, config.startAt))) {
    fail('unregistered-device', 'device was not registered at the boot anchor', 409);
  }
  store.run(
    'INSERT INTO boots(device, marker, opened_at, anchor_tick, anchor_at, ppm) VALUES (?,?,?,?,?,?)',
    boot.device, boot.marker, now, boot.anchor_tick, boot.anchor_at, boot.ppm
  );
  const reference = boot.device + '/' + boot.marker;
  const opened = publicBoot({ ...boot, opened_at: now, max_sequence: -1 });
  store.audit(now, 'boot-registered', reference, opened);
  return { created: true, boot: opened };
}

export function eventTime(boot, tick) {
  const elapsed = tick - boot.anchor_tick;
  return boot.anchor_at + elapsed + roundRatio(elapsed * boot.ppm, 1000000);
}

export function inspectBoot(store, device, marker, from, to) {
  integer(device, 'device serial', 1, 0xffffffff);
  integer(marker, 'boot marker', 1, 0xffffffff);
  const boot = lookupBoot(store, device, marker);
  integer(from, 'first sequence', 0, 0xffffffff);
  integer(to, 'last sequence', from, Math.min(0xffffffff, from + 9999));
  const last = Math.min(boot.max_sequence, to);
  const observed = store.all(
    'SELECT sequence, received_at FROM frames WHERE device = ? AND marker = ? AND sequence BETWEEN ? AND ? ORDER BY sequence',
    device, marker, from, last
  );
  const missing = [];
  let expected = from;
  for (const { sequence } of observed) {
    if (sequence > expected) {
      missing.push({ from: expected, to: sequence - 1 });
    }
    expected = sequence + 1;
  }
  if (expected <= last) {
    missing.push({ from: expected, to: last });
  }
  return {
    ...publicBoot(boot), from, to, missing,
    observed: observed.map(({ sequence, received_at }) => ({ sequence, receivedAt: received_at }))
  };
}


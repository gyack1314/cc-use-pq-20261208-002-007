import { canonical, digest, fail, integer, list, shape, word } from '../support/values.js';
import { decodeFrame, MAX_FRAME_BYTES } from '../wire/burst.js';
import { receive } from './intake.js';

export const MAX_SPOOL_FRAMES = 96;
export const MAX_SPOOL_BYTES = 96000;

function spoolFrames(input) {
  const available = list(input.frames, 'spool frames', 1, MAX_SPOOL_FRAMES);
  const unique = new Set();
  return available.map((encoded) => {
    if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(MAX_FRAME_BYTES / 3)) {
      fail('invalid-spool', 'frame must be encoded as bounded base64');
    }
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) {
      fail('invalid-spool', 'frame base64 is not canonical');
    }
    const decoded = decodeFrame(bytes);
    if (decoded.device !== input.device) {
      fail('invalid-spool', 'spool belongs to a single device');
    }
    const key = decoded.boot + '/' + decoded.sequence;
    if (unique.has(key)) {
      fail('invalid-spool', 'a spool cannot repeat a frame key');
    }
    unique.add(key);
    return { bytes, key };
  });
}

function spoolReference(device, spool) {
  return device + '/' + spool;
}

export function receiveSpool(store, input, config, now) {
  shape(input, ['device', 'spool', 'frames'], [], 'gateway spool');
  const device = integer(input.device, 'device serial', 1, 0xffffffff);
  const spool = word(input.spool, 'spool id');
  const frames = spoolFrames(input);
  const fingerprint = digest(canonical(frames.map(({ bytes }) => digest(bytes))));
  const prior = store.get('SELECT fingerprint, receipt FROM spools WHERE device = ? AND spool = ?', device, spool);
  if (prior) {
    if (prior.fingerprint !== fingerprint) {
      fail('spool-conflict', 'spool id already identifies different frame bytes or order', 409);
    }
    return { duplicate: true, receipt: JSON.parse(prior.receipt) };
  }
  const receipt = {
    device,
    spool,
    fingerprint,
    receivedAt: now,
    newFrames: 0,
    knownFrames: 0,
    observations: 0,
    lateObservations: 0,
    frames: []
  };
  for (const { bytes, key } of frames) {
    const accepted = receive(store, bytes, config, now);
    receipt.frames.push({
      key,
      duplicate: accepted.duplicate,
      fingerprint: accepted.receipt.fingerprint,
      firstReceivedAt: accepted.receipt.receivedAt
    });
    if (accepted.duplicate) {
      receipt.knownFrames += 1;
    } else {
      receipt.newFrames += 1;
      receipt.observations += accepted.receipt.recorded;
      receipt.lateObservations += accepted.receipt.late;
    }
  }
  store.run('INSERT INTO spools(device, spool, received_at, fingerprint, receipt) VALUES (?,?,?,?,?)',
    device, spool, now, fingerprint, canonical(receipt));
  store.audit(now, 'spool-accepted', spoolReference(device, spool), {
    fingerprint, newFrames: receipt.newFrames, knownFrames: receipt.knownFrames, observations: receipt.observations
  });
  return { duplicate: false, receipt };
}

export function spoolEvidence(store, device, spool) {
  integer(device, 'device serial', 1, 0xffffffff);
  word(spool, 'spool id');
  const row = store.get('SELECT receipt FROM spools WHERE device = ? AND spool = ?', device, spool);
  if (!row) {
    fail('missing-spool', 'spool has not been received', 404);
  }
  return JSON.parse(row.receipt);
}


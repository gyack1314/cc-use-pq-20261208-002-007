import { fail, integer, list } from '../support/values.js';

export const HEADER_BYTES = 22;
export const ROW_BYTES = 10;
export const TRAILER_BYTES = 4;
const MAX_ROWS = 64;
export const MAX_FRAME_BYTES = HEADER_BYTES + MAX_ROWS * ROW_BYTES + TRAILER_BYTES;
export const MAX_TICK = 604799999;
const MAGIC = 0x5257;
const VERSION = 1;

export const QUALITY = Object.freeze({
  unstable: 1,
  maintenance: 2,
  clipped: 4
});

const FLAG_MASK = QUALITY.unstable | QUALITY.maintenance | QUALITY.clipped;
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, byte) => {
  let crc = byte;
  for (let bit = 0; bit < 8; bit += 1) {
    crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return crc >>> 0;
});

export function checksum(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ byte) & 255];
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function validateRow(row, seen, previousTick) {
  integer(row.tick, 'sample tick', 0, MAX_TICK);
  integer(row.channel, 'channel', 1, 63);
  integer(row.raw, 'raw reading', -2147483648, 2147483647);
  integer(row.flags, 'quality flags', 0, FLAG_MASK);
  if (row.tick < previousTick) {
    fail('invalid-frame', 'sample ticks must be in ascending order');
  }
  const key = row.tick + '/' + row.channel;
  if (seen.has(key)) {
    fail('invalid-frame', 'duplicate channel and tick within a frame');
  }
  seen.add(key);
}

function validateHeader({ device, boot, sequence }) {
  integer(device, 'device serial', 1, 0xffffffff);
  integer(boot, 'boot marker', 1, 0xffffffff);
  integer(sequence, 'frame sequence', 0, 0xffffffff);
}

export function decodeFrame(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < HEADER_BYTES + ROW_BYTES + TRAILER_BYTES
      || bytes.length > MAX_FRAME_BYTES) {
    fail('invalid-frame', 'unexpected frame length', 400);
  }
  if (bytes.readUInt16BE(0) !== MAGIC) {
    fail('invalid-frame', 'unrecognized frame marker', 400);
  }
  if (bytes[2] !== VERSION) {
    fail('invalid-frame-version', 'unsupported frame version', 400);
  }
  if (bytes[3] || bytes[21]) {
    fail('invalid-frame', 'reserved header bytes must be zero', 400);
  }
  const count = bytes[20];
  if (!count || count > MAX_ROWS || HEADER_BYTES + count * ROW_BYTES + TRAILER_BYTES !== bytes.length) {
    fail('invalid-frame', 'row count does not match length', 400);
  }
  const trailer = bytes.length - TRAILER_BYTES;
  if (bytes.readUInt32BE(trailer) !== checksum(bytes.subarray(0, trailer))) {
    fail('bad-crc', 'frame failed the checksum', 400);
  }
  const frame = {
    device: bytes.readUInt32BE(4),
    boot: bytes.readUInt32BE(8),
    sequence: bytes.readUInt32BE(12),
    sentTick: bytes.readUInt32BE(16),
    samples: []
  };
  validateHeader(frame);
  integer(frame.sentTick, 'frame send tick', 0, MAX_TICK);
  const seen = new Set();
  let previousTick = -1;
  for (let offset = HEADER_BYTES; offset < trailer; offset += ROW_BYTES) {
    const row = {
      tick: bytes.readUInt32BE(offset),
      channel: bytes[offset + 4],
      flags: bytes[offset + 5],
      raw: bytes.readInt32BE(offset + 6)
    };
    validateRow(row, seen, previousTick);
    if (row.tick > frame.sentTick) {
      fail('invalid-frame', 'sample exceeds send tick', 400);
    }
    previousTick = row.tick;
    frame.samples.push(row);
  }
  return frame;
}

export function encodeFrame(frame) {
  validateHeader(frame);
  integer(frame.sentTick, 'frame send tick', 0, MAX_TICK);
  list(frame.samples, 'samples', 1, MAX_ROWS);
  const size = HEADER_BYTES + frame.samples.length * ROW_BYTES + TRAILER_BYTES;
  const bytes = Buffer.alloc(size);
  bytes.writeUInt16BE(MAGIC, 0);
  bytes[2] = VERSION;
  bytes.writeUInt32BE(frame.device, 4);
  bytes.writeUInt32BE(frame.boot, 8);
  bytes.writeUInt32BE(frame.sequence, 12);
  bytes.writeUInt32BE(frame.sentTick, 16);
  bytes[20] = frame.samples.length;
  const seen = new Set();
  let previousTick = -1;
  for (const [index, row] of frame.samples.entries()) {
    validateRow(row, seen, previousTick);
    if (row.tick > frame.sentTick) {
      fail('invalid-frame', 'sample exceeds send tick');
    }
    previousTick = row.tick;
    const offset = HEADER_BYTES + index * ROW_BYTES;
    bytes.writeUInt32BE(row.tick, offset);
    bytes[offset + 4] = row.channel;
    bytes[offset + 5] = row.flags;
    bytes.writeInt32BE(row.raw, offset + 6);
  }
  bytes.writeUInt32BE(checksum(bytes.subarray(0, -TRAILER_BYTES)), size - TRAILER_BYTES);
  return bytes;
}


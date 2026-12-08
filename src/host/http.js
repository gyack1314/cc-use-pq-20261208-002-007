import { createServer } from 'node:http';
import { fail, parseJson, StationError } from '../support/values.js';
import { MAX_FRAME_BYTES } from '../wire/burst.js';
import { MAX_SPOOL_BYTES } from '../receiver/spool.js';

const REQUEST_LIMIT = 128 * 1024;
const GET = new Map([
  ['/v1/survey', 'surveyInfo'],
  ['/v1/boot', 'bootInfo'],
  ['/v1/frame', 'frameInfo'],
  ['/v1/spool', 'spoolInfo'],
  ['/v1/observations', 'observations'],
  ['/v1/windows', 'windows'],
  ['/v1/watch', 'watch'],
  ['/v1/preview', 'preview'],
  ['/v1/deliveries', 'deliveries'],
  ['/v1/attempts', 'attempts'],
  ['/v1/audit', 'audit'],
  ['/v1/recovery', 'recoveryInfo'],
  ['/v1/recovery/work', 'recoveryWork'],
  ['/v1/devices', 'deviceReadiness'],
  ['/v1/trace', 'trace'],
  ['/v1/bulletin', 'bulletin'],
  ['/v1/evidence-pack', 'evidenceBundle'],
  ['/v1/handover', 'handoverInfo'],
  ['/v1/handovers', 'handoverList'],
  ['/v1/duty', 'duty'],
  ['/v1/patrol', 'patrolInfo'],
  ['/v1/patrols', 'patrolList']
]);
const POST = new Map([
  ['/v1/surveys', 'survey'],
  ['/v1/boots', 'boot'],
  ['/v1/frame', 'frame'],
  ['/v1/spool', 'spool'],
  ['/v1/seal', 'seal'],
  ['/v1/claims', 'claim'],
  ['/v1/settlements', 'settle'],
  ['/v1/recovery', 'requestRecovery'],
  ['/v1/recovery/unavailable', 'recordUnavailable'],
  ['/v1/recovery/cancel', 'cancelRecovery'],
  ['/v1/handovers', 'fileHandover'],
  ['/v1/handovers/withdraw', 'withdrawHandover'],
  ['/v1/patrols', 'dispatchPatrol'],
  ['/v1/patrols/proof', 'patrolProof'],
  ['/v1/patrols/confirm', 'patrolConfirm']
]);
const NUMBER_FIELDS = new Set([
  'at', 'asOf', 'from', 'to', 'start', 'device', 'boot', 'sequence', 'limit', 'after', 'bulletin', 'lookbackMs', 'freshMs'
]);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function readTarget(request) {
  const host = request.headers.host;
  if (typeof host !== 'string' || !/^127\.0\.0\.1(?::\d{1,5})?$/.test(host)
      || request.headers.origin !== undefined || request.headers['sec-fetch-site'] === 'cross-site') {
    fail('local-clients-only', 'use a local trusted client', 403);
  }
  if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.includes('#')) {
    fail('malformed-target', 'expected a local path', 400);
  }
  return new URL(request.url, 'http://127.0.0.1');
}

function readQuery(params, operation) {
  const input = Object.create(null);
  for (const [name, value] of params) {
    if (Object.hasOwn(input, name)) {
      fail('invalid-query', 'a query parameter can appear only once', 400);
    }
    if (NUMBER_FIELDS.has(name) && !(operation === 'bulletin' && name === 'after')) {
      if (!/^\d+$/.test(value)) {
        fail('invalid-query', 'expected an integer for ' + name, 400);
      }
      input[name] = Number(value);
    } else {
      input[name] = value;
    }
  }
  return input;
}

async function bodyBytes(request, limit, expected) {
  const mime = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (mime !== expected || request.headers['content-encoding'] !== undefined) {
    fail('media-type', 'expected uncompressed ' + expected, 415);
  }
  const declared = request.headers['content-length'];
  if (declared !== undefined && Number(declared) > limit) {
    fail('body-too-large', 'request exceeds the frame or message limit', 413);
  }
  let length = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) {
      fail('body-too-large', 'request exceeds the frame or message limit', 413);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function commandInput(request, command) {
  if (command === 'frame') {
    return bodyBytes(request, MAX_FRAME_BYTES, 'application/octet-stream');
  }
  const bytes = await bodyBytes(request, command === 'spool' ? MAX_SPOOL_BYTES : REQUEST_LIMIT, 'application/json');
  let decoded;
  try {
    decoded = utf8.decode(bytes);
  } catch {
    fail('invalid-json', 'request must use UTF-8', 400);
  }
  return parseJson(decoded, 'request body');
}

function send(response, status, content, extra = {}) {
  const raw = Buffer.from(JSON.stringify(content) + '\n');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': raw.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra
  });
  response.end(raw);
}

async function dispatch(station, request, response) {
  const target = readTarget(request);
  const read = GET.get(target.pathname);
  const command = POST.get(target.pathname);
  if (request.method === 'GET' && read) {
    const result = station[read](readQuery(target.searchParams, read));
    send(response, 200, result);
    return;
  }
  if (request.method === 'POST' && command) {
    if (target.search) {
      fail('invalid-query', 'command arguments belong in the body', 400);
    }
    const input = await commandInput(request, command);
    const result = station[command](input);
    const created = result.created === true || (['frame', 'spool'].includes(command) && !result.duplicate);
    send(response, created ? 201 : 200, result);
    return;
  }
  if (read || command) {
    const allow = [read && 'GET', command && 'POST'].filter(Boolean).join(', ');
    send(response, 405, { error: 'method', message: 'method is unavailable on this path' }, { allow });
    return;
  }
  fail('no-route', 'unknown station route', 404);
}

export function listener(station, report = console.error) {
  return createServer({
    headersTimeout: 10000,
    requestTimeout: 15000,
    keepAliveTimeout: 3000,
    maxHeaderSize: 8192
  }, async (request, response) => {
    try {
      await dispatch(station, request, response);
    } catch (error) {
      if (!response.writable || response.destroyed) {
        return;
      }
      const quitting = !request.readableEnded;
      if (quitting) {
        request.resume();
      }
      const extra = quitting ? { connection: 'close' } : {};
      if (error instanceof StationError) {
        send(response, error.status, { error: error.code, message: error.message }, extra);
      } else if (error.errcode === 5 || error.errcode === 6) {
        send(response, 503, { error: 'station-busy', message: 'retry when the station is available' }, extra);
      } else {
        report(error);
        send(response, 500, { error: 'internal', message: 'station could not finish the operation' }, extra);
      }
    }
  });
}


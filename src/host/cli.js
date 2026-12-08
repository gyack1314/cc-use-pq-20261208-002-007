import { readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { RiverStation } from './station.js';
import { listener } from './http.js';
import { verifyBundle } from '../watch/bundle.js';
import { fail, integer, parseJson, StationError } from '../support/values.js';

const usage = [
  'node src/host/cli.js init STATE.sqlite DEPLOYMENT.json',
  'node src/host/cli.js serve STATE.sqlite [PORT]',
  'node src/host/cli.js survey STATE.sqlite SURVEY.json',
  'node src/host/cli.js spool STATE.sqlite SPOOL.json',
  'node src/host/cli.js handover STATE.sqlite HANDOVER.json',
  'node src/host/cli.js patrol STATE.sqlite PATROL.json',
  'node src/host/cli.js status STATE.sqlite',
  'node src/host/cli.js verify EVIDENCE.json'
].join('\n');

const FILE_INPUT = new Map([
  ['init', 'initialize'],
  ['survey', 'survey'],
  ['spool', 'spool'],
  ['handover', 'fileHandover'],
  ['patrol', 'dispatchPatrol']
]);

async function listen(station, port) {
  const server = listener(station);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  process.stdout.write(JSON.stringify({ listening: 'http://127.0.0.1:' + server.address().port }) + '\n');
  const stop = () => server.close();
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  try {
    await once(server, 'close');
  } finally {
    process.removeListener('SIGTERM', stop);
    process.removeListener('SIGINT', stop);
  }
}

async function run(args) {
  const [command, database, argument, ...rest] = args;
  const handler = FILE_INPUT.get(command);
  if (command === '--help' && args.length === 1) {
    process.stdout.write(usage + '\n');
    return;
  }
  if (command === 'verify' && args.length === 2) {
    const result = verifyBundle(parseJson(await readFile(database, 'utf8'), database));
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  if (!database || rest.length || (handler && !argument)
      || (command === 'status' && argument) || (!handler && !['serve', 'status'].includes(command))) {
    fail('usage', usage, 400);
  }
  const station = new RiverStation(database);
  try {
    if (command === 'serve') {
      station.store.config();
      const port = integer(argument === undefined ? 8080 : Number(argument), 'port', 0, 65535);
      await listen(station, port);
    } else {
      const result = handler
        ? station[handler](parseJson(await readFile(argument, 'utf8'), argument))
        : station.watch({});
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    }
  } finally {
    station.close();
  }
}

try {
  await run(process.argv.slice(2));
} catch (error) {
  if (error instanceof StationError) {
    process.stderr.write(JSON.stringify({ error: error.code, message: error.message }) + '\n');
    process.exitCode = 2;
  } else {
    console.error(error);
    process.exitCode = 1;
  }
}


// Installed only in the temporary scripts directory. This client has no real OS fallback.
import net from 'node:net';
import path from 'node:path';
import { execFile } from 'node:child_process';

const args = process.argv.slice(2);
// Publish a batch read only after the real batch executor has finished all actions.
const batch = args[0] === 'batch-act' ? await new Promise(resolve => {
  execFile(process.execPath, [path.join(import.meta.dirname, 'lib/live-actions.mjs'), ...args],
    (error, stdout, stderr) => resolve({ stdout, stderr, exitCode: error ? 1 : 0 }));
}) : null;
const socket = net.createConnection(path.join(import.meta.dirname, 'desktop.sock'));
socket.on('connect', () => socket.write(JSON.stringify(batch ? { batchResult: batch.stdout } : { args }) + '\n'));
let data = '';
socket.setEncoding('utf8').on('data', chunk => { data += chunk; });
socket.on('end', () => {
  const { stdout, stderr, exitCode } = batch ?? JSON.parse(data);
  if (stdout) console.log(stdout);
  if (stderr) console.error(stderr);
  process.exitCode = exitCode;
});

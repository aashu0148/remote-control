import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export async function cursorEvents(fields) {
  const event = { ...fields, actionId: randomUUID() };
  const home = process.env.STEWARD_HOME || path.join(os.homedir(), '.steward');
  const token = process.env.STEWARD_INTERNAL_TOKEN || (await readFile(path.join(home, '.internal-token'), 'utf8').catch(() => '')).trim();
  const url = new URL('/internal/cursor', process.env.STEWARD_LOCAL_URL || 'http://127.0.0.1:8443');
  const publish = async (phase, reason) => {
    if (!token) return process.env.STEWARD_ENFORCE_LIVE_PAUSE !== '1';
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(600),
      headers: { 'content-type': 'application/json', 'x-steward-internal-token': token },
      body: JSON.stringify({ ...event, phase, reason }),
    }).catch(() => null);
    return res?.ok;
  };
  return publish;
}

export async function reportRefusal(kind, reason) {
  const publish = await cursorEvents({ kind, method: 'preflight' });
  await publish(reason === 'requires_system_pointer' ? 'skipped' : 'failed', reason);
}

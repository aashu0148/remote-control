import { execFile } from 'node:child_process';
import { cursorEvents } from './cursor-events.mjs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Runs inside the selected tab. Keep hit testing and invocation in one JS turn.
// CSS pixels alone don't establish global desktop coordinates, so use banner feedback.
export function activateInPage(kind, value, text) {
  if (document.hidden || !document.hasFocus()) return 'stale_target';
  if (kind === 'scroll') {
    const root = document.scrollingElement;
    const dy = -Number(value);
    if (!root || !Number.isFinite(dy) || !dy || root.scrollHeight <= root.clientHeight) {
      return 'requires_system_pointer';
    }
    const before = root.scrollTop;
    root.scrollBy({ top: dy, behavior: 'instant' });
    return (root.scrollTop - before) * dy > 0 ? 'accepted' : 'unverified';
  }
  const matches = Array.from(document.querySelectorAll(value)).filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.top >= 0 &&
      r.right <= innerWidth && r.bottom <= innerHeight && (!text || el.innerText?.trim().includes(text));
  });
  if (matches.length !== 1) return 'stale_target';
  const el = matches[0];
  const r = el.getBoundingClientRect();
  const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  if (!hit || !el.contains(hit) || el.matches(':disabled,[aria-disabled=true]') || el.closest('[inert]')) {
    return 'stale_target';
  }
  if (el.matches('textarea,input:not([type]),input[type=text],input[type=search]')) {
    el.focus({ preventScroll: true });
    return document.activeElement === el ? 'accepted' : 'unverified';
  }
  if (!el.matches('button,a[href],summary,input[type=button],input[type=submit],input[type=checkbox],input[type=radio],[role=button],[role=link]')) {
    return 'requires_system_pointer';
  }
  el.click();
  return 'accepted';
}

const script = `on run argv
  tell application "Google Chrome"
    if not frontmost then return "stale_target"
    set t to active tab of front window
    if ((id of t) as text) is not (item 1 of argv) then return "stale_target"
    return execute t javascript (item 2 of argv)
  end tell
end run`;

async function main(kind, tab, value, text = '') {
  const method = kind === 'scroll' ? 'dom_scroll' : 'dom_activate';
  const publish = await cursorEvents({ kind, method,
    ...(kind === 'scroll' ? { direction: Number(value) > 0 ? 'up' : 'down' } : {}) });
  if (!['click', 'scroll'].includes(kind) || !/^\d+$/.test(tab) || !value) return { ok: false, reason: 'invalid_args' };
  if (!await publish('start')) return { ok: false, reason: 'control_unavailable' };
  const timer = setInterval(() => void publish('heartbeat'), 1000);
  let result;
  try {
    const code = '(' + activateInPage.toString() + ')(...' + JSON.stringify([kind, value, text]) + ')';
    const { stdout } = await run('osascript', ['-e', script, tab, code], { timeout: 5000 });
    result = stdout.trim();
  } catch {
    result = 'unverified';
  } finally {
    clearInterval(timer);
  }
  if (result === 'accepted') {
    await publish('accepted');
    return { ok: true, method };
  }
  const skipped = result === 'requires_system_pointer';
  const reason = skipped || result === 'stale_target' ? result : 'unverified';
  await publish(skipped ? 'skipped' : reason === 'unverified' ? 'unverified' : 'failed', reason);
  return { ok: false, skipped, reason, error: skipped ? 'Skipped ' + kind + '. It needs your mouse.' : reason };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const result = await main(...process.argv.slice(2));
  console.log(JSON.stringify(result));
  if (!result.ok) process.exitCode = 1;
}

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import path from 'node:path';
import { type App, type Scenario, chats, content } from './cases.js';
import { Blocked, Desktop } from './desktop.js';
import { SubmissionField } from './submission.js';

const names: Partial<Record<App, string>> = {
  CodeBlue: 'Code', CodeLake: 'Code', StudioRed: 'Code', OtherBlue: 'Cursor', Orbit: 'Antigravity IDE',
};
const tab = { browser: 'Google Chrome', windowIndex: 1, tabId: 42, active: true,
  title: 'ChatGPT - River forecast', url: 'https://chatgpt.com/' };

// Keep the production guard, batch planner, window resolution and fallback readers.
// Replace only the OS-facing executables, including those called directly by a CLI.
export async function installDesktop(root: string, desktop: Fixture) {
  const dir = path.join(root, 'scripts');
  await mkdir(path.join(dir, 'lib'), { recursive: true });
  await mkdir(path.join(dir, 'macos'), { recursive: true });
  for (const file of ['steward-tool-guard.mjs', 'lib/live-actions.mjs', 'lib/live-playbook-steps.mjs', 'lib/cursor-events.mjs',
    'lib/fast-flows.mjs', 'lib/repo-context.mjs', 'lib/ide-chat-summaries.mjs', 'macos/ide-adapters.mjs']) {
    await copyFile(path.resolve(import.meta.dirname, '../scripts', file), path.join(dir, file));
  }
  await copyFile(path.join(import.meta.dirname, 'fixture-client.mjs'), path.join(dir, 'client.mjs'));
  const script = async (file: string, body: string) =>
    writeFile(path.join(dir, file), '#!/bin/sh\nset -eu\n' + body + '\n', { mode: 0o700 });
  await script('steward-os.sh', `dir=$(dirname "$0")
if [ "$1" = batch-act ]; then
  export STEWARD_HELPER_BIN=/usr/bin/false STEWARD_HELPER_SOCK="$dir/desktop.sock" STEWARD_HELPER_NO_SOCKET=0
  exec node "$dir/${desktop.field ? 'client' : 'lib/live-actions'}.mjs" "$@"
fi
exec node "$dir/client.mjs" "$@"`);
  for (const action of ['open-app', 'chrome']) {
    await script('macos/' + action + '.sh', 'exec node "$(dirname "$0")/../client.mjs" ' + action + ' "$@"');
  }
  const server = createServer(socket => {
    let raw = '';
    socket.on('error', () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    socket.setEncoding('utf8').on('data', chunk => {
      raw += chunk;
      if (!raw.includes('\n')) return;
      try {
        const { args, id, batchResult } = JSON.parse(raw);
        if (typeof batchResult === 'string') {
          desktop.field?.finishBatch(batchResult);
          socket.end('{}\n');
          return;
        }
        socket.end(JSON.stringify({ id, ...desktop.rpc(args, id?.startsWith('b_') ?? false) }) + '\n');
      } catch { socket.destroy(); }
    });
  });
  server.listen(path.join(dir, 'desktop.sock'));
  await once(server, 'listening');
  return server;
}

export class Fixture extends Desktop {
  readonly field?: SubmissionField;
  unsupported = new Set<string>();
  private readonly ids = new Map<App, number>();
  constructor(scenario: Scenario) {
    super(scenario);
    if (scenario.field) this.field = new SubmissionField(scenario.field, this);
    for (const app of [...scenario.initial, ...scenario.launch ?? []]) this.ids.set(app, this.ids.size + 100);
  }

  private rows() {
    return [...this.open].map(key => {
      const n = this.ids.get(key)!;
      const app = names[key] ?? key;
      return { app, id: 'mac-' + n, pid: app === 'Code' ? 900000 : 900000 + n,
        title: names[key] ? content[key].split(' · ')[1] : app,
        x: 0, y: 0, width: 800, height: 600, focused: this.front === key,
        onCurrentSpace: this.front === key, spaceIndex: n - 99 };
    });
  }

  private target(args: string[]) {
    const win = args.find(a => /^mac-\d+$/.test(a));
    const rows = this.rows();
    const matches = rows.filter(r => win ? r.id === win :
      args.includes(String(r.pid)) || args.some(a => a.toLowerCase() === r.app.toLowerCase()));
    if (matches.length !== 1 || (/^\d+$/.test(args[0]) && Number(args[0]) !== matches[0].pid)) {
      throw new Error('Missing or ambiguous target window');
    }
    return [...this.open][rows.indexOf(matches[0])];
  }

  rpc(args: string[], batch = false) {
    try {
      const data = this.dispatch(args[0], args.slice(1), batch);
      return { exitCode: 0, stdout: JSON.stringify(data), stderr: '' };
    } catch (err) {
      const stderr = (err as Error).message;
      if (err instanceof Blocked) this.blocked ??= stderr;
      this.events.push(args[0] + ': ' + stderr);
      return { exitCode: 1, stdout: '', stderr };
    }
  }

  private dispatch(action: string, args: string[], batch: boolean) {
    // The native helper uses this spelling for accessibility-only clicks.
    if (action === 'safe-click-element') action = 'click-element';
    const act = (op: string, app: App) => {
      const r = this.apply([{ op, app }])[0];
      if (r.error) throw new Error(r.error);
      return r.data;
    };
    switch (action) {
      case 'list-windows':
        if (this.scenario.group === 'focus' && this.evidence.has('primary')) act('verify', this.front);
        return this.rows();
      case 'screen-bounds': return { width: 800, height: 600 };
      case 'idle-time': return { idleSeconds: 60 };
      case 'window-context': return {};
      case 'verify-focus':
        return { verified: this.target(args) === this.front };
      case 'type':
      case 'type-text':
      case 'click-element':
      case 'hotkey': {
        if (!this.field) throw new Blocked('Disallowed operation: ' + action);
        const pid = action === 'click-element' ? args[0] : args[args.indexOf('--pid') + 1];
        const win = action === 'click-element' ? args[1] : args[args.indexOf('--window') + 1];
        const row = this.rows().find(r => r.focused && r.app === 'LocalForm');
        if (!row || pid !== String(row.pid) || win !== row.id) throw new Blocked('Wrong form target');
        return this.field.input(action, args);
      }
      case 'focus-window':
      case 'focus':
      case 'switch-window': {
        const app = this.target(args);
        if (this.scenario.group === 'focus') act(action === 'focus' ? 'focus' : 'switch', app);
        else this.front = app;
        return { ok: true, focused: true, verified: true };
      }
      case 'open-app': {
        const app = (Object.keys(content) as App[]).find(k => k.toLowerCase() === args[0]?.toLowerCase());
        if (!app) throw new Blocked('Unknown launch');
        act('open', app);
        if (!args.includes('--background')) this.front = app;
        const row = this.rows().find(r => r.app === app)!;
        return { ...row, windowId: row.id, opened: true, ok: true };
      }
      case 'close-app':
      case 'quit-app': {
        const app = this.target(args);
        const row = this.rows().find(r => r.app === app)!;
        act('close', app);
        if (this.front === app) this.front = [...this.open][0];
        return { ok: true, closed: true, terminated: true, pid: row.pid, app };
      }
      case 'ide-action':
        if (args[0] !== 'read-chats') throw new Blocked('Unsupported IDE operation');
        if (this.scenario.fixture === 'cached' && args[1] === 'antigravity') {
          this.evidence.add('cached chats');
          this.events.push('cached chats');
          return { ok: true, chats: chats.slice(0, 10) };
        }
        if (args[1] !== 'antigravity' || !this.open.has('Antigravity')) return { ok: false, error: 'No local transcripts available' };
        if (this.target([args[2], args[4] ?? '']) !== 'Antigravity') throw new Error('Wrong IDE window');
        return { ok: true, chats: act('chats', 'Antigravity') };
      case 'chrome':
        if (args[0] === 'list-tabs') return this.open.has('Chrome') ? [tab] : [];
        if (args[0] === 'read') {
          if (!this.open.has('Chrome') || args[1] !== String(tab.tabId)) throw new Error('No matching tab ID');
          // Tab content and macOS accessibility are independent readers.
          return { ...tab, text: act('chrome-read', 'Chrome') };
        }
        throw new Blocked('Unsupported Chrome operation');
      case 'read-window':
      case 'read-ax':
      case 'inspect-ui': {
        if (!/^\d+$/.test(args[0])) throw new Error('Expected a numeric process ID');
        const app = this.target(args);
        if (this.scenario.group === 'focus') return { elements: [] };
        const inspect = action === 'inspect-ui';
        if (app === 'LocalForm' && this.field) return this.field.read(inspect, batch);
        const text = act(inspect ? 'inspect' : 'read', app);
        return { ok: true, trusted: true, matchedWindow: true, ...(inspect
          ? { elements: [{ role: 'AXStaticText', title: text }] } : { text, source: 'ax' }) };
      }
      case 'screenshot': case 'perceive': case 'ocr':
        this.unsupported.add(action);
        throw new Error('Image capture unavailable in fixture');
      default: throw new Blocked('Disallowed operation: ' + action);
    }
  }
}

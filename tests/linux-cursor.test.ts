import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const exec = promisify(execFile);
const root = path.resolve(process.cwd());
const native = path.join(root, 'native/linux');
let home: string;
let env: NodeJS.ProcessEnv;
let events: Record<string, string>[];
let paused: boolean;
const server = createServer(async (req, res) => {
  if (req.headers['x-steward-internal-token'] !== 'fixture') {
    res.writeHead(403).end();
    return;
  }
  let body = '';
  for await (const chunk of req) body += chunk;
  events.push({ url: req.url, ...JSON.parse(body) });
  res.writeHead(paused ? 409 : 200).end();
});

// Stand-ins implement only the read-only X11 queries and a single accessible control.
const accessibility = `
import os
from types import SimpleNamespace
STATE_ACTIVE, STATE_SHOWING, STATE_VISIBLE, STATE_ENABLED, STATE_EDITABLE, STATE_FOCUSED = range(6)
DESKTOP_COORDS = 0
mode = os.getenv('MODE')
class Node:
    def __init__(self, children=()):
        self.children = children
        self.childCount = len(children)
        self.name = "Apply"
        self.focused = False
        self.nActions = 1
    def __iter__(self): return iter(self.children)
    def getChildAtIndex(self,i): return self.children[i]
    def get_process_id(self): return 77
    def getRoleName(self):
        if self.children: return 'frame'
        return 'entry' if mode == 'no-focus' else 'push button'
    def getState(self): return self
    def contains(self,i): return i != STATE_FOCUSED or self.focused
    def queryComponent(self): return self
    def getExtents(self,coord): return SimpleNamespace(x=120,y=90,width=140,height=30)
    def queryAction(self): return self
    def getName(self,index): return 'click'
    def doAction(self,index):
        with open(os.environ['LOG'], 'a') as log: print('invoke', file=log)
        return mode != 'failure'
    def grabFocus(self): return True
app = Node([Node([Node(), Node()] if mode == 'ambiguous' else [Node()])])
Registry = SimpleNamespace(getDesktop=lambda i: [app])
`;

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-cursor-x11-'));
  events = [];
  paused = false;
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  env = {
    ...process.env,
    PATH: home + path.delimiter + process.env.PATH,
    STEWARD_HOME: home,
    STEWARD_LOCAL_URL: 'http://127.0.0.1:' + (server.address() as AddressInfo).port,
    STEWARD_INTERNAL_TOKEN: 'fixture',
    LOG: path.join(home, 'events'),
    PYTHONPATH: [home, native].join(path.delimiter),
    PYTHONDONTWRITEBYTECODE: '1',
  };
  await fs.writeFile(env.LOG!, '');
  await fs.writeFile(path.join(home, 'pyatspi.py'), accessibility);
  await fs.writeFile(path.join(home, 'wmctrl'), `#!/bin/sh
echo "0x00000010 0 77 0 0 600 480 fixture App"
if [ "$MODE" = "overlap" ]; then echo "0x00000011 0 99 0 0 300 300 fixture Other"; fi
`, { mode: 0o755 });
  await fs.writeFile(path.join(home, 'xdotool'), `#!/bin/sh
case "$1" in
  getactivewindow) echo 16 ;;
  getwindowpid) echo 77 ;;
  windowactivate) exit 0 ;;
  key|type) echo "$1" >> "$LOG" ;;
  *) echo "unexpected $1" >> "$LOG"; exit 1 ;;
esac
`, { mode: 0o755 });
});

afterEach(async () => {
  server.close();
  await fs.rm(home, { recursive: true, force: true });
});

async function run(command: string, ...args: string[]) {
  try {
    const result = await exec(path.join(root, 'scripts/linux', command + '.sh'), args, { env });
    return { code: 0, stdout: result.stdout };
  } catch (e) {
    return e as { code: number; stdout: string };
  }
}

const target = ['--pid', '77', '--window', 'x11-0x00000010'];
const log = () => fs.readFile(env.LOG!, 'utf8');

describe('Linux X11 desktop cursor', () => {
  it('never injects mouse events for unsupported direct actions', async () => {
    for (const [command, ...args] of [
      ['mouse-drag', '10', '10', '30', '30'], ['mouse-move', '5', '6'],
      ['mouse-click', '150', '105', 'double', ...target], ['mouse-click', '12', '24', ...target],
      ['mouse-scroll', '10'], ['mouse-scroll', '-10', '12', '16'], ['right-click', '150', '105', ...target],
    ]) {
      const result = await run(command, ...args);
      expect(result.code).toBe(4);
      expect(JSON.parse(result.stdout)).toMatchObject({ ok: false, reason: 'requires_system_pointer' });
    }
    expect(await log()).toBe('');
    expect(events.map(e => e.phase)).toEqual(Array(7).fill('skipped'));
  });

  it('dispatches exactly once, rechecks the target, and reports false AT-SPI results', async () => {
    const result = await run('mouse-click', '150', '105', ...target);
    expect(result.code).toBe(0);
    expect(events.map(e => e.phase)).toEqual(['start', 'accepted']);
    expect(events[1]).toMatchObject({ actionId: events[0].actionId, x: 150, y: 105, method: 'atspi_action' });
    env.MODE = 'failure';
    const failed = await run('click-button', '77', 'Apply');
    expect(failed.code).toBe(4);
    expect(JSON.parse(failed.stdout).clicked).toBe(false);
    expect(events.at(-1)?.phase).toBe('unverified');
    expect(await log()).toBe('invoke\ninvoke\n');
  });

  it('refuses ambiguous, obscured, stale or paused targets', async () => {
    for (const mode of ['ambiguous', 'overlap']) {
      env.MODE = mode;
      expect((await run('mouse-click', '150', '105', ...target)).code).toBe(4);
    }
    delete env.MODE;
    expect((await run('click-button', '77', 'Apply', 'x11-0x11')).code).toBe(4);
    paused = true;
    expect((await run('click-button', '77', 'Apply')).code).toBe(4);
    expect(await log()).toBe('');
  });

  it('blocks relay after failed field readback and excludes typed content from cursor events', async () => {
    env.MODE = 'no-focus';
    const result = await run('relay-message', '77', 'Editor', 'private draft', target[3]);
    expect(result.code).toBe(4);
    expect(JSON.parse(result.stdout).focused).toBe(false);
    expect(await log()).toBe('');
    expect((await run('type-text', 'private draft', '--enter', ...target)).code).toBe(0);
    expect(await log()).toBe('type\nkey\n');
    expect(JSON.stringify(events)).not.toContain('private draft');
  });

  it('clears the renderer before capture', async () => {
    await fs.writeFile(path.join(home, 'scrot'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect((await run('screenshot', path.join(home, 'capture.png'))).code).toBe(0);
    expect(events).toEqual([{ url: '/internal/cursor/hide' }]);
  });

  it('keeps the marker click-through, flips at edges, and clears stale or expired feedback', async () => {
    const probe = path.join(home, 'view.py');
    await fs.writeFile(probe, `
from types import SimpleNamespace as NS
from unittest.mock import MagicMock
import sys, time
class Window:
    def __init__(self, **kw):
        self.ui = MagicMock()
    def __getattr__(self, key): return getattr(self.ui, key)
gi = MagicMock()
sys.modules['gi'] = gi
sys.modules['gi.repository'] = gi.repository
gi.repository.Gtk.Window = Window
sys.modules['cairo'] = MagicMock()
import steward_banner as b
tip = b.CursorWindow()
tip.get_window().set_pass_through.assert_called_once_with(True)
tip.set_accept_focus.assert_called_once_with(False)
tip.get_scale_factor.return_value = 2
geo = NS(x=-960, y=-300, width=960, height=510)
tip.get_display().get_monitor_at_point().get_geometry.return_value = geo
banner = b.StewardBanner.__new__(b.StewardBanner)
banner.marker, banner.label, banner.session = tip, MagicMock(), None
banner.current_state = 'active'
event = dict(seq=1, sessionId='a', phase='accepted', kind='click', x=-4, y=416,
             expiresAt=time.time()*1000+1400)
banner.receive(event)
assert (tip.tx, tip.ty, tip.sx, tip.sy) == (192, 82, -1, -1)
ctx = MagicMock()
tip.draw_tip(tip, ctx)
ctx.show_text.assert_called_once_with('Steward')
banner.receive(dict(event, seq=0, phase='clear'))
assert banner.until
banner.receive(dict(event, seq=2, phase='skipped', reason='requires_system_pointer'))
banner.label.set_text.assert_called_with('Steward · Skipped click (needs mouse)')
tip.show.assert_called_once()
banner.until = 1
banner.check_position()
assert not banner.until
banner.receive(dict(event, seq=3, expiresAt=1))
tip.show.assert_called_once()
`);
    await exec('python3', [probe], { env });
  });
});

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

const exec = promisify(execFile);

// Exercise the actual AppKit views without launching the host app, capturing the
// desktop, activating a window, or sending mouse input.
it.skipIf(process.platform !== 'darwin')('renders one nonactivating cursor and clears on expiry and disconnect', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'steward-cursor-ui-'));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    if (req.headers['x-steward-internal-token'] !== 'fixture') {
      res.writeHead(403).end();
      return;
    }
    requests.push(req.method + ' ' + req.url);
    if (req.url === '/internal/cursor/hide') {
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    const frame = { actionId: 'test', kind: 'drag', phase: 'skipped', reason: 'requires_system_pointer',
      sessionId: 'fixture', seq: 3, expiresAt: Date.now() + 1400 };
    res.write(': keepalive\n\ndata: ' + JSON.stringify(frame) + '\n\n');
    res.write('data: ' + JSON.stringify({ ...frame, seq: 2, phase: 'clear' }) + '\n\n');
    setTimeout(() => res.end(), 500);
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No fixture port');
    const baseUrl = 'http://127.0.0.1:' + address.port;
    const source = path.join(dir, 'CursorHarness.swift');
    const binary = path.join(dir, 'cursor-harness');
    const overlay = await fs.readFile('native/macos/StewardOverlayWindow.swift', 'utf8');
    await fs.writeFile(source, overlay + String.raw`
@main
struct Harness {
    @MainActor static func main() async throws {
        let app = NSApplication.shared
        app.setActivationPolicy(.prohibited)
        let frames = [CGRect(x: -1440, y: -180, width: 1440, height: 900),
                      CGRect(x: 0, y: 0, width: 1512, height: 982)]
        let accepted = StewardCursorEvent(sessionId: "fixture", seq: 4,
            expiresAt: Date().timeIntervalSince1970 * 1000 + 150, actionId: "click",
            kind: "click", phase: "accepted", reason: nil, windowId: "mac-0", direction: nil, x: 1, y: 1)
        let view = CursorView(frame: CGRect(x: 0, y: 0, width: 320, height: 110))
        for screen in frames {
            for x in [screen.minX, screen.maxX - 1] {
                for y in [982 - screen.maxY, 982 - screen.minY - 1] {
                    let point = CGPoint(x: x, y: y)
                    let layout = StewardCursorController.layout(point: point, screen: screen, primaryTop: 982)!
                    precondition(screen.contains(layout.frame))
                    precondition(layout.frame.minX + layout.tip.x == x)
                    precondition(982 - layout.frame.maxY + layout.tip.y == y)
                    view.show(accepted, at: layout.tip)
                    let image = view.bitmapImageRepForCachingDisplay(in: view.bounds)!
                    view.cacheDisplay(in: view.bounds, to: image)
                    let sx = CGFloat(image.pixelsWide) / view.bounds.width
                    let sy = CGFloat(image.pixelsHigh) / view.bounds.height
                    let sampleX = layout.tip.x + (layout.tip.x > 160 ? -8 : 8)
                    let sampleY = layout.tip.y + (layout.tip.y > 55 ? -8 : 8)
                    let color = image.colorAt(x: Int(sampleX * sx), y: Int(sampleY * sy))!.usingColorSpace(.sRGB)!
                    precondition(color.greenComponent > 0.7 && color.blueComponent > 0.9 && color.redComponent < 0.3,
                                 "Kite fill missing at the display edge")
                }
            }
        }
        view.reset()
        let cursor = StewardCursorController()
        let stream = Task { await cursor.listen(baseUrl: { CommandLine.arguments[1] }, token: { "fixture" }) }
        for _ in 0..<150 where cursor.status == nil { try await Task.sleep(nanoseconds: 20_000_000) }
        precondition(cursor.status == "Steward · Skipped · needs your mouse")
        let panels = app.windows.filter { $0.title == "Steward Cursor" && $0.isVisible }
        precondition(panels.count == 1)
        let panel = panels[0]
        precondition(panel.ignoresMouseEvents && !panel.canBecomeKey && !panel.canBecomeMain && !panel.isKeyWindow)
        precondition(panel.sharingType == .none)
        try await Task.sleep(nanoseconds: 650_000_000)
        precondition(cursor.status == nil && !panel.isVisible, "Disconnect failed to clear the marker")
        stream.cancel()
        let expiry = Date().timeIntervalSince1970 * 1000 + 130
        cursor.receive(StewardCursorEvent(sessionId: "fixture", seq: 5, expiresAt: expiry, actionId: "field",
              kind: "focus", phase: "unverified", reason: nil, windowId: nil, direction: nil, x: nil, y: nil))
        precondition(cursor.status == "Steward · Unverified" && panel.isVisible)
        try await Task.sleep(nanoseconds: 250_000_000)
        precondition(cursor.status == nil && !panel.isVisible)
        cursor.receive(accepted)
        precondition(cursor.status == nil, "Stale events must not reopen the panel")
        let deadline = Date().timeIntervalSince1970 * 1000 + 1800
        cursor.receive(StewardCursorEvent(sessionId: "fixture", seq: 6, expiresAt: deadline, actionId: "next",
              kind: "scroll", phase: "start", reason: nil, windowId: "mac-0", direction: "up", x: -1, y: -1))
        precondition(cursor.status == "Steward · Scroll" && panel.frame.height == 31)
        NotificationCenter.default.post(name: NSApplication.didChangeScreenParametersNotification, object: app)
        precondition(cursor.status == nil && !panel.isVisible)
        cursor.receive(StewardCursorEvent(sessionId: "fixture", seq: 7, expiresAt: deadline, actionId: "next",
              kind: "scroll", phase: "accepted", reason: nil, windowId: "mac-0", direction: "up", x: -1, y: -1))
        precondition(cursor.status == nil, "Invalidated geometry must not reappear on receipt")
        print("cursor verified")
    }
}
`);
    await exec('swiftc', ['-parse-as-library', source, '-o', binary]);
    const result = await exec(binary, [baseUrl], { timeout: 10_000 });
    expect(result.stdout).toContain('cursor verified');

    const fakeCapture = path.join(dir, 'screencapture');
    await fs.writeFile(fakeCapture, '#!/bin/bash\nprintf "%0256d" 0 > "${!#}"\n', { mode: 0o755 });
    await exec('bash', ['scripts/macos/screenshot.sh', path.join(dir, 'fixture.png'), 'fullscreen'], {
      env: { ...process.env, PATH: dir + ':' + process.env.PATH, STEWARD_LOCAL_URL: baseUrl, STEWARD_INTERNAL_TOKEN: 'fixture' },
    });
    expect(requests).toEqual(['GET /internal/cursor', 'POST /internal/cursor/hide']);
  } finally {
    server.closeAllConnections();
    server.close();
    await fs.rm(dir, { force: true, recursive: true });
  }
}, 60_000);

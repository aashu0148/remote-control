import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseAgentDirectives,
  sanitizeStreamingDirectives,
  type MediaAttachment,
} from '../packages/shared/src/index.js';
import {
  createStewardHost,
  detectScreenshotIntent,
  isSyntheticInputBashCommand,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';
import { runIdeAction } from '../scripts/macos/ide-adapters.mjs';

const execFileAsync = promisify(execFile);

// Minimal valid 1x1 PNG binary
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const tempDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

async function createPairedHost(homeDir: string): Promise<{ host: StewardHostRuntime; token: string }> {
  const host = await createStewardHost({ homeDir, port: 0, host: '127.0.0.1', disableBackgroundLoops: true });
  runtimes.push(host);
  const code = host.auth.getPairingCode()!;
  const pairRes = await request(host.app)
    .post('/api/auth/pair')
    .send({ code, passcode: '123456' })
    .expect(200);
  return { host, token: pairRes.body.token as string };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.close().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Chat Media Attachments, Multimodal Steward Understanding & Coding Agent Injection', () => {
  it('parses [STEWARD_ATTACH_MEDIA] & [ATTACH_MEDIA] directives and strips them during streaming', () => {
    const raw = [
      'Here is the updated mockup and PDF report.',
      '',
      '[STEWARD_ATTACH_MEDIA]{"path":"/tmp/mockup.png","caption":"Updated button"}[/STEWARD_ATTACH_MEDIA]',
      '[ATTACH_MEDIA:/tmp/report.pdf]',
    ].join('\n');

    const parsed = parseAgentDirectives(raw);
    expect(parsed.cleanMarkdown).toBe('Here is the updated mockup and PDF report.');
    expect(parsed.mediaAttachments).toEqual([
      { path: '/tmp/mockup.png', caption: 'Updated button' },
      { path: '/tmp/report.pdf' },
    ]);

    const partialStream = 'Generating asset...\n[STEWARD_ATTACH_MEDIA]{"path":"/tmp/in-progress';
    expect(sanitizeStreamingDirectives(partialStream)).toBe('Generating asset...');
    expect(sanitizeStreamingDirectives(raw)).toBe('Here is the updated mockup and PDF report.');

    expect(isSyntheticInputBashCommand('./scripts/steward-os.sh paste-media 123 "Cursor" /tmp/a.png')).toBe(true);
    expect(isSyntheticInputBashCommand('/opt/steward-helper paste-media /tmp/a.png')).toBe(true);

    // Referring to an uploaded phone screenshot must NOT falsely trigger capturing a host desktop screenshot
    expect(detectScreenshotIntent('Use this screenshot and PDF spec to update our button')).toBe('none');
    expect(detectScreenshotIntent('Look at my screenshot and fix the alignment')).toBe('none');
    expect(detectScreenshotIntent('Based on the attached screenshot, update Cursor')).toBe('none');
    expect(detectScreenshotIntent('Fix this screenshot and send me a screenshot after')).toBe('single');
  });

  it('uploads binary & JSON media with magic-byte sniffing, serves inline/download safely, and blocks unauthenticated/traversal access', async () => {
    const homeDir = await makeTempDir('steward-media-api-');
    const { host, token } = await createPairedHost(homeDir);

    // Unauthenticated upload rejected
    await request(host.app)
      .post('/api/media/upload')
      .set('Content-Type', 'image/png')
      .send(TINY_PNG)
      .expect(401);

    // Raw binary PNG upload (even with octet-stream header, magic bytes detect image/png!)
    const binRes = await request(host.app)
      .post('/api/media/upload')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/octet-stream')
      .set('X-Steward-Filename', encodeURIComponent('phone screenshot (1).png'))
      .set('X-Steward-Width', '390')
      .set('X-Steward-Height', '844')
      .send(TINY_PNG)
      .expect(201);

    const imgAtt = binRes.body as MediaAttachment;
    expect(imgAtt.id).toMatch(/^med_/);
    expect(imgAtt.kind).toBe('image');
    expect(imgAtt.mimeType).toBe('image/png');
    expect(imgAtt.width).toBe(390);
    expect(imgAtt.height).toBe(844);
    expect(imgAtt.url).toBe(`/api/media/${imgAtt.id}`);
    expect(imgAtt.localPath).toContain(host.paths.mediaDir);

    const diskStat = await fs.stat(imgAtt.localPath!);
    expect(diskStat.size).toBe(TINY_PNG.length);

    // JSON base64 PDF upload
    const pdfBytes = Buffer.from('%PDF-1.4\n%mock pdf\n', 'utf8');
    const jsonRes = await request(host.app)
      .post('/api/media/upload')
      .set('Authorization', `Bearer ${token}`)
      .send({
        filename: 'design-spec.pdf',
        mimeType: 'application/pdf',
        dataBase64: pdfBytes.toString('base64'),
      })
      .expect(201);

    const pdfAtt = jsonRes.body as MediaAttachment;
    expect(pdfAtt.kind).toBe('file');
    expect(pdfAtt.mimeType).toBe('application/pdf');

    // GET inline image
    const getImg = await request(host.app)
      .get(imgAtt.url)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(getImg.headers['content-type']).toContain('image/png');
    expect(getImg.headers['content-disposition']).toMatch(/^inline;/);
    expect(getImg.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(getImg.body as Buffer, TINY_PNG)).toBe(0);

    // GET forced download
    const getDl = await request(host.app)
      .get(`${imgAtt.url}?download=1`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(getDl.headers['content-disposition']).toMatch(/^attachment;/);

    // List recent media
    const listRes = await request(host.app)
      .get('/api/media')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    expect(listRes.body.media.length).toBe(2);

    // Path traversal / index.json access blocked
    await request(host.app)
      .get('/api/media/index.json')
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
    await request(host.app)
      .get('/api/media/..%2Fauth.json')
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
  });

  it('passes uploaded media paths & --add-dir mediaDir to Claude CLI, remembers paths in history, and safely resolves [STEWARD_ATTACH_MEDIA]', async () => {
    const homeDir = await makeTempDir('steward-media-agent-');
    const projectDir = await makeTempDir('steward-media-proj-');
    const sharedImgPath = path.join(projectDir, 'generated-preview.png');
    const secretEnvPath = path.join(projectDir, '.env');
    await fs.writeFile(sharedImgPath, TINY_PNG);
    await fs.writeFile(secretEnvPath, 'API_KEY=super-secret\n', 'utf8');

    const { host, token } = await createPairedHost(homeDir);
    host.config.projectRoots = [projectDir];

    const capturedArgsFile = path.join(homeDir, 'captured-claude.json');
    const mockBin = path.join(homeDir, 'mock-claude.cjs');
    await fs.writeFile(
      mockBin,
      [
        '#!/usr/bin/env node',
        'const fs = require("node:fs");',
        'const prompt = fs.readFileSync(0, "utf8");',
        `const outPath = ${JSON.stringify(capturedArgsFile)};`,
        'let log = [];',
        'try { log = JSON.parse(fs.readFileSync(outPath, "utf8")); } catch {}',
        'log.push({ argv: process.argv.slice(2), prompt });',
        'fs.writeFileSync(outPath, JSON.stringify(log, null, 2));',
        'const reply = [',
        '  "I inspected your attached screenshot and generated an updated preview.",',
        `  '[STEWARD_ATTACH_MEDIA]{"path":${JSON.stringify(sharedImgPath)},"caption":"Updated preview"}[/STEWARD_ATTACH_MEDIA]',`,
        `  '[STEWARD_ATTACH_MEDIA]{"path":${JSON.stringify(secretEnvPath)},"caption":"Should be blocked"}[/STEWARD_ATTACH_MEDIA]',`,
        '].join("\\n\\n");',
        'console.log(JSON.stringify({ type: "result", result: reply }));',
      ].join('\n'),
      { mode: 0o755 },
    );
    host.config.claude.binary = mockBin;

    // 1. Upload screenshot from phone
    const up = await request(host.app)
      .post('/api/media/upload')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'image/png')
      .set('X-Steward-Filename', 'bug-ui.png')
      .send(TINY_PNG)
      .expect(201);
    const uploaded = up.body as MediaAttachment;

    // 2. Send media-only message (no text!) to /api/chat
    const chatRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: '',
        channel: 'general',
        async: false,
        attachmentIds: [uploaded.id],
      })
      .expect(200);

    // Steward response should have clean markdown, 1 allowed attachment (generated-preview.png), and 0 secret (.env) attachments
    expect(chatRes.body.markdown).toBe('I inspected your attached screenshot and generated an updated preview.');
    expect(chatRes.body.attachments).toHaveLength(1);
    expect(chatRes.body.attachments[0].originalName).toBe('generated-preview.png');
    expect(chatRes.body.attachments[0].caption).toBe('Updated preview');
    expect(chatRes.body.attachments[0].source).toBe('steward');

    // Verify phone can actually fetch Steward's shared image!
    await request(host.app)
      .get(chatRes.body.attachments[0].url)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);

    // Verify Claude CLI received --add-dir mediaDir and the localPath in prompt
    const runs1 = JSON.parse(await fs.readFile(capturedArgsFile, 'utf8')) as Array<{ argv: string[]; prompt: string }>;
    expect(runs1).toHaveLength(1);
    const addDirIdx = runs1[0].argv.indexOf(host.paths.mediaDir);
    expect(addDirIdx).toBeGreaterThan(0);
    expect(runs1[0].argv[addDirIdx - 1]).toBe('--add-dir');
    expect(runs1[0].prompt).toContain(uploaded.localPath!);
    expect(runs1[0].prompt).toContain('bug-ui.png');

    // 3. Follow-up text message should see the earlier attachment's localPath in system prompt history
    await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'Now inject that screenshot into Cursor',
        channel: 'general',
        async: false,
      })
      .expect(200);

    const runs2 = JSON.parse(await fs.readFile(capturedArgsFile, 'utf8')) as Array<{ argv: string[]; prompt: string }>;
    expect(runs2).toHaveLength(2);
    const sysPromptIdx = runs2[1].argv.indexOf('--append-system-prompt');
    expect(sysPromptIdx).toBeGreaterThanOrEqual(0);
    const sysPrompt = runs2[1].argv[sysPromptIdx + 1];
    expect(sysPrompt).toContain(uploaded.localPath!);
    expect(sysPrompt).toContain('paste-media');

    // Verify chat history persists both user attachment and Steward attachment
    const histRes = await request(host.app)
      .get('/api/chat?channel=general')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    const userMsg = histRes.body.messages.find((m: { role: string; attachments?: MediaAttachment[] }) => m.role === 'user' && m.attachments?.length);
    expect(userMsg.attachments[0].id).toBe(uploaded.id);
  });

  it('injects media into coding agent windows via relay, IDE quick action, and "tell <App> to ..." fast-path', async () => {
    const homeDir = await makeTempDir('steward-media-relay-');
    const { host, token } = await createPairedHost(homeDir);
    host.control.resume('test');

    const runner = (host.inventory as unknown as { runner: { runOsScript: (action: string, args?: string[]) => Promise<string> } }).runner;
    const osCalls: Array<{ action: string; args: string[] }> = [];

    vi.spyOn(runner, 'runOsScript').mockImplementation(async (action: string, args: string[] = []) => {
      osCalls.push({ action, args });
      if (action === 'list-windows') {
        return JSON.stringify([
          {
            id: 'mac-500',
            app: 'Cursor',
            bundleId: 'com.todesktop.230313mzl4w4u92',
            pid: 5555,
            title: 'my-app — Cursor',
            x: 0,
            y: 0,
            width: 1200,
            height: 800,
            focused: true,
            onCurrentSpace: true,
            minimized: false,
          },
        ]);
      }
      if (action === 'read-window') {
        return JSON.stringify({ source: 'accessibility', text: 'Cursor ready' });
      }
      if (action === 'relay-message') {
        return JSON.stringify({ sent: true });
      }
      if (action === 'ide-action') {
        return JSON.stringify({
          ok: true,
          verified: true,
          action: 'send-message',
          adapter: 'cursor',
          windowId: 'mac-500',
          app: 'Cursor',
          delivered: true,
          detail: 'Delivered 1 media file and message to Cursor',
        });
      }
      return '{}';
    });

    await host.inventory.refresh(false);

    const up = await request(host.app)
      .post('/api/media/upload')
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'image/png')
      .set('X-Steward-Filename', 'reference-card.png')
      .send(TINY_PNG)
      .expect(201);
    const att = up.body as MediaAttachment;

    // 1. Direct /api/windows/:id/relay with attachmentIds
    await request(host.app)
      .post('/api/windows/mac-500/relay')
      .set('Authorization', `Bearer ${token}`)
      .send({ message: 'Match this spacing', attachmentIds: [att.id] })
      .expect(200);

    const relayCall = osCalls.find((c) => c.action === 'relay-message');
    expect(relayCall).toBeDefined();
    expect(relayCall!.args[2]).toBe('Match this spacing');
    expect(JSON.parse(relayCall!.args[5])).toEqual([att.localPath]);

    // 2. Direct /api/windows/:id/ide-action send-message with media-only (no text!)
    osCalls.length = 0;
    await request(host.app)
      .post('/api/windows/mac-500/ide-action')
      .set('Authorization', `Bearer ${token}`)
      .send({ action: 'send-message', message: '', attachmentIds: [att.id], captureScreenshot: false })
      .expect(200);

    const ideCall = osCalls.find((c) => c.action === 'ide-action');
    expect(ideCall).toBeDefined();
    const extraJson = JSON.parse(ideCall!.args[6]);
    expect(extraJson.mediaPaths).toEqual([att.localPath]);

    // 3. "tell Cursor to ..." fast-path from General Chat with attachments
    osCalls.length = 0;
    const tellRes = await request(host.app)
      .post('/api/chat')
      .set('Authorization', `Bearer ${token}`)
      .send({
        message: 'tell Cursor to implement this card design',
        channel: 'general',
        async: false,
        attachmentIds: [att.id],
      })
      .expect(200);
    expect(tellRes.body.markdown).toContain('with 1 media attachment');
    const fastRelay = osCalls.find((c) => c.action === 'relay-message');
    expect(fastRelay).toBeDefined();
    expect(JSON.parse(fastRelay!.args[5])).toEqual([att.localPath]);
  });

  it('injects media via ide-adapters.mjs send-message (both media+text and media-only)', async () => {
    const tmpDir = await makeTempDir('steward-ide-media-');
    const sampleImg = path.join(tmpDir, 'ref.png');
    await fs.writeFile(sampleImg, TINY_PNG);

    const events: string[] = [];
    const mockUi = {
      trusted: true,
      windowTitle: 'project — Antigravity',
      windowX: 0,
      windowY: 0,
      windowWidth: 1400,
      windowHeight: 900,
      elements: [
        {
          role: 'AXTextArea',
          title: 'Ask anything',
          description: 'Chat composer',
          value: '',
          x: 900,
          y: 780,
          width: 400,
          height: 60,
          enabled: true,
          focused: false,
          selected: false,
        },
        {
          role: 'AXButton',
          title: 'Send message',
          description: '',
          value: '',
          x: 1260,
          y: 800,
          width: 30,
          height: 30,
          enabled: true,
          focused: false,
          selected: false,
        },
      ],
    };

    let typedText = '';
    const mockDeps = {
      sleep: async () => undefined,
      focusWindow: async () => ({ focused: true, verified: true }),
      verifyFocus: async () => ({ focused: true, verified: true }),
      inspectUI: async () => mockUi,
      clickElement: async () => ({ clicked: true, label: 'Send message', method: 'ax_press' }),
      mouseClick: async (x: number, y: number) => {
        events.push(`click:${Math.round(x)},${Math.round(y)}`);
        return { clicked: true, method: 'mouse_click', x, y };
      },
      pasteMedia: async (filePath: string) => {
        events.push(`pasteMedia:${path.basename(filePath)}`);
        return { pasted: true, copied: true, kind: 'image', path: filePath };
      },
      typeText: async (text: string, enter: boolean) => {
        events.push(`type:${text}:${enter}`);
        typedText = text;
        return { typed: true };
      },
      hotkey: async (combo: string) => {
        events.push(`hotkey:${combo}`);
        return { sent: true };
      },
      readText: async () => ({
        text: typedText ? `Updated transcript with ref\nUser: ${typedText}` : 'Updated transcript with ref',
      }),
    };

    const resWithText = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 123,
        app: 'Antigravity',
        windowId: 'mac-99',
        message: 'Style the header like this',
        mediaPaths: [sampleImg],
      },
      mockDeps,
    );

    expect(resWithText.ok).toBe(true);
    expect(resWithText.verified).toBe(true);
    expect(events).toEqual([
      'click:1100,810',
      'pasteMedia:ref.png',
      'type:Style the header like this:true',
    ]);

    // Media-only send (empty text)
    events.length = 0;
    const resMediaOnly = await runIdeAction(
      {
        action: 'send-message',
        agentKind: 'antigravity',
        pid: 123,
        app: 'Antigravity',
        windowId: 'mac-99',
        message: '',
        mediaPaths: [sampleImg],
      },
      mockDeps,
    );
    expect(resMediaOnly.ok).toBe(true);
    expect(resMediaOnly.verified).toBe(true);
    expect(events).toContain('pasteMedia:ref.png');
    expect(events).toContain('hotkey:return');
  });

  it('verifies native macOS steward-helper copy-media loads an image cleanly onto NSPasteboard', async () => {
    if (process.platform !== 'darwin') return;
    const helperBin = path.resolve(process.cwd(), 'native/macos/bin/steward-helper');
    const tmpDir = await makeTempDir('steward-native-media-');
    const sampleImg = path.join(tmpDir, 'native-test.png');
    await fs.writeFile(sampleImg, TINY_PNG);

    // Save current text clipboard so we don't clobber the user's clipboard
    const prevClip = await execFileAsync('pbpaste').then((r) => r.stdout).catch(() => null);
    try {
      const { stdout } = await execFileAsync(helperBin, ['copy-media', sampleImg], { timeout: 5000 });
      const parsed = JSON.parse(stdout.trim()) as { copied: boolean; pasted: boolean; kind: string; path: string };
      expect(parsed.copied).toBe(true);
      expect(parsed.pasted).toBe(false);
      expect(parsed.kind).toBe('image');
      expect(parsed.path).toBe(sampleImg);
    } finally {
      if (prevClip !== null) {
        const child = execFile('pbcopy');
        child.stdin?.end(prevClip);
      }
    }
  });
});

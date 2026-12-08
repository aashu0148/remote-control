import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { cleanTranscriptText } from '../packages/shared/src/index.js';
import {
  createStewardHost,
  resolveStewardPaths,
  SttManager,
  type StewardHostRuntime,
} from '../packages/host/src/index.js';

const tmpDirs: string[] = [];
const runtimes: StewardHostRuntime[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

async function createFakeParakeetDir(dir: string, version: 'v2' | 'v3'): Promise<void> {
  await fs.mkdir(path.join(dir, 'Preprocessor.mlmodelc'), { recursive: true });
  await fs.mkdir(path.join(dir, 'Encoder.mlmodelc'), { recursive: true });
  await fs.mkdir(path.join(dir, 'Decoder.mlmodelc'), { recursive: true });
  await fs.mkdir(
    path.join(dir, version === 'v3' ? 'JointDecisionv3.mlmodelc' : 'JointDecision.mlmodelc'),
    { recursive: true },
  );
  await fs.writeFile(
    path.join(dir, version === 'v3' ? 'parakeet_v3_vocab.json' : 'parakeet_vocab.json'),
    JSON.stringify({ '0': 'hello' }),
  );
}

async function createFakeWhisperKitDir(dir: string): Promise<void> {
  await fs.mkdir(path.join(dir, 'AudioEncoder.mlmodelc'), { recursive: true });
  await fs.mkdir(path.join(dir, 'MelSpectrogram.mlmodelc'), { recursive: true });
  await fs.mkdir(path.join(dir, 'TextDecoder.mlmodelc'), { recursive: true });
  await fs.writeFile(path.join(dir, 'config.json'), '{}');
}

async function createMockSttBinary(dir: string): Promise<string> {
  const binPath = path.join(dir, 'mock-steward-stt');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');

const args = process.argv.slice(2);
const cmd = args[0];
const argVal = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};

if (cmd === 'download') {
  const engine = argVal('--engine');
  const model = argVal('--model');
  const dest = argVal('--dest');
  fs.mkdirSync(dest, { recursive: true });
  process.stdout.write(JSON.stringify({ type: 'progress', progress: 0.5, message: 'Downloading… 50%' }) + '\\n');
  if (engine === 'parakeet') {
    fs.mkdirSync(path.join(dest, 'Preprocessor.mlmodelc'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'Encoder.mlmodelc'), { recursive: true });
    fs.mkdirSync(path.join(dest, 'Decoder.mlmodelc'), { recursive: true });
    fs.mkdirSync(path.join(dest, model === 'v2' ? 'JointDecision.mlmodelc' : 'JointDecisionv3.mlmodelc'), { recursive: true });
    fs.writeFileSync(path.join(dest, model === 'v2' ? 'parakeet_vocab.json' : 'parakeet_v3_vocab.json'), '{"0":"ok"}');
  } else {
    const sub = path.join(dest, model);
    fs.mkdirSync(path.join(sub, 'AudioEncoder.mlmodelc'), { recursive: true });
    fs.mkdirSync(path.join(sub, 'MelSpectrogram.mlmodelc'), { recursive: true });
    fs.mkdirSync(path.join(sub, 'TextDecoder.mlmodelc'), { recursive: true });
    fs.writeFileSync(path.join(sub, 'config.json'), '{}');
  }
  process.stdout.write(JSON.stringify({ type: 'done', modelDir: dest }) + '\\n');
  process.exit(0);
}

if (cmd === 'serve') {
  const rl = readline.createInterface({ input: process.stdin });
  const sessions = new Map();
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const req = JSON.parse(trimmed);
    const op = req.op || 'transcribe_file';
    if (op === 'warmup') {
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, durationMs: 12 }) + '\\n');
      return;
    }
    if (op === 'stream_start') {
      sessions.set(req.sessionId, 0);
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, durationMs: 5 }) + '\\n');
      return;
    }
    if (op === 'stream_chunk') {
      const prev = sessions.get(req.sessionId) || 0;
      const added = req.pcmBase64 ? Buffer.from(req.pcmBase64, 'base64').length : 0;
      const total = prev + added;
      sessions.set(req.sessionId, total);
      const out = { id: req.id, ok: true, durationMs: 8 };
      if (req.transcribe) {
        out.text = 'Um, check the, uh, streaming tests';
      }
      process.stdout.write(JSON.stringify(out) + '\\n');
      return;
    }
    if (op === 'stream_finish') {
      const prev = sessions.get(req.sessionId) || 0;
      const added = req.pcmBase64 ? Buffer.from(req.pcmBase64, 'base64').length : 0;
      sessions.delete(req.sessionId);
      process.stdout.write(JSON.stringify({
        id: req.id,
        text: 'Um, check the, uh, streaming tests in App.tsx, ah, please.',
        durationMs: 25,
      }) + '\\n');
      return;
    }
    if (op === 'stream_cancel') {
      sessions.delete(req.sessionId);
      process.stdout.write(JSON.stringify({ id: req.id, ok: true }) + '\\n');
      return;
    }
    const bytes = fs.readFileSync(req.audioPath).length;
    process.stdout.write(JSON.stringify({
      id: req.id,
      text: 'Um, transcribed from ' + req.engine + ' (' + bytes + ' bytes)',
      durationMs: 42,
    }) + '\\n');
  });
}
`;
  await fs.writeFile(binPath, script, { mode: 0o755 });
  return binPath;
}

afterEach(async () => {
  while (runtimes.length > 0) {
    const rt = runtimes.pop()!;
    await rt.close().catch(() => undefined);
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('SttManager — model discovery, Hex reuse, downloads & transcription', () => {
  it('stays inactive when no speech models exist (keeps mobile mic hidden)', async () => {
    const fakeHome = await makeTempDir('steward-stt-empty-home-');
    const stewardHome = path.join(fakeHome, '.steward');
    const mockBin = await createMockSttBinary(fakeHome);
    const paths = resolveStewardPaths(stewardHome);

    const mgr = new SttManager(
      paths,
      { enabled: true, activeModelId: null, autoDetectExternal: true, removeFillerWords: true },
      { homeDir: fakeHome, sttBinPath: mockBin, platform: 'darwin' },
    );

    const status = await mgr.initialize();
    expect(status.supported).toBe(true);
    expect(status.active).toBe(false);
    expect(status.activeModelId).toBeNull();
    expect(status.models.every((m) => !m.installed && !m.active)).toBe(true);
    mgr.dispose();
  });

  it('automatically detects and reuses Hex Parakeet model without re-downloading', async () => {
    const fakeHome = await makeTempDir('steward-stt-hex-home-');
    const stewardHome = path.join(fakeHome, '.steward');
    const mockBin = await createMockSttBinary(fakeHome);
    const paths = resolveStewardPaths(stewardHome);

    const hexParakeetDir = path.join(
      fakeHome,
      'Library',
      'Containers',
      'com.kitlangton.Hex',
      'Data',
      'Library',
      'Application Support',
      'FluidAudio',
      'Models',
      'parakeet-tdt-0.6b-v2',
    );
    await createFakeParakeetDir(hexParakeetDir, 'v2');

    const configPatches: Array<Record<string, unknown>> = [];
    const mgr = new SttManager(
      paths,
      { enabled: true, activeModelId: null, autoDetectExternal: true, removeFillerWords: true },
      {
        homeDir: fakeHome,
        sttBinPath: mockBin,
        platform: 'darwin',
        onConfigUpdate: (patch) => {
          configPatches.push(patch);
        },
      },
    );

    const status = await mgr.initialize();
    expect(status.active).toBe(true);
    expect(status.activeModelId).toBe('parakeet-tdt-0.6b-v2');
    expect(status.activeModelSource).toBe('hex');
    expect(status.activeModelSourceLabel).toBe('Reused from Hex');

    const v2 = status.models.find((m) => m.id === 'parakeet-tdt-0.6b-v2')!;
    expect(v2.installed).toBe(true);
    expect(v2.active).toBe(true);
    expect(v2.canDelete).toBe(false);
    expect(v2.localPath).toBe(hexParakeetDir);
    expect(configPatches).toContainEqual({ activeModelId: 'parakeet-tdt-0.6b-v2' });

    // Refuses to delete Hex's model
    await expect(mgr.deleteModel('parakeet-tdt-0.6b-v2')).rejects.toThrow(/reused from another app/i);

    // Transcribes cleanly via warm worker using Hex's model directory
    const result = await mgr.transcribeAudio(Buffer.alloc(256, 1), '.wav');
    expect(result.text).toContain('Transcribed from parakeet');
    expect(result.modelId).toBe('parakeet-tdt-0.6b-v2');

    // Disabling hides mobile voice-to-text even when model exists
    const disabled = await mgr.updateConfig({ enabled: false });
    expect(disabled.active).toBe(false);
    mgr.dispose();
  });

  it('auto-detects WhisperKit models from MacParakeet and TypeWhisper', async () => {
    const fakeHome = await makeTempDir('steward-stt-whisper-home-');
    const stewardHome = path.join(fakeHome, '.steward');
    const mockBin = await createMockSttBinary(fakeHome);
    const paths = resolveStewardPaths(stewardHome);

    const mpDir = path.join(
      fakeHome,
      'Library',
      'Application Support',
      'MacParakeet',
      'models',
      'stt',
      'whisper',
      'models',
      'argmaxinc',
      'whisperkit-coreml',
      'openai_whisper-large-v3-v20240930_turbo_632MB',
    );
    await createFakeWhisperKitDir(mpDir);

    const mgr = new SttManager(
      paths,
      { enabled: true, activeModelId: null, autoDetectExternal: true, removeFillerWords: true },
      { homeDir: fakeHome, sttBinPath: mockBin, platform: 'darwin' },
    );

    const status = await mgr.initialize();
    expect(status.active).toBe(true);
    expect(status.activeModelId).toBe('whisper-large-v3-turbo');
    expect(status.activeModelSource).toBe('macparakeet');
    expect(status.activeModelSourceLabel).toBe('Reused from MacParakeet');
    mgr.dispose();
  });

  it('downloads a model into Steward storage, activates it automatically, and allows safe deletion', async () => {
    const fakeHome = await makeTempDir('steward-stt-download-home-');
    const stewardHome = path.join(fakeHome, '.steward');
    const mockBin = await createMockSttBinary(fakeHome);
    const paths = resolveStewardPaths(stewardHome);

    const mgr = new SttManager(
      paths,
      { enabled: true, activeModelId: null, autoDetectExternal: false, removeFillerWords: true },
      { homeDir: fakeHome, sttBinPath: mockBin, platform: 'darwin' },
    );

    const initial = await mgr.initialize();
    expect(initial.active).toBe(false);

    await mgr.downloadModel('parakeet-tdt-0.6b-v3');
    // Wait for mock download process to complete and activate
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('Timed out waiting for download')), 5000);
      const check = () => {
        const st = mgr.getStatus();
        if (st.active && st.activeModelId === 'parakeet-tdt-0.6b-v3') {
          clearTimeout(timeout);
          mgr.off('change', check);
          resolve();
        }
      };
      mgr.on('change', check);
      check();
    });

    const afterDl = mgr.getStatus();
    expect(afterDl.active).toBe(true);
    expect(afterDl.activeModelSource).toBe('steward');
    const v3 = afterDl.models.find((m) => m.id === 'parakeet-tdt-0.6b-v3')!;
    expect(v3.canDelete).toBe(true);

    // Delete Steward-owned model cleanly and become inactive again
    const afterDelete = await mgr.deleteModel('parakeet-tdt-0.6b-v3');
    expect(afterDelete.active).toBe(false);
    expect(afterDelete.activeModelId).toBeNull();
    mgr.dispose();
  });

  it('exposes /api/stt and /api/stt/transcribe over HTTP when paired', async () => {
    const fakeHome = await makeTempDir('steward-stt-http-');
    const stewardHome = path.join(fakeHome, '.steward');
    const mockBin = await createMockSttBinary(fakeHome);

    // Pre-seed Steward-owned model so host starts with an active model without touching real home
    const stewardModelDir = path.join(stewardHome, 'models', 'stt', 'parakeet-tdt-0.6b-v3');
    await createFakeParakeetDir(stewardModelDir, 'v3');

    const host = await createStewardHost({
      homeDir: stewardHome,
      port: 0,
      disableBackgroundLoops: true,
      sttBinPath: mockBin,
    });
    runtimes.push(host);
    await host.stt.initialize();

    const { url } = await host.listen();
    const pairCode = host.auth.getPairingCode();
    const pairRes = await fetch(`${url}/api/auth/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: pairCode, passcode: '123456' }),
    });
    expect(pairRes.ok).toBe(true);
    const { token } = (await pairRes.json()) as { token: string };
    const cookieHeader = `steward_session=${token}`;

    const sttRes = await fetch(`${url}/api/stt`, {
      headers: { Cookie: cookieHeader },
    });
    expect(sttRes.ok).toBe(true);
    const sttStatus = (await sttRes.json()) as { active: boolean; activeModelId: string };
    expect(sttStatus.active).toBe(true);
    expect(sttStatus.activeModelId).toBe('parakeet-tdt-0.6b-v3');

    const transcribeRes = await fetch(`${url}/api/stt/transcribe`, {
      method: 'POST',
      headers: {
        Cookie: cookieHeader,
        'Content-Type': 'audio/wav',
        'x-steward-mime': 'audio/wav',
      },
      body: Buffer.alloc(128, 7),
    });
    expect(transcribeRes.ok).toBe(true);
    const transcribed = (await transcribeRes.json()) as { text: string; modelId: string };
    expect(transcribed.text).toBe('Transcribed from parakeet (128 bytes)');
    expect(transcribed.modelId).toBe('parakeet-tdt-0.6b-v3');

    // Verify /ws/stt live PCM streaming with filler-word removal
    const wsUrl = url.replace(/^http/, 'ws') + `/ws/stt?token=${encodeURIComponent(token)}`;
    const events: Array<{ type: string; text?: string }> = [];
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('Timed out waiting for /ws/stt stream'));
      }, 5000);
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8')) as { type: string; text?: string };
        events.push(msg);
        if (msg.type === 'ready') {
          // Send >= 14,400 bytes (~0.45s of 16kHz Int16 PCM) to trigger a live partial
          ws.send(Buffer.alloc(16_000, 1));
          setTimeout(() => {
            ws.send(JSON.stringify({ type: 'finish' }));
          }, 80);
        } else if (msg.type === 'final') {
          clearTimeout(timer);
          resolve();
        }
      });
      ws.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const partialEvent = events.find((e) => e.type === 'partial');
    const finalEvent = events.find((e) => e.type === 'final');
    expect(partialEvent?.text).toBe('Check the streaming tests');
    expect(finalEvent?.text).toBe('Check the streaming tests in App.tsx please.');
  });
});

describe('cleanTranscriptText — spoken pause & filler word removal', () => {
  it('strips um, uh, ah, er, hmm while keeping capitalization and punctuation natural', () => {
    expect(cleanTranscriptText('Um, check the, uh, authentication tests.')).toBe('Check the authentication tests.');
    expect(cleanTranscriptText('So, ah, I want to, um, deploy this now.')).toBe('So, I want to deploy this now.');
    expect(cleanTranscriptText('Uh... hmm, er, restart the server, uh.')).toBe('Restart the server.');
    expect(cleanTranscriptText('Um, uh.')).toBe('');
  });

  it('never corrupts real words or technical tokens like filenames, URLs, or versions', () => {
    expect(
      cleanTranscriptText('Check App.tsx on localhost:8443 for v1.0.3 umbrella earth ahead humble'),
    ).toBe('Check App.tsx on localhost:8443 for v1.0.3 umbrella earth ahead humble');
  });

  it('preserves fillers when removeFillerWords is disabled', () => {
    expect(cleanTranscriptText('Um, check the, uh, tests.', { removeFillerWords: false })).toBe(
      'Um, check the, uh, tests.',
    );
  });
});

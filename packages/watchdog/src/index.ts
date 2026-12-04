import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { StewardConfigSchema, type StewardConfig } from '@steward/shared';
import { MemoryGuardianEngine, type GuardianActionEvent } from './guardian.js';
import { sampleSystemMetrics } from './sampler.js';

export * from './sampler.js';
export * from './guardian.js';

async function readInternalToken(homeDir: string): Promise<string> {
  if (process.env.STEWARD_INTERNAL_TOKEN) return process.env.STEWARD_INTERNAL_TOKEN;
  try {
    return (await fs.readFile(path.join(homeDir, '.internal-token'), 'utf8')).trim();
  } catch {
    return '';
  }
}

async function loadGuardianConfig(homeDir: string): Promise<{
  config: StewardConfig['guardian'];
  hostUrl: string;
  internalToken: string;
}> {
  let parsed = StewardConfigSchema.parse({});
  try {
    const raw = await fs.readFile(path.join(homeDir, 'config.json'), 'utf8');
    parsed = StewardConfigSchema.parse(JSON.parse(raw));
  } catch {
    // use defaults
  }

  const internalToken = await readInternalToken(homeDir);
  const hostUrl = process.env.STEWARD_LOCAL_URL || `http://127.0.0.1:${parsed.port}`;
  return { config: parsed.guardian, hostUrl, internalToken };
}

async function reportToHost(
  hostUrl: string,
  internalToken: string,
  payload: { health: unknown; events: GuardianActionEvent[] },
): Promise<{ status: number; guardianConfig?: StewardConfig['guardian'] }> {
  try {
    const res = await fetch(`${hostUrl}/internal/guardian/report`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(internalToken ? { 'x-steward-internal-token': internalToken } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2500),
    });
    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as { guardianConfig?: StewardConfig['guardian'] };
      return { status: res.status, guardianConfig: data.guardianConfig };
    }
    return { status: res.status };
  } catch {
    return { status: 0 };
  }
}

export async function runWatchdogDaemon(): Promise<void> {
  const homeDir = process.env.STEWARD_HOME || path.join(os.homedir(), '.steward');
  let { config, hostUrl, internalToken } = await loadGuardianConfig(homeDir);
  const statePath = path.join(homeDir, 'watchdog-stopped.json');
  const engine = new MemoryGuardianEngine(config, undefined, statePath);
  await engine.loadPersistedState();

  // Best-effort OS priority protection so watchdog stays responsive under heavy host load (G1)
  try {
    os.setPriority(process.pid, -5);
  } catch {
    // Requires elevated privilege on some kernels; launchd/systemd units also configure priority/OOMScoreAdjust
  }

  process.on('uncaughtException', (err) => {
    console.error('[steward-watchdog] uncaughtException:', err);
  });
  process.on('unhandledRejection', (err) => {
    console.error('[steward-watchdog] unhandledRejection:', err);
  });

  console.log(`[steward-watchdog] started (pid=${process.pid}, poll=${config.pollIntervalMs}ms, host=${hostUrl})`);

  const tick = async () => {
    try {
      if (!internalToken) {
        internalToken = await readInternalToken(homeDir);
      }
      const sample = await sampleSystemMetrics(config.protectedProcessPatterns);
      const result = await engine.processSample(sample);
      if (result.events.length > 0) {
        for (const ev of result.events) {
          console.log(`[steward-watchdog] [${ev.level.toUpperCase()}] ${ev.action}: ${ev.reason}`);
        }
      }
      const resp = await reportToHost(hostUrl, internalToken, result);
      if (resp.status === 403) {
        // Re-read token in case host rotated/initialized .internal-token after watchdog started
        internalToken = await readInternalToken(homeDir);
      } else if (resp.guardianConfig) {
        config = resp.guardianConfig;
        engine.updateConfig(config);
      }
    } catch (err) {
      console.error('[steward-watchdog] tick error:', err);
    }
  };

  await tick();
  const timer = setInterval(() => {
    void tick();
  }, config.pollIntervalMs);

  const shutdown = () => {
    clearInterval(timer);
    console.log('[steward-watchdog] shutting down');
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void runWatchdogDaemon();
}

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStewardHost } from './server.js';

export * from './config.js';
export * from './control.js';
export * from './keep-awake.js';
export * from './audit.js';
export * from './debug-log.js';
export * from './scripts-runner.js';
export * from './window-context.js';
export * from './process-scanner.js';
export * from './repo-context.js';
export * from './inventory.js';
export * from './relay.js';
export * from './media.js';
export * from './pending-intent.js';
export * from './pending-recheck.js';
export * from './recipes.js';
export * from './agent.js';
export * from './codex-app-server.js';
export * from './fast-operator-context.js';
export * from './chat-queue.js';
export * from './evolution.js';
export * from './scheduler.js';
export * from './tasks.js';
export * from './auth.js';
export * from './push.js';
export * from './vnc-proxy.js';
export * from './webrtc-rtp.js';
export * from './webrtc-peer.js';
export * from './screen-stream.js';
export * from './helper-daemon.js';
export * from './overlay.js';
export * from './live-perception.js';
export * from './session-continuity.js';
export * from './tool-approval-bridge.js';
export * from './stt.js';
export * from './server.js';

async function main(): Promise<void> {
  let hostRef: Awaited<ReturnType<typeof createStewardHost>> | null = null;
  process.on('unhandledRejection', (err) => {
    console.error('[steward-host] unhandledRejection:', err);
  });
  process.on('uncaughtException', (err) => {
    console.error('[steward-host] uncaughtException (exiting so supervisor restarts cleanly):', err);
    if (hostRef) {
      const failsafe = setTimeout(() => process.exit(1), 1000);
      failsafe.unref();
      void hostRef.keepAwake.dispose().finally(() => process.exit(1));
    } else {
      process.exit(1);
    }
  });

  const host = await createStewardHost({
    onQuit: () => {
      console.log('[steward-host] quit requested — exiting immediately.');
      process.exit(0);
    },
  });
  hostRef = host;

  const { url } = await host.listen();
  console.log(`[steward-host] listening on ${url}`);
  console.log(`[steward-host] home folder: ${host.paths.homeDir}`);
  console.log(`[steward-host] startup control state: ${host.control.getState()}`);
  if (!host.auth.isPaired()) {
    console.log(`[steward-host] ONE-TIME PAIRING CODE: ${host.auth.getPairingCode()}`);
  } else {
    console.log(`[steward-host] device already paired (passkey=${host.auth.hasPasskey()})`);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const rawDrain = Number(process.env.STEWARD_SHUTDOWN_DRAIN_MS ?? 8000);
    const drainTimeoutMs = Number.isFinite(rawDrain) && rawDrain >= 0 ? rawDrain : 8000;
    console.log('[steward-host] shutting down...');
    const failsafe = setTimeout(() => {
      console.error('[steward-host] shutdown failsafe timeout reached; exiting.');
      process.exit(0);
    }, drainTimeoutMs + 4000);
    failsafe.unref();
    try {
      await host.close({ drainTimeoutMs });
    } catch (err) {
      console.error('[steward-host] error during shutdown:', err);
    }
    clearTimeout(failsafe);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}

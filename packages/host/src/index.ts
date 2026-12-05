import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStewardHost } from './server.js';

export * from './config.js';
export * from './control.js';
export * from './audit.js';
export * from './debug-log.js';
export * from './scripts-runner.js';
export * from './window-context.js';
export * from './inventory.js';
export * from './relay.js';
export * from './agent.js';
export * from './evolution.js';
export * from './scheduler.js';
export * from './tasks.js';
export * from './auth.js';
export * from './push.js';
export * from './vnc-proxy.js';
export * from './screen-stream.js';
export * from './server.js';

async function main(): Promise<void> {
  process.on('unhandledRejection', (err) => {
    console.error('[steward-host] unhandledRejection:', err);
  });
  process.on('uncaughtException', (err) => {
    console.error('[steward-host] uncaughtException (exiting so supervisor restarts cleanly):', err);
    process.exit(1);
  });

  const host = await createStewardHost({
    onQuit: () => {
      console.log('[steward-host] quit requested — exiting immediately.');
      process.exit(0);
    },
  });

  const { url } = await host.listen();
  console.log(`[steward-host] listening on ${url}`);
  console.log(`[steward-host] home folder: ${host.paths.homeDir}`);
  console.log(`[steward-host] startup control state: ${host.control.getState()}`);
  if (!host.auth.isPaired()) {
    console.log(`[steward-host] ONE-TIME PAIRING CODE: ${host.auth.getPairingCode()}`);
  } else {
    console.log(`[steward-host] device already paired (passkey=${host.auth.hasPasskey()})`);
  }

  const shutdown = async () => {
    console.log('[steward-host] shutting down...');
    await host.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  void main();
}

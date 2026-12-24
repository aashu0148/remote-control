import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import type { ActionSpeedMode } from '@steward/shared';
import type { StewardPaths } from './config.js';

const execFileAsync = promisify(execFile);
const MAX_UNIX_SOCKET_PATH_LEN = 96;
// An old helper will reject these verbs before it can post global input.
const DIRECT_ACTIONS = new Set([
  'click', 'right-click', 'move', 'drag', 'scroll', 'click-element', 'click-button', 'focus-chat-input', 'menu-click',
]);
const SAFE_TO_REPEAT = new Set([
  'list-windows', 'inspect-ui', 'screen-bounds', 'idle-time', 'read-ax', 'verify-focus',
]);

export interface HelperRpcCallOptions {
  speed?: ActionSpeedMode;
  verifyDelta?: boolean;
  timeoutMs?: number;
}

export interface HelperRpcCallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  viaDaemon: boolean;
  durationMs: number;
}

export function resolveHelperBinaryPath(paths: StewardPaths): string | null {
  if (process.platform !== 'darwin') return null;
  const candidates = [
    process.env.STEWARD_HELPER_BIN,
    path.join(paths.repoRoot, 'native', 'macos', 'bin', 'steward-helper'),
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const bin of candidates) {
    try {
      fs.accessSync(bin, fs.constants.X_OK);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

export function computeSafeSocketPath(homeDir: string): string {
  const preferred = path.join(homeDir, '.helper.sock');
  if (Buffer.byteLength(preferred, 'utf8') <= MAX_UNIX_SOCKET_PATH_LEN) {
    return preferred;
  }
  const digest = crypto.createHash('sha256').update(homeDir).digest('hex').slice(0, 14);
  return path.join('/tmp', `stw-hlp-${digest}.sock`);
}

// A lost reply can follow a successful mutation, so CLI fallback must be safe to repeat.
export class HelperDaemonClient {
  private readonly paths: StewardPaths;
  private readonly socketPath: string;
  private readonly getLocalUrl?: () => string;
  private readonly getDefaultSpeed?: () => ActionSpeedMode;
  private readonly getVerifyDelta?: () => boolean;
  private daemonProc: ChildProcess | null = null;
  private ready = false;
  private readonly autoStart: boolean;
  private readonly externalSocket: boolean;
  private startPromise: Promise<boolean> | null = null;
  private stopped = false;
  private reqSeq = 0;

  constructor(
    paths: StewardPaths,
    options: {
      socketPath?: string;
      getLocalUrl?: () => string;
      autoStart?: boolean;
      getDefaultSpeed?: () => ActionSpeedMode;
      getVerifyDelta?: () => boolean;
    } = {},
  ) {
    this.paths = paths;
    this.getLocalUrl = options.getLocalUrl;
    const extSock = process.env.STEWARD_EXTERNAL_HELPER_SOCK?.trim();
    this.externalSocket = Boolean(extSock);
    this.socketPath = extSock || options.socketPath || computeSafeSocketPath(paths.homeDir);
    this.autoStart = Boolean(options.autoStart);
    this.getDefaultSpeed = options.getDefaultSpeed;
    this.getVerifyDelta = options.getVerifyDelta;
  }

  public getSocketPath(): string {
    return this.socketPath;
  }

  public isAutoStartEnabled(): boolean {
    return this.autoStart || this.externalSocket;
  }

  public isSupported(): boolean {
    return this.externalSocket || resolveHelperBinaryPath(this.paths) !== null;
  }

  public isRunning(): boolean {
    if (this.externalSocket) return fs.existsSync(this.socketPath);
    return Boolean(
      this.ready &&
        this.daemonProc &&
        this.daemonProc.exitCode === null &&
        this.daemonProc.signalCode === null,
    );
  }

  public async ensureStarted(): Promise<boolean> {
    if (this.stopped || process.platform !== 'darwin') return false;
    if (this.externalSocket) return fs.existsSync(this.socketPath);
    if (this.isRunning() && fs.existsSync(this.socketPath)) return true;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.spawnDaemon().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnDaemon(): Promise<boolean> {
    const bin = resolveHelperBinaryPath(this.paths);
    if (!bin) return false;

    await fs.promises.mkdir(path.dirname(this.socketPath), { recursive: true }).catch(() => undefined);
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore absent stale socket
    }

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(startupTimer);
        this.ready = ok;
        resolve(ok);
      };

      const child = spawn(bin, ['serve', '--socket', this.socketPath], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          STEWARD_HOME: this.paths.homeDir,
          ...(this.getLocalUrl ? { STEWARD_LOCAL_URL: this.getLocalUrl() } : {}),
          STEWARD_HELPER_SOCK: this.socketPath,
        },
      });
      this.daemonProc = child;

      const startupTimer = setTimeout(() => {
        finish(fs.existsSync(this.socketPath));
      }, 2000);
      startupTimer.unref?.();

      let stdoutBuf = '';
      child.stdout?.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        if (stdoutBuf.includes('"event":"ready"')) {
          finish(true);
        }
      });

      child.on('error', () => {
        if (this.daemonProc === child) {
          this.daemonProc = null;
          this.ready = false;
        }
        finish(false);
      });

      child.on('exit', () => {
        if (this.daemonProc === child) {
          this.daemonProc = null;
          this.ready = false;
        }
        finish(false);
      });
    });
  }

  private sendOverSocket(
    args: string[],
    options: Required<Pick<HelperRpcCallOptions, 'timeoutMs'>> & Omit<HelperRpcCallOptions, 'timeoutMs'>,
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const id = `rpc_${++this.reqSeq}`;
      const sock = net.createConnection(this.socketPath);
      let settled = false;
      let buf = '';

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        sock.destroy();
        reject(new Error(`Helper daemon RPC timeout after ${options.timeoutMs}ms`));
      }, options.timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
      };

      sock.on('connect', () => {
        const payload =
          JSON.stringify({
            id,
            args,
            speed: options.speed,
            verifyDelta: options.verifyDelta,
          }) + '\n';
        sock.write(payload);
      });

      sock.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl !== -1 && !settled) {
          settled = true;
          cleanup();
          const line = buf.slice(0, nl);
          sock.end();
          try {
            const parsed = JSON.parse(line) as {
              exitCode?: number;
              stdout?: string;
              stderr?: string;
            };
            resolve({
              exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 0,
              stdout: parsed.stdout ?? '',
              stderr: parsed.stderr ?? '',
            });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        }
      });

      sock.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });

      sock.on('close', () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (buf.trim()) {
          try {
            const parsed = JSON.parse(buf.trim()) as {
              exitCode?: number;
              stdout?: string;
              stderr?: string;
            };
            resolve({
              exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : 0,
              stdout: parsed.stdout ?? '',
              stderr: parsed.stderr ?? '',
            });
            return;
          } catch {
            // fall through
          }
        }
        reject(new Error('Helper daemon socket closed before response'));
      });
    });
  }

  private resetDeadDaemon(): void {
    this.ready = false;
    if (this.externalSocket) return;
    const proc = this.daemonProc;
    this.daemonProc = null;
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore
    }
  }

  public async request(args: string[], options: HelperRpcCallOptions = {}): Promise<HelperRpcCallResult> {
    if (DIRECT_ACTIONS.has(args[0])) args = ['safe-' + args[0], ...args.slice(1)];
    const started = Date.now();
    const timeoutMs = Math.max(100, options.timeoutMs ?? 10_000);
    const speed = options.speed ?? this.getDefaultSpeed?.() ?? 'balanced';
    const verifyDelta = options.verifyDelta ?? this.getVerifyDelta?.() ?? true;

    if (!this.stopped && (await this.ensureStarted())) {
      try {
        const res = await this.sendOverSocket(args, { timeoutMs, speed, verifyDelta });
        return {
          ...res,
          viaDaemon: true,
          durationMs: Date.now() - started,
        };
      } catch (error) {
        // A lost reply does not mean a click or send never reached the app.
        this.resetDeadDaemon();
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ECONNREFUSED' && !SAFE_TO_REPEAT.has(args[0])) {
          return {
            exitCode: 1, viaDaemon: true, stdout: '', durationMs: Date.now() - started,
            stderr: 'Helper outcome unknown. Verify the target before retrying. ' +
              (error instanceof Error ? error.message : 'No receipt'),
          };
        }
      }
    }

    const bin = resolveHelperBinaryPath(this.paths);
    if (!bin) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'steward-helper binary unavailable on this platform',
        viaDaemon: false,
        durationMs: Date.now() - started,
      };
    }

    try {
      const { stdout, stderr } = await execFileAsync(bin, args, {
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: {
          ...process.env,
          STEWARD_HOME: this.paths.homeDir,
          ...(this.getLocalUrl ? { STEWARD_LOCAL_URL: this.getLocalUrl() } : {}),
          STEWARD_HELPER_NO_SOCKET: '1',
          STEWARD_ACTION_SPEED: speed,
          STEWARD_VERIFY_UI_DELTA: verifyDelta ? '1' : '0',
        },
      });
      return {
        exitCode: 0,
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        viaDaemon: false,
        durationMs: Date.now() - started,
      };
    } catch (err) {
      const execErr = err as { code?: number; stdout?: string; stderr?: string; message?: string };
      return {
        exitCode: typeof execErr.code === 'number' ? execErr.code : 1,
        stdout: (execErr.stdout ?? '').trim(),
        stderr: (execErr.stderr ?? execErr.message ?? '').trim(),
        viaDaemon: false,
        durationMs: Date.now() - started,
      };
    }
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    if (this.externalSocket) return;
    const proc = this.daemonProc;
    this.daemonProc = null;

    if (fs.existsSync(this.socketPath)) {
      await this.sendOverSocket(['shutdown'], { timeoutMs: 400 }).catch(() => undefined);
    }

    if (proc && proc.exitCode === null && proc.signalCode === null) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill('SIGKILL');
            } catch {
              // ignore
            }
          }
          resolve();
        }, 350);
        timer.unref?.();
        proc.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }

    try {
      fs.unlinkSync(this.socketPath);
    } catch {
      // ignore
    }
  }
}

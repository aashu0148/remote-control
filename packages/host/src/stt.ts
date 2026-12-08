import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import {
  cleanTranscriptText,
  type StewardConfig,
  type SttEngine,
  type SttModelEntry,
  type SttModelSource,
  type SttStatus,
} from '@steward/shared';
import type { StewardPaths } from './config.js';

export interface SttCatalogModel {
  id: string;
  engine: SttEngine;
  name: string;
  description: string;
  languages: string;
  sizeLabel: string;
  recommended: boolean;
  /** FluidAudio model version tag (v2 / v3) */
  fluidVersion?: 'v2' | 'v3';
  /** Candidate directory names under FluidAudio/Models */
  fluidDirNames?: string[];
  /** WhisperKit variant string for downloads */
  whisperVariant?: string;
  /** Matcher for existing WhisperKit CoreML folders */
  whisperMatch?: (dirName: string) => boolean;
}

export const STT_MODEL_CATALOG: SttCatalogModel[] = [
  {
    id: 'parakeet-tdt-0.6b-v3',
    engine: 'parakeet',
    name: 'Parakeet TDT v3',
    description: 'Ultra-fast Apple Neural Engine transcription (~100 ms) with multilingual accuracy.',
    languages: '25 languages (incl. English)',
    sizeLabel: '~630 MB',
    recommended: true,
    fluidVersion: 'v3',
    fluidDirNames: ['parakeet-tdt-0.6b-v3-coreml', 'parakeet-tdt-0.6b-v3'],
  },
  {
    id: 'parakeet-tdt-0.6b-v2',
    engine: 'parakeet',
    name: 'Parakeet TDT v2 (English)',
    description: 'English-optimized Parakeet CoreML model (compatible with Hex).',
    languages: 'English',
    sizeLabel: '~630 MB',
    recommended: false,
    fluidVersion: 'v2',
    fluidDirNames: ['parakeet-tdt-0.6b-v2-coreml', 'parakeet-tdt-0.6b-v2'],
  },
  {
    id: 'whisper-large-v3-turbo',
    engine: 'whisperkit',
    name: 'Whisper Large v3 Turbo',
    description: 'Fast multilingual Whisper model tuned for technical terms & accents.',
    languages: '99 languages',
    sizeLabel: '~632 MB',
    recommended: false,
    whisperVariant: 'openai_whisper-large-v3-v20240930_turbo_632MB',
    whisperMatch: (name) => {
      const lower = name.toLowerCase();
      return lower.includes('whisper-large-v3') && lower.includes('turbo');
    },
  },
  {
    id: 'whisper-large-v3',
    engine: 'whisperkit',
    name: 'Whisper Large v3',
    description: 'Maximum-accuracy multilingual Whisper CoreML model.',
    languages: '99 languages',
    sizeLabel: '~1.5 GB',
    recommended: false,
    whisperVariant: 'openai_whisper-large-v3',
    whisperMatch: (name) => {
      const lower = name.toLowerCase();
      return lower.includes('whisper-large-v3') && !lower.includes('turbo');
    },
  },
  {
    id: 'whisper-small',
    engine: 'whisperkit',
    name: 'Whisper Small',
    description: 'Lightweight multilingual model with fast download and low RAM usage.',
    languages: '99 languages',
    sizeLabel: '~250 MB',
    recommended: false,
    whisperVariant: 'openai_whisper-small',
    whisperMatch: (name) => {
      const lower = name.toLowerCase();
      return lower.includes('whisper-small') && !lower.includes('distil');
    },
  },
];

export interface DetectedModelLocation {
  modelId: string;
  localPath: string;
  source: SttModelSource;
  sourceLabel: string;
  canDelete: boolean;
}

export interface SttTranscribeResult {
  text: string;
  durationMs: number;
  modelId: string;
  modelName: string;
}

export interface SttManagerOptions {
  homeDir?: string;
  sttBinPath?: string | null;
  platform?: string;
  onConfigUpdate?: (patch: Partial<StewardConfig['stt']>) => Promise<void> | void;
  workerIdleMs?: number;
  autoWarmup?: boolean;
}

function sourceLabelFor(source: SttModelSource): string {
  switch (source) {
    case 'steward':
      return 'Downloaded by Steward';
    case 'hex':
      return 'Reused from Hex';
    case 'fluidaudio':
      return 'Reused from FluidAudio';
    case 'typewhisper':
      return 'Reused from TypeWhisper';
    case 'macparakeet':
      return 'Reused from MacParakeet';
    case 'superwhisper':
      return 'Reused from Superwhisper';
    case 'huggingface':
      return 'Reused from Hugging Face';
    case 'custom':
      return 'Detected locally';
  }
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

export async function isValidParakeetModelDir(dir: string, version: 'v2' | 'v3'): Promise<boolean> {
  if (!(await isDirectory(dir))) return false;
  try {
    const entries = new Set(await fs.readdir(dir));
    const hasCore =
      entries.has('Preprocessor.mlmodelc') &&
      entries.has('Encoder.mlmodelc') &&
      entries.has('Decoder.mlmodelc');
    if (!hasCore) return false;

    const hasVocab = entries.has('parakeet_v3_vocab.json') || entries.has('parakeet_vocab.json');
    if (!hasVocab) return false;

    if (version === 'v3') {
      return entries.has('JointDecisionv3.mlmodelc') || entries.has('JointDecision.mlmodelc');
    }
    return entries.has('JointDecision.mlmodelc') || entries.has('JointDecisionv3.mlmodelc');
  } catch {
    return false;
  }
}

export async function isValidWhisperKitModelDir(dir: string): Promise<boolean> {
  if (!(await isDirectory(dir))) return false;
  try {
    const entries = new Set(await fs.readdir(dir));
    return (
      entries.has('AudioEncoder.mlmodelc') &&
      entries.has('MelSpectrogram.mlmodelc') &&
      entries.has('TextDecoder.mlmodelc')
    );
  } catch {
    return false;
  }
}

async function findMatchingWhisperKitDir(
  rootDir: string,
  matcher: (dirName: string) => boolean,
  maxDepth = 4,
): Promise<string | null> {
  if (!(await isDirectory(rootDir))) return null;

  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];
  while (queue.length > 0) {
    const current = queue.shift()!;
    const baseName = path.basename(current.dir);
    if (matcher(baseName) && (await isValidWhisperKitModelDir(current.dir))) {
      return current.dir;
    }
    if (current.depth >= maxDepth) continue;
    let entries: fsSync.Dirent[];
    try {
      entries = await fs.readdir(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('.') || entry.name.endsWith('.mlmodelc')) continue;
      queue.push({ dir: path.join(current.dir, entry.name), depth: current.depth + 1 });
    }
  }
  return null;
}

export function resolveSttBinaryPath(paths: StewardPaths): string | null {
  const candidates: string[] = [];
  if (process.env.STEWARD_STT_BIN) {
    candidates.push(process.env.STEWARD_STT_BIN);
  }
  if (process.env.STEWARD_HELPER_BIN) {
    candidates.push(path.join(path.dirname(process.env.STEWARD_HELPER_BIN), 'steward-stt'));
  }
  if (process.env.STEWARD_STREAM_BIN) {
    candidates.push(path.join(path.dirname(process.env.STEWARD_STREAM_BIN), 'steward-stt'));
  }
  candidates.push(path.join(paths.repoRoot, 'native', 'macos', 'bin', 'steward-stt'));

  for (const candidate of candidates) {
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

export function getExternalSearchRoots(userHome: string): {
  parakeetRoots: Array<{ dir: string; source: SttModelSource }>;
  whisperKitRoots: Array<{ dir: string; source: SttModelSource }>;
} {
  const appSupport = path.join(userHome, 'Library', 'Application Support');
  const hexContainer = path.join(
    userHome,
    'Library',
    'Containers',
    'com.kitlangton.Hex',
    'Data',
    'Library',
    'Application Support',
  );

  return {
    parakeetRoots: [
      { dir: path.join(appSupport, 'FluidAudio', 'Models'), source: 'fluidaudio' },
      { dir: path.join(hexContainer, 'FluidAudio', 'Models'), source: 'hex' },
      { dir: path.join(appSupport, 'TypeWhisper', 'PluginData', 'com.typewhisper.parakeet'), source: 'typewhisper' },
      { dir: path.join(userHome, '.cache', 'fluidaudio', 'Models'), source: 'fluidaudio' },
    ],
    whisperKitRoots: [
      { dir: path.join(hexContainer, 'com.kitlangton.Hex', 'models'), source: 'hex' },
      { dir: path.join(appSupport, 'com.kitlangton.Hex', 'models'), source: 'hex' },
      { dir: path.join(appSupport, 'MacParakeet', 'models', 'stt', 'whisper'), source: 'macparakeet' },
      { dir: path.join(appSupport, 'TypeWhisper', 'PluginData', 'com.typewhisper.whisperkit', 'models'), source: 'typewhisper' },
      { dir: path.join(appSupport, 'superwhisper', 'models'), source: 'superwhisper' },
      { dir: path.join(userHome, 'Documents', 'huggingface', 'models', 'argmaxinc', 'whisperkit-coreml'), source: 'huggingface' },
    ],
  };
}

interface PendingWorkerRequest {
  resolve: (val: { text?: string; ok?: boolean; durationMs: number }) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface SttStreamSessionInfo {
  sessionId: string;
  modelId: string;
  modelName: string;
  engine: SttEngine;
}

export class SttManager extends EventEmitter {
  private readonly paths: StewardPaths;
  private readonly userHome: string;
  private readonly platform: string;
  private readonly onConfigUpdate?: (patch: Partial<StewardConfig['stt']>) => Promise<void> | void;
  private readonly workerIdleMs: number;
  private readonly autoWarmup: boolean;
  private sttBinOverride?: string | null;

  private config: StewardConfig['stt'];
  private detected = new Map<string, DetectedModelLocation>();
  private modelErrors = new Map<string, string>();
  private lastError: string | null = null;

  private downloadingModelId: string | null = null;
  private downloadProgress: number | null = null;
  private downloadMessage: string | null = null;
  private downloadProc: ChildProcess | null = null;
  private lastBroadcastAt = 0;

  // Warm transcription worker (steward-stt serve)
  private workerProc: ChildProcessWithoutNullStreams | null = null;
  private workerPending = new Map<string, PendingWorkerRequest>();
  private workerIdleTimer: NodeJS.Timeout | null = null;
  private activeStreamSessions = new Map<string, SttStreamSessionInfo>();

  constructor(paths: StewardPaths, initialConfig: StewardConfig['stt'], options: SttManagerOptions = {}) {
    super();
    this.paths = paths;
    this.config = { ...initialConfig };
    this.userHome = options.homeDir ?? os.homedir();
    this.platform = options.platform ?? process.platform;
    this.sttBinOverride = options.sttBinPath;
    this.onConfigUpdate = options.onConfigUpdate;
    this.workerIdleMs = options.workerIdleMs ?? 20 * 60 * 1000;
    this.autoWarmup = options.autoWarmup ?? false;
  }

  public getSttBinaryPath(): string | null {
    if (this.sttBinOverride !== undefined) return this.sttBinOverride;
    if (this.platform !== 'darwin') return null;
    return resolveSttBinaryPath(this.paths);
  }

  public isSupported(): boolean {
    return this.platform === 'darwin' && Boolean(this.getSttBinaryPath());
  }

  public getStewardModelRoot(): string {
    return path.join(this.paths.modelsDir, 'stt');
  }

  public async initialize(): Promise<SttStatus> {
    await fs.mkdir(this.getStewardModelRoot(), { recursive: true }).catch(() => undefined);
    const status = await this.scanModels({ autoSelectIfEmpty: true, emitChange: true });
    if (this.autoWarmup && status.active) {
      void this.warmup().catch(() => undefined);
    }
    return status;
  }

  public async updateConfig(next: Partial<StewardConfig['stt']>): Promise<SttStatus> {
    const prevAutoDetect = this.config.autoDetectExternal;
    this.config = {
      ...this.config,
      ...next,
    };
    if (next.autoDetectExternal !== undefined && next.autoDetectExternal !== prevAutoDetect) {
      await this.scanModels({ autoSelectIfEmpty: false, emitChange: false });
    }
    // If explicitly disabling or changing active model, clear any stale worker
    if (next.enabled === false || next.activeModelId !== undefined) {
      this.stopWorker();
    }
    const status = this.getStatus();
    this.emit('change', status);
    if (this.autoWarmup && status.active) {
      void this.warmup().catch(() => undefined);
    }
    return status;
  }

  public async scanModels(opts: { autoSelectIfEmpty?: boolean; emitChange?: boolean } = {}): Promise<SttStatus> {
    const found = new Map<string, DetectedModelLocation>();
    const stewardRoot = this.getStewardModelRoot();
    const { parakeetRoots, whisperKitRoots } = getExternalSearchRoots(this.userHome);

    for (const model of STT_MODEL_CATALOG) {
      if (model.engine === 'parakeet' && model.fluidVersion) {
        // 1. Steward's own downloaded model
        const stewardDir = path.join(stewardRoot, model.id);
        if (await isValidParakeetModelDir(stewardDir, model.fluidVersion)) {
          found.set(model.id, {
            modelId: model.id,
            localPath: stewardDir,
            source: 'steward',
            sourceLabel: sourceLabelFor('steward'),
            canDelete: true,
          });
          continue;
        }

        // 2. External macOS dictation apps (FluidAudio, Hex, TypeWhisper, ...)
        if (this.config.autoDetectExternal) {
          let matched: DetectedModelLocation | null = null;
          for (const root of parakeetRoots) {
            for (const dirName of model.fluidDirNames ?? [model.id]) {
              const candidate = path.join(root.dir, dirName);
              if (await isValidParakeetModelDir(candidate, model.fluidVersion)) {
                matched = {
                  modelId: model.id,
                  localPath: candidate,
                  source: root.source,
                  sourceLabel: sourceLabelFor(root.source),
                  canDelete: false,
                };
                break;
              }
            }
            if (matched) break;
          }
          if (matched) {
            found.set(model.id, matched);
          }
        }
      } else if (model.engine === 'whisperkit' && model.whisperMatch) {
        // 1. Steward's own downloaded WhisperKit model
        const stewardWhisperRoot = path.join(stewardRoot, 'whisperkit', model.id);
        const stewardHit = await findMatchingWhisperKitDir(stewardWhisperRoot, model.whisperMatch, 4);
        if (stewardHit) {
          found.set(model.id, {
            modelId: model.id,
            localPath: stewardHit,
            source: 'steward',
            sourceLabel: sourceLabelFor('steward'),
            canDelete: true,
          });
          continue;
        }
        if (await isValidWhisperKitModelDir(stewardWhisperRoot)) {
          found.set(model.id, {
            modelId: model.id,
            localPath: stewardWhisperRoot,
            source: 'steward',
            sourceLabel: sourceLabelFor('steward'),
            canDelete: true,
          });
          continue;
        }

        // 2. External macOS dictation apps (Hex, MacParakeet, TypeWhisper, Superwhisper, HF cache)
        if (this.config.autoDetectExternal) {
          for (const root of whisperKitRoots) {
            const hit = await findMatchingWhisperKitDir(root.dir, model.whisperMatch, 4);
            if (hit) {
              found.set(model.id, {
                modelId: model.id,
                localPath: hit,
                source: root.source,
                sourceLabel: sourceLabelFor(root.source),
                canDelete: false,
              });
              break;
            }
          }
        }
      }
    }

    this.detected = found;

    // Auto-select the best already-installed model if none is selected yet (or if previously active model disappeared)
    const currentActiveId = this.config.activeModelId;
    const currentStillInstalled = currentActiveId ? found.has(currentActiveId) : false;

    if (!currentStillInstalled) {
      const shouldAutoPick = opts.autoSelectIfEmpty !== false || currentActiveId !== null;
      if (shouldAutoPick) {
        const best = STT_MODEL_CATALOG.find((m) => found.has(m.id));
        const nextId = best ? best.id : null;
        if (nextId !== this.config.activeModelId) {
          this.config = { ...this.config, activeModelId: nextId };
          if (this.onConfigUpdate) {
            await Promise.resolve(this.onConfigUpdate({ activeModelId: nextId })).catch(() => undefined);
          }
        }
      }
    }

    const status = this.getStatus();
    if (opts.emitChange !== false) {
      this.emit('change', status);
    }
    return status;
  }

  public getStatus(): SttStatus {
    const supported = this.isSupported();
    const activeId =
      this.config.activeModelId && this.detected.has(this.config.activeModelId)
        ? this.config.activeModelId
        : null;

    const models: SttModelEntry[] = STT_MODEL_CATALOG.map((item) => {
      const loc = this.detected.get(item.id) ?? null;
      const isDownloading = this.downloadingModelId === item.id;
      const isInstalled = loc !== null;
      const isActive = supported && this.config.enabled && isInstalled && activeId === item.id;
      const err = this.modelErrors.get(item.id) ?? null;

      let state: SttModelEntry['state'] = 'available';
      if (isDownloading) {
        state = 'downloading';
      } else if (isActive) {
        state = 'active';
      } else if (isInstalled) {
        state = 'ready';
      } else if (err) {
        state = 'error';
      }

      return {
        id: item.id,
        engine: item.engine,
        name: item.name,
        description: item.description,
        languages: item.languages,
        sizeLabel: item.sizeLabel,
        recommended: item.recommended,
        state,
        installed: isInstalled,
        active: isActive,
        source: loc?.source ?? null,
        sourceLabel: loc?.sourceLabel ?? null,
        localPath: loc?.localPath ?? null,
        downloadProgress: isDownloading ? this.downloadProgress : null,
        downloadMessage: isDownloading ? this.downloadMessage : null,
        error: err,
        canDelete: loc?.canDelete ?? false,
      };
    });

    const activeEntry = models.find((m) => m.active) ?? null;

    return {
      supported,
      enabled: this.config.enabled,
      active: Boolean(activeEntry),
      activeModelId: activeEntry?.id ?? activeId,
      activeModelName: activeEntry?.name ?? null,
      activeModelSource: activeEntry?.source ?? null,
      activeModelSourceLabel: activeEntry?.sourceLabel ?? null,
      downloadingModelId: this.downloadingModelId,
      downloadProgress: this.downloadProgress,
      downloadMessage: this.downloadMessage,
      lastError: this.lastError,
      removeFillerWords: this.config.removeFillerWords !== false,
      models,
    };
  }

  public async activateModel(modelId: string): Promise<SttStatus> {
    const catalog = STT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!catalog) {
      throw new Error(`Unknown speech-to-text model: ${modelId}`);
    }
    if (!this.detected.has(modelId)) {
      await this.scanModels({ autoSelectIfEmpty: false, emitChange: false });
    }
    if (!this.detected.has(modelId)) {
      throw new Error(`Model "${catalog.name}" is not installed yet. Download it first.`);
    }

    this.lastError = null;
    this.modelErrors.delete(modelId);
    this.config = {
      ...this.config,
      enabled: true,
      activeModelId: modelId,
    };
    this.stopWorker();

    if (this.onConfigUpdate) {
      await Promise.resolve(
        this.onConfigUpdate({
          enabled: true,
          activeModelId: modelId,
        }),
      );
    }

    const status = this.getStatus();
    this.emit('change', status);
    if (this.autoWarmup && status.active) {
      void this.warmup().catch(() => undefined);
    }
    return status;
  }

  public async downloadModel(modelId: string): Promise<SttStatus> {
    const catalog = STT_MODEL_CATALOG.find((m) => m.id === modelId);
    if (!catalog) {
      throw new Error(`Unknown speech-to-text model: ${modelId}`);
    }
    const bin = this.getSttBinaryPath();
    if (!bin) {
      throw new Error('Speech-to-text engine binary (steward-stt) is not available on this host.');
    }
    if (this.downloadingModelId) {
      if (this.downloadingModelId === modelId) {
        return this.getStatus();
      }
      throw new Error(`Already downloading ${this.downloadingModelId}. Wait for it to finish or cancel first.`);
    }

    // If it already exists locally (e.g. Hex or FluidAudio), reuse and activate immediately without re-downloading!
    await this.scanModels({ autoSelectIfEmpty: false, emitChange: false });
    if (this.detected.has(modelId)) {
      return this.activateModel(modelId);
    }

    const destDir =
      catalog.engine === 'parakeet'
        ? path.join(this.getStewardModelRoot(), catalog.id)
        : path.join(this.getStewardModelRoot(), 'whisperkit', catalog.id);
    await fs.mkdir(destDir, { recursive: true });

    this.downloadingModelId = modelId;
    this.downloadProgress = 0.02;
    this.downloadMessage = `Starting download for ${catalog.name}…`;
    this.lastError = null;
    this.modelErrors.delete(modelId);
    this.emit('change', this.getStatus());

    const args = [
      'download',
      '--engine',
      catalog.engine,
      '--model',
      catalog.engine === 'parakeet' ? (catalog.fluidVersion ?? 'v3') : (catalog.whisperVariant ?? catalog.id),
      '--dest',
      destDir,
    ];

    const proc = spawn(bin, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    this.downloadProc = proc;

    let stderrBuf = '';
    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          type?: string;
          progress?: number;
          message?: string;
          error?: string;
        };
        if (msg.type === 'progress') {
          if (typeof msg.progress === 'number' && Number.isFinite(msg.progress)) {
            this.downloadProgress = Math.max(0, Math.min(1, msg.progress));
          }
          if (msg.message) {
            this.downloadMessage = msg.message;
          }
          const now = Date.now();
          if (now - this.lastBroadcastAt >= 200) {
            this.lastBroadcastAt = now;
            this.emit('change', this.getStatus());
          }
        } else if (msg.type === 'error' && msg.error) {
          this.lastError = msg.error;
          this.modelErrors.set(modelId, msg.error);
        }
      } catch {
        // Ignore non-JSON stdout noise
      }
    });

    proc.stderr.on('data', (chunk: Buffer) => {
      stderrBuf += chunk.toString('utf8');
      if (stderrBuf.length > 4000) stderrBuf = stderrBuf.slice(-4000);
    });

    proc.on('close', (code, signal) => {
      rl.close();
      this.downloadProc = null;
      const wasDownloading = this.downloadingModelId === modelId;
      this.downloadingModelId = null;
      this.downloadProgress = null;
      this.downloadMessage = null;

      if (!wasDownloading) {
        this.emit('change', this.getStatus());
        return;
      }

      if (code === 0) {
        void this.scanModels({ autoSelectIfEmpty: false, emitChange: false })
          .then(async () => {
            if (this.detected.has(modelId)) {
              await this.activateModel(modelId);
            } else {
              const errMsg = `Download finished, but model files were not found in ${destDir}.`;
              this.lastError = errMsg;
              this.modelErrors.set(modelId, errMsg);
              this.emit('change', this.getStatus());
            }
          })
          .catch((err) => {
            const errMsg = err instanceof Error ? err.message : String(err);
            this.lastError = errMsg;
            this.modelErrors.set(modelId, errMsg);
            this.emit('change', this.getStatus());
          });
      } else {
        const cancelled = signal === 'SIGTERM' || signal === 'SIGKILL';
        if (!cancelled) {
          const errMsg =
            this.modelErrors.get(modelId) ||
            stderrBuf.trim().split('\n').pop() ||
            `Model download failed (exit code ${code ?? 'unknown'}).`;
          this.lastError = errMsg;
          this.modelErrors.set(modelId, errMsg);
        }
        // Clean up empty/partial Steward-owned folder on failed/cancelled download
        void fs.rm(destDir, { recursive: true, force: true }).catch(() => undefined);
        this.emit('change', this.getStatus());
      }
    });

    proc.on('error', (err) => {
      this.downloadProc = null;
      this.downloadingModelId = null;
      this.downloadProgress = null;
      this.downloadMessage = null;
      const errMsg = err.message || 'Failed to launch steward-stt download process.';
      this.lastError = errMsg;
      this.modelErrors.set(modelId, errMsg);
      this.emit('change', this.getStatus());
    });

    return this.getStatus();
  }

  public cancelDownload(): SttStatus {
    if (this.downloadProc) {
      const proc = this.downloadProc;
      this.downloadProc = null;
      this.downloadingModelId = null;
      this.downloadProgress = null;
      this.downloadMessage = null;
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    const status = this.getStatus();
    this.emit('change', status);
    if (this.autoWarmup && status.active) {
      void this.warmup().catch(() => undefined);
    }
    return status;
  }

  public async deleteModel(modelId: string): Promise<SttStatus> {
    const loc = this.detected.get(modelId);
    if (!loc) {
      return this.getStatus();
    }
    if (!loc.canDelete || loc.source !== 'steward') {
      throw new Error(
        `Cannot delete a model reused from another app (${loc.sourceLabel}). Manage it in that app instead.`,
      );
    }

    const stewardRoot = path.resolve(this.getStewardModelRoot());
    const targetDir = path.resolve(
      loc.localPath.startsWith(path.join(stewardRoot, 'whisperkit'))
        ? path.join(stewardRoot, 'whisperkit', modelId)
        : path.join(stewardRoot, modelId),
    );
    if (!targetDir.startsWith(stewardRoot + path.sep)) {
      throw new Error('Refusing to delete path outside Steward model directory.');
    }

    if (this.config.activeModelId === modelId) {
      this.stopWorker();
    }
    await fs.rm(targetDir, { recursive: true, force: true });
    this.modelErrors.delete(modelId);
    return this.scanModels({ autoSelectIfEmpty: true, emitChange: true });
  }

  private resolveActiveModelSpec(): { catalog: SttCatalogModel; loc: DetectedModelLocation; modelArg: string } {
    const status = this.getStatus();
    if (!status.supported) {
      throw new Error('Speech-to-text is not supported on this host.');
    }
    if (!status.active || !status.activeModelId) {
      throw new Error('Voice-to-Text is not active. Download or activate a model in Settings first.');
    }
    const catalog = STT_MODEL_CATALOG.find((m) => m.id === status.activeModelId);
    const loc = this.detected.get(status.activeModelId);
    if (!catalog || !loc) {
      throw new Error('Active speech-to-text model files could not be located.');
    }
    const modelArg =
      catalog.engine === 'parakeet' ? (catalog.fluidVersion ?? 'v3') : (catalog.whisperVariant ?? catalog.id);
    return { catalog, loc, modelArg };
  }

  private cleanOutput(raw: string): string {
    return cleanTranscriptText(raw, {
      removeFillerWords: this.config.removeFillerWords !== false,
    });
  }

  public async warmup(): Promise<{ ok: boolean; durationMs: number; modelId: string }> {
    const { catalog, loc, modelArg } = this.resolveActiveModelSpec();
    const res = await this.sendWorkerCommand({
      op: 'warmup',
      engine: catalog.engine,
      model: modelArg,
      modelDir: loc.localPath,
    });
    return { ok: true, durationMs: res.durationMs, modelId: catalog.id };
  }

  public async startStreamSession(): Promise<SttStreamSessionInfo> {
    const { catalog, loc, modelArg } = this.resolveActiveModelSpec();
    const sessionId = crypto.randomUUID();
    const info: SttStreamSessionInfo = {
      sessionId,
      modelId: catalog.id,
      modelName: catalog.name,
      engine: catalog.engine,
    };
    this.activeStreamSessions.set(sessionId, info);
    try {
      await this.sendWorkerCommand({
        op: 'stream_start',
        sessionId,
        engine: catalog.engine,
        model: modelArg,
        modelDir: loc.localPath,
      });
      return info;
    } catch (err) {
      this.activeStreamSessions.delete(sessionId);
      throw err;
    }
  }

  public async pushStreamChunk(
    sessionId: string,
    pcmInt16Buffer: Buffer,
    transcribe: boolean,
  ): Promise<{ text?: string; durationMs: number }> {
    if (!this.activeStreamSessions.has(sessionId)) {
      throw new Error('Speech stream session is no longer active.');
    }
    const res = await this.sendWorkerCommand({
      op: 'stream_chunk',
      sessionId,
      pcmBase64: pcmInt16Buffer.length > 0 ? pcmInt16Buffer.toString('base64') : '',
      transcribe,
    });
    return {
      text: typeof res.text === 'string' ? this.cleanOutput(res.text) : undefined,
      durationMs: res.durationMs,
    };
  }

  public async finishStreamSession(
    sessionId: string,
    trailingPcm?: Buffer,
  ): Promise<SttTranscribeResult> {
    const info = this.activeStreamSessions.get(sessionId);
    this.activeStreamSessions.delete(sessionId);
    if (!info) {
      throw new Error('Speech stream session is no longer active.');
    }
    const res = await this.sendWorkerCommand({
      op: 'stream_finish',
      sessionId,
      pcmBase64: trailingPcm && trailingPcm.length > 0 ? trailingPcm.toString('base64') : '',
    });
    return {
      text: this.cleanOutput(res.text ?? ''),
      durationMs: res.durationMs,
      modelId: info.modelId,
      modelName: info.modelName,
    };
  }

  public cancelStreamSession(sessionId: string): void {
    if (!this.activeStreamSessions.delete(sessionId)) return;
    if (this.workerProc && !this.workerProc.killed && this.workerProc.exitCode === null) {
      void this.sendWorkerCommand({
        op: 'stream_cancel',
        sessionId,
      }).catch(() => undefined);
    }
  }

  public async transcribeAudio(audioBuffer: Buffer, extension = '.wav'): Promise<SttTranscribeResult> {
    const { catalog, loc, modelArg } = this.resolveActiveModelSpec();
    if (!audioBuffer || audioBuffer.length < 64) {
      throw new Error('Audio recording was empty.');
    }

    const safeExt = extension.startsWith('.') ? extension.replace(/[^.a-zA-Z0-9]/g, '') : '.wav';
    const tmpFile = path.join(os.tmpdir(), `steward-stt-${crypto.randomUUID()}${safeExt || '.wav'}`);
    await fs.writeFile(tmpFile, audioBuffer, { mode: 0o600 });

    try {
      const result = await this.sendWorkerCommand({
        op: 'transcribe_file',
        engine: catalog.engine,
        model: modelArg,
        modelDir: loc.localPath,
        audioPath: tmpFile,
      });
      return {
        text: this.cleanOutput(result.text ?? ''),
        durationMs: result.durationMs,
        modelId: catalog.id,
        modelName: catalog.name,
      };
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined);
    }
  }

  private ensureWorker(): ChildProcessWithoutNullStreams {
    if (this.workerProc && !this.workerProc.killed && this.workerProc.exitCode === null) {
      this.bumpWorkerIdleTimer();
      return this.workerProc;
    }

    const bin = this.getSttBinaryPath();
    if (!bin) {
      throw new Error('steward-stt binary not found.');
    }

    const proc = spawn(bin, ['serve'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env,
    });
    this.workerProc = proc;

    let stderrTail = '';
    proc.stderr.on('data', (chunk: Buffer) => {
      stderrTail += chunk.toString('utf8');
      if (stderrTail.length > 2000) stderrTail = stderrTail.slice(-2000);
    });

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const msg = JSON.parse(trimmed) as {
          id?: string;
          text?: string;
          ok?: boolean;
          durationMs?: number;
          error?: string;
        };
        if (!msg.id) return;
        const pending = this.workerPending.get(msg.id);
        if (!pending) return;
        this.workerPending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(msg.error));
        } else {
          pending.resolve({
            text: typeof msg.text === 'string' ? msg.text : undefined,
            ok: msg.ok,
            durationMs: typeof msg.durationMs === 'number' ? msg.durationMs : 0,
          });
        }
      } catch {
        // Ignore non-JSON log lines from CoreML/Swift libraries
      }
    });

    proc.on('close', (code) => {
      rl.close();
      if (this.workerProc === proc) {
        this.workerProc = null;
      }
      if (this.workerIdleTimer) {
        clearTimeout(this.workerIdleTimer);
        this.workerIdleTimer = null;
      }
      const errMsg =
        stderrTail.trim().split('\n').pop() || `Speech-to-text worker exited unexpectedly (code ${code ?? 'null'}).`;
      for (const [id, pending] of this.workerPending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(new Error(errMsg));
        this.workerPending.delete(id);
      }
    });

    proc.on('error', (err) => {
      if (this.workerProc === proc) {
        this.workerProc = null;
      }
      for (const [id, pending] of this.workerPending.entries()) {
        clearTimeout(pending.timer);
        pending.reject(err);
        this.workerPending.delete(id);
      }
    });

    this.bumpWorkerIdleTimer();
    return proc;
  }

  private bumpWorkerIdleTimer(): void {
    if (this.workerIdleTimer) clearTimeout(this.workerIdleTimer);
    this.workerIdleTimer = setTimeout(() => {
      if (this.workerPending.size === 0) {
        this.stopWorker();
      }
    }, this.workerIdleMs);
    this.workerIdleTimer.unref?.();
  }

  private sendWorkerCommand(payload: Record<string, unknown>): Promise<{ text?: string; ok?: boolean; durationMs: number }> {
    const proc = this.ensureWorker();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerPending.delete(id);
        this.stopWorker();
        reject(new Error('Transcription timed out after 90 seconds.'));
      }, 90_000);

      this.workerPending.set(id, { resolve, reject, timer });
      try {
        proc.stdin.write(JSON.stringify({ id, ...payload }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        this.workerPending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  public stopWorker(): void {
    this.activeStreamSessions.clear();
    if (this.workerIdleTimer) {
      clearTimeout(this.workerIdleTimer);
      this.workerIdleTimer = null;
    }
    if (this.workerProc) {
      try {
        this.workerProc.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.workerProc = null;
    }
  }

  public dispose(): void {
    this.cancelDownload();
    this.stopWorker();
  }
}

export async function isPathReadable(p: string): Promise<boolean> {
  return pathExists(p);
}

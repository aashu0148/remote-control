import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expandHome, isPathInsideRoots, type MediaAttachment, type MediaKind } from '@steward/shared';
import type { StewardPaths } from './config.js';

const execFileAsync = promisify(execFile);

export const MAX_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MB per file
const MAX_INDEX_ENTRIES = 500;

const EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.aac': 'audio/aac',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.xml': 'application/xml',
  '.zip': 'application/zip',
};

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/bmp': '.bmp',
  'image/tiff': '.tiff',
  'image/heic': '.heic',
  'image/heif': '.heif',
  'image/svg+xml': '.svg',
  'video/mp4': '.mp4',
  'video/quicktime': '.mov',
  'video/webm': '.webm',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/aac': '.aac',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'text/markdown': '.md',
  'application/json': '.json',
  'text/csv': '.csv',
  'application/zip': '.zip',
};

const INLINE_SAFE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
  'audio/aac',
  'application/pdf',
]);

const SENSITIVE_PATH_PATTERNS = [
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /(?:^|\/)\.aws(?:\/|$)/i,
  /(?:^|\/)\.gnupg(?:\/|$)/i,
  /(?:^|\/)keychains?(?:\/|$)/i,
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa)(?:\.pub)?$/i,
  /\.(?:pem|key|p12|pfx|keystore)$/i,
  /(?:^|\/)(?:auth\.json|\.internal-token|vapid\.json|push-subscriptions\.json)$/i,
];

function sniffMimeFromBuffer(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 6 &&
    buf.subarray(0, 4).toString('ascii') === 'GIF8' &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return 'image/gif';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buf.subarray(8, 12).toString('ascii').toLowerCase();
    if (brand.startsWith('heic') || brand.startsWith('heix') || brand.startsWith('mif1') || brand.startsWith('msf1')) {
      return 'image/heic';
    }
    if (brand === 'qt  ') {
      return 'video/quicktime';
    }
    if (brand.startsWith('m4a')) {
      return 'audio/mp4';
    }
    return 'video/mp4';
  }
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return 'video/webm';
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WAVE'
  ) {
    return 'audio/wav';
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg';
  }
  if (buf.length >= 3 && buf.subarray(0, 3).toString('ascii') === 'ID3') {
    return 'audio/mpeg';
  }
  return null;
}

export function classifyMediaKind(mimeType: string): MediaKind {
  const lower = mimeType.toLowerCase();
  // Keep SVG out of active inline image tag rendering if ever untrusted; serve as file
  if (lower.startsWith('image/') && lower !== 'image/svg+xml') return 'image';
  if (lower.startsWith('video/')) return 'video';
  if (lower.startsWith('audio/')) return 'audio';
  return 'file';
}

export function isInlineSafeMime(mimeType: string): boolean {
  return INLINE_SAFE_MIMES.has(mimeType.toLowerCase());
}

export function sanitizeFilename(rawName: string | undefined, fallbackExt = '.bin'): string {
  const base = path.basename(String(rawName || 'attachment').trim());
  const cleaned = base
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[^a-zA-Z0-9._ -]/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 80);
  if (!cleaned) return `attachment${fallbackExt}`;
  return cleaned;
}

function normalizeMimeType(rawMime: string | undefined, originalName: string, buffer: Buffer): string {
  const sniffed = sniffMimeFromBuffer(buffer);
  if (sniffed) return sniffed;
  const cleaned = (rawMime || '').split(';')[0].trim().toLowerCase();
  if (cleaned && cleaned !== 'application/octet-stream' && cleaned.includes('/')) {
    return cleaned;
  }
  const ext = path.extname(originalName).toLowerCase();
  if (ext && EXT_TO_MIME[ext]) return EXT_TO_MIME[ext];
  return 'application/octet-stream';
}

function inferExtension(originalName: string, mimeType: string): string {
  const mapped = MIME_TO_EXT[mimeType.toLowerCase()];
  if (mapped) return mapped;
  const rawExt = path.extname(originalName).toLowerCase();
  if (rawExt && /^\.[a-z0-9]{1,8}$/.test(rawExt)) return rawExt;
  return '.bin';
}

export function formatBytesCompact(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

export function isSensitiveHostPath(targetPath: string): boolean {
  const normalized = targetPath.replace(/\\/g, '/');
  return SENSITIVE_PATH_PATTERNS.some((re) => re.test(normalized));
}

export class MediaStore {
  private readonly paths: StewardPaths;
  private readonly indexPath: string;
  private readonly items = new Map<string, MediaAttachment>();
  private loaded = false;

  constructor(paths: StewardPaths) {
    this.paths = paths;
    this.indexPath = path.join(paths.mediaDir, 'index.json');
  }

  public async load(): Promise<void> {
    await fs.mkdir(this.paths.mediaDir, { recursive: true });
    try {
      const raw = await fs.readFile(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed as MediaAttachment[]) {
          if (item && typeof item.id === 'string' && typeof item.filename === 'string') {
            this.items.set(item.id, {
              ...item,
              localPath: path.join(this.paths.mediaDir, path.basename(item.filename)),
              url: `/api/media/${item.id}`,
            });
          }
        }
      }
    } catch {
      // No index yet
    }
    this.loaded = true;
  }

  private ensureLoadedSync(): void {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = fsSync.readFileSync(this.indexPath, 'utf8');
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed as MediaAttachment[]) {
          if (item && typeof item.id === 'string' && typeof item.filename === 'string') {
            this.items.set(item.id, {
              ...item,
              localPath: path.join(this.paths.mediaDir, path.basename(item.filename)),
              url: `/api/media/${item.id}`,
            });
          }
        }
      }
    } catch {
      // Fresh media dir
    }
  }

  private async persistIndex(): Promise<void> {
    await fs.mkdir(this.paths.mediaDir, { recursive: true });
    const ordered = Array.from(this.items.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, MAX_INDEX_ENTRIES);
    const tmp = `${this.indexPath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(ordered, null, 2) + '\n', 'utf8');
    await fs.rename(tmp, this.indexPath);
  }

  public async saveUpload(params: {
    buffer: Buffer;
    originalName?: string;
    mimeType?: string;
    width?: number;
    height?: number;
    caption?: string;
    source?: 'user' | 'steward';
  }): Promise<MediaAttachment> {
    this.ensureLoadedSync();
    if (!params.buffer || params.buffer.length === 0) {
      throw new Error('Uploaded file is empty.');
    }
    if (params.buffer.length > MAX_MEDIA_BYTES) {
      throw new Error(`File exceeds maximum allowed size of ${Math.round(MAX_MEDIA_BYTES / (1024 * 1024))} MB.`);
    }

    await fs.mkdir(this.paths.mediaDir, { recursive: true });
    const id = `med_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    let mimeType = normalizeMimeType(params.mimeType, params.originalName ?? '', params.buffer);
    let ext = inferExtension(params.originalName ?? '', mimeType);
    const safeOriginal = sanitizeFilename(params.originalName, ext);
    const baseStem = path
      .basename(safeOriginal, path.extname(safeOriginal))
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 36) || 'media';

    let finalBuffer = params.buffer;
    let finalOriginalName = safeOriginal;

    // On macOS, automatically convert HEIC/HEIF phone photos to JPEG via built-in `sips`
    // so mobile/desktop browsers, Claude CLI Read tool, and coding agents can all render them.
    if (
      process.platform === 'darwin' &&
      (mimeType === 'image/heic' || mimeType === 'image/heif' || ext === '.heic' || ext === '.heif')
    ) {
      const tmpIn = path.join(this.paths.mediaDir, `${id}_in${ext || '.heic'}`);
      const tmpOut = path.join(this.paths.mediaDir, `${id}_conv.jpg`);
      try {
        await fs.writeFile(tmpIn, params.buffer);
        await execFileAsync('sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '90', tmpIn, '--out', tmpOut], {
          timeout: 8000,
        });
        const converted = await fs.readFile(tmpOut);
        if (converted.length > 0) {
          finalBuffer = converted;
          mimeType = 'image/jpeg';
          ext = '.jpg';
          finalOriginalName = `${baseStem}.jpg`;
        }
      } catch {
        // Fallback cleanly to storing the original bytes
      } finally {
        await fs.unlink(tmpIn).catch(() => undefined);
        await fs.unlink(tmpOut).catch(() => undefined);
      }
    }

    const storedFilename = `${id}_${baseStem}${ext}`;
    const localPath = path.join(this.paths.mediaDir, storedFilename);
    await fs.writeFile(localPath, finalBuffer);

    const attachment: MediaAttachment = {
      id,
      filename: storedFilename,
      originalName: finalOriginalName,
      mimeType,
      kind: classifyMediaKind(mimeType),
      sizeBytes: finalBuffer.length,
      width: params.width && Number.isFinite(params.width) && params.width > 0 ? Math.round(params.width) : undefined,
      height: params.height && Number.isFinite(params.height) && params.height > 0 ? Math.round(params.height) : undefined,
      url: `/api/media/${id}`,
      localPath,
      caption: params.caption?.trim() || undefined,
      source: params.source ?? 'user',
      createdAt: new Date().toISOString(),
    };

    this.items.set(id, attachment);
    await this.persistIndex();
    return attachment;
  }

  /**
   * Safely registers a host file (e.g., emitted by Steward via `[STEWARD_ATTACH_MEDIA]`)
   * into `$STEWARD_HOME/media/` so the phone can view/download it in chat.
   */
  public async registerHostFile(
    rawPath: string,
    options: {
      caption?: string;
      allowedRoots?: string[];
    } = {},
  ): Promise<MediaAttachment | null> {
    this.ensureLoadedSync();
    const expanded = expandHome(rawPath.trim());
    if (!expanded) return null;

    let resolvedPath: string;
    try {
      resolvedPath = await fs.realpath(expanded);
    } catch {
      return null;
    }

    if (isSensitiveHostPath(resolvedPath) || isSensitiveHostPath(expanded)) {
      return null;
    }

    const roots = [
      this.paths.mediaDir,
      this.paths.screenshotsDir,
      os.tmpdir(),
      '/tmp',
      '/private/tmp',
      ...(options.allowedRoots ?? []),
    ];
    // Resolve realpaths for allowedRoots as well (macOS /var -> /private/var etc.)
    const resolvedRoots: string[] = [];
    for (const r of roots) {
      const exp = path.resolve(expandHome(r));
      resolvedRoots.push(exp);
      try {
        const real = await fs.realpath(exp);
        if (real !== exp) resolvedRoots.push(real);
      } catch {
        // ignore non-existent root
      }
    }

    if (!isPathInsideRoots(resolvedPath, resolvedRoots)) {
      return null;
    }

    const st = await fs.stat(resolvedPath).catch(() => null);
    if (!st || !st.isFile() || st.size === 0 || st.size > MAX_MEDIA_BYTES) {
      return null;
    }

    // If this exact file is already registered in mediaDir, reuse it
    const mediaDirReal = await fs.realpath(this.paths.mediaDir).catch(() => path.resolve(this.paths.mediaDir));
    if (resolvedPath.startsWith(mediaDirReal + path.sep)) {
      const base = path.basename(resolvedPath);
      const existing = Array.from(this.items.values()).find((m) => m.filename === base);
      if (existing) {
        return options.caption ? { ...existing, caption: options.caption } : existing;
      }
    }

    const buffer = await fs.readFile(resolvedPath);
    return this.saveUpload({
      buffer,
      originalName: path.basename(resolvedPath),
      caption: options.caption,
      source: 'steward',
    });
  }

  public get(id: string): MediaAttachment | undefined {
    this.ensureLoadedSync();
    const safeId = id.trim();
    if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) {
      return undefined;
    }
    const direct = this.items.get(safeId);
    if (direct) return direct;
    // Also allow lookup by stored filename
    for (const item of this.items.values()) {
      if (item.filename === safeId) return item;
    }
    return undefined;
  }

  public resolveByIds(ids: string[] | undefined): MediaAttachment[] {
    if (!Array.isArray(ids) || ids.length === 0) return [];
    this.ensureLoadedSync();
    const out: MediaAttachment[] = [];
    const seen = new Set<string>();
    for (const rawId of ids) {
      if (typeof rawId !== 'string') continue;
      const item = this.get(rawId);
      if (!item || seen.has(item.id)) continue;
      const filePath = this.getFilePath(item.id);
      if (!filePath || !fsSync.existsSync(filePath)) continue;
      seen.add(item.id);
      out.push({ ...item, localPath: filePath });
    }
    return out;
  }

  public getFilePath(idOrFilename: string): string | null {
    const item = this.get(idOrFilename);
    const filename = item ? path.basename(item.filename) : path.basename(idOrFilename);
    if (!filename || filename === '.' || filename === '..' || filename === 'index.json') {
      return null;
    }
    const resolvedDir = path.resolve(this.paths.mediaDir);
    const full = path.resolve(path.join(resolvedDir, filename));
    if (!full.startsWith(resolvedDir + path.sep)) {
      return null;
    }
    return full;
  }

  public listRecent(limit = 40): MediaAttachment[] {
    this.ensureLoadedSync();
    return Array.from(this.items.values())
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      .slice(0, Math.max(1, Math.min(200, limit)));
  }

  public async pruneOlderThan(maxAgeDays = 30, now = new Date()): Promise<{ count: number; bytes: number }> {
    this.ensureLoadedSync();
    const cutoff = now.getTime() - maxAgeDays * 86400_000;
    let count = 0;
    let bytes = 0;
    try {
      const files = await fs.readdir(this.paths.mediaDir);
      for (const f of files) {
        if (f === 'index.json') continue;
        const full = path.join(this.paths.mediaDir, f);
        const st = await fs.stat(full).catch(() => null);
        if (st && st.isFile() && st.mtimeMs < cutoff) {
          bytes += st.size;
          await fs.unlink(full).catch(() => undefined);
          for (const [id, item] of this.items.entries()) {
            if (item.filename === f) this.items.delete(id);
          }
          count++;
        }
      }
      if (count > 0) {
        await this.persistIndex();
      }
    } catch {
      // mediaDir empty
    }
    return { count, bytes };
  }
}

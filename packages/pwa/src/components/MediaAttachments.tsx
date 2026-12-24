import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Camera,
  Download,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  Image as ImageIcon,
  Loader2,
  RotateCw,
  X,
} from 'lucide-react';
import { api } from '../api';
import type { MediaAttachment } from '../types';
import { BottomSheet } from './BottomSheet';

const MAX_ATTACHMENTS_PER_MESSAGE = 6;
const MAX_FILE_BYTES = 25 * 1024 * 1024;

export interface PendingMediaItem {
  localId: string;
  file: File;
  previewUrl?: string;
  status: 'uploading' | 'ready' | 'error';
  attachment?: MediaAttachment;
  error?: string;
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round((bytes / 1024) * 10) / 10} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function isPreviewableImageFile(file: File): boolean {
  const mime = (file.type || '').toLowerCase();
  if (mime.startsWith('image/') && !/heic|heif|svg/.test(mime)) return true;
  return /\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name);
}

export function useMediaAttachments(onError?: (msg: string) => void) {
  const [items, setItems] = useState<PendingMediaItem[]>([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const itemsRef = useRef<PendingMediaItem[]>([]);
  itemsRef.current = items;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  useEffect(() => {
    return () => {
      for (const item of itemsRef.current) {
        if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
      }
    };
  }, []);

  const uploadOne = useCallback(async (localId: string, file: File) => {
    try {
      const uploaded = await api.uploadMedia(file);
      setItems((prev) =>
        prev.map((it) =>
          it.localId === localId
            ? { ...it, status: 'ready', attachment: uploaded, error: undefined }
            : it,
        ),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Upload failed';
      setItems((prev) =>
        prev.map((it) => (it.localId === localId ? { ...it, status: 'error', error: msg } : it)),
      );
    }
  }, []);

  const addFiles = useCallback(
    (incoming: FileList | File[] | null | undefined) => {
      if (!incoming) return;
      const list = Array.from(incoming);
      if (list.length === 0) return;

      const available = MAX_ATTACHMENTS_PER_MESSAGE - itemsRef.current.length;
      if (available <= 0) {
        onErrorRef.current?.(`You can attach up to ${MAX_ATTACHMENTS_PER_MESSAGE} files per message.`);
        return;
      }

      const accepted: PendingMediaItem[] = [];
      for (const file of list.slice(0, available)) {
        if (file.size === 0) continue;
        if (file.size > MAX_FILE_BYTES) {
          onErrorRef.current?.(`"${file.name}" is larger than 25 MB.`);
          continue;
        }
        const localId = `pending_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const previewUrl = isPreviewableImageFile(file) ? URL.createObjectURL(file) : undefined;
        accepted.push({
          localId,
          file,
          previewUrl,
          status: 'uploading',
        });
      }

      if (accepted.length === 0) return;
      setItems((prev) => [...prev, ...accepted]);
      for (const item of accepted) {
        void uploadOne(item.localId, item.file);
      }
    },
    [uploadOne],
  );

  const removeItem = useCallback((localId: string) => {
    setItems((prev) => {
      const target = prev.find((it) => it.localId === localId);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((it) => it.localId !== localId);
    });
  }, []);

  const retryItem = useCallback(
    (localId: string) => {
      const target = itemsRef.current.find((it) => it.localId === localId);
      if (!target) return;
      setItems((prev) =>
        prev.map((it) => (it.localId === localId ? { ...it, status: 'uploading', error: undefined } : it)),
      );
      void uploadOne(localId, target.file);
    },
    [uploadOne],
  );

  const clearAll = useCallback(() => {
    setItems((prev) => {
      for (const it of prev) {
        if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      }
      return [];
    });
  }, []);

  const handlePaste = useCallback(
    (e: React.ClipboardEvent) => {
      const clipboardFiles = e.clipboardData?.files;
      if (clipboardFiles && clipboardFiles.length > 0) {
        e.preventDefault();
        addFiles(clipboardFiles);
      }
    },
    [addFiles],
  );

  const isUploading = items.some((it) => it.status === 'uploading');
  const readyAttachments = items
    .filter((it): it is PendingMediaItem & { attachment: MediaAttachment } => it.status === 'ready' && Boolean(it.attachment))
    .map((it) => it.attachment);
  const readyIds = readyAttachments.map((a) => a.id);

  return {
    items,
    pickerOpen,
    setPickerOpen,
    addFiles,
    removeItem,
    retryItem,
    clearAll,
    handlePaste,
    isUploading,
    readyAttachments,
    readyIds,
  };
}

interface AttachMediaSheetProps {
  open: boolean;
  onClose: () => void;
  onFilesSelected: (files: FileList | File[]) => void;
  subtitle?: string;
}

export const AttachMediaSheet: React.FC<AttachMediaSheetProps> = ({
  open,
  onClose,
  onFilesSelected,
  subtitle = 'Share screenshots, photos, videos, or documents from your phone',
}) => {
  const libraryInputRef = useRef<HTMLInputElement | null>(null);
  const cameraInputRef = useRef<HTMLInputElement | null>(null);
  const filesInputRef = useRef<HTMLInputElement | null>(null);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files.length > 0) {
      onFilesSelected(e.target.files);
      onClose();
    }
    e.target.value = '';
  };

  return (
    <>
      {/* Hidden native mobile file inputs kept mounted so iOS/Android pickers never detach */}
      <input
        ref={libraryInputRef}
        type="file"
        accept="image/*,video/*"
        multiple
        onChange={handleChange}
        className="hidden"
        aria-hidden="true"
      />
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleChange}
        className="hidden"
        aria-hidden="true"
      />
      <input
        ref={filesInputRef}
        type="file"
        multiple
        onChange={handleChange}
        className="hidden"
        aria-hidden="true"
      />

      <BottomSheet open={open} onClose={onClose} title="Attach Media" subtitle={subtitle}>
        <div className="rounded-[18px] bg-[#f5f6f8] dark:bg-[#181c26] divide-y divide-slate-200/70 dark:divide-white/[0.06] overflow-hidden">
          <button
            type="button"
            onClick={() => libraryInputRef.current?.click()}
            className="w-full min-h-[58px] px-4 py-3 flex items-center gap-3.5 text-left active:bg-slate-200/70 dark:active:bg-[#222836] transition"
          >
            <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 flex items-center justify-center shrink-0">
              <ImageIcon className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                Photo Library & Screenshots
              </div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                Pick screenshots, photos, or screen recordings
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => cameraInputRef.current?.click()}
            className="w-full min-h-[58px] px-4 py-3 flex items-center gap-3.5 text-left active:bg-slate-200/70 dark:active:bg-[#222836] transition"
          >
            <div className="w-10 h-10 rounded-xl bg-sky-50 text-sky-600 dark:bg-sky-500/15 dark:text-sky-400 flex items-center justify-center shrink-0">
              <Camera className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                Take Photo
              </div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                Capture a whiteboard, UI, or reference with camera
              </div>
            </div>
          </button>

          <button
            type="button"
            onClick={() => filesInputRef.current?.click()}
            className="w-full min-h-[58px] px-4 py-3 flex items-center gap-3.5 text-left active:bg-slate-200/70 dark:active:bg-[#222836] transition"
          >
            <div className="w-10 h-10 rounded-xl bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400 flex items-center justify-center shrink-0">
              <FolderOpen className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[15px] font-semibold text-slate-950 dark:text-[#f4f6fa]">
                Browse Files
              </div>
              <div className="text-[12.5px] text-slate-500 dark:text-[#9ba3b4]">
                PDFs, audio notes, documents, or archives (up to 25 MB)
              </div>
            </div>
          </button>
        </div>
      </BottomSheet>
    </>
  );
};

interface PendingAttachmentsBarProps {
  items: PendingMediaItem[];
  onRemove: (localId: string) => void;
  onRetry: (localId: string) => void;
  onPreviewImage: (url: string, caption: string) => void;
}

export const PendingAttachmentsBar: React.FC<PendingAttachmentsBarProps> = ({
  items,
  onRemove,
  onRetry,
  onPreviewImage,
}) => {
  if (items.length === 0) return null;

  return (
    <div className="flex items-center gap-3 overflow-x-auto no-scrollbar pt-3 pb-1 pl-0.5 pr-3">
      {items.map((item) => {
        const displayImg = item.attachment?.kind === 'image' ? item.attachment.url : item.previewUrl;
        const name = item.attachment?.originalName || item.file.name || 'Attachment';

        return (
          <div key={item.localId} className="relative shrink-0">
            {displayImg ? (
              <button
                type="button"
                onClick={() => {
                  if (item.status === 'error') {
                    onRetry(item.localId);
                  } else {
                    onPreviewImage(displayImg, name);
                  }
                }}
                className="w-[74px] h-[74px] rounded-2xl overflow-hidden border border-slate-200/90 dark:border-white/[0.1] bg-white dark:bg-[#12151c] relative block active:scale-95 transition"
              >
                <img src={displayImg} alt={name} className="w-full h-full object-cover block" />
                {item.status === 'uploading' && (
                  <div className="absolute inset-0 bg-black/45 flex items-center justify-center">
                    <Loader2 className="w-5 h-5 animate-spin text-white" />
                  </div>
                )}
                {item.status === 'error' && (
                  <div className="absolute inset-0 bg-rose-950/75 flex flex-col items-center justify-center gap-0.5 text-white px-1">
                    <RotateCw className="w-4 h-4" />
                    <span className="text-[11px] font-semibold">Retry</span>
                  </div>
                )}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  if (item.status === 'error') onRetry(item.localId);
                }}
                className="h-[74px] min-w-[152px] max-w-[205px] rounded-2xl border border-slate-200/90 dark:border-white/[0.1] bg-white dark:bg-[#12151c] px-3 pr-9 flex items-center gap-2.5 text-left active:scale-[0.98] transition"
              >
                <div className="w-9 h-9 rounded-xl bg-[#f5f6f8] dark:bg-[#181c26] flex items-center justify-center shrink-0 text-slate-600 dark:text-slate-300">
                  {item.status === 'uploading' ? (
                    <Loader2 className="w-4 h-4 animate-spin text-emerald-500" />
                  ) : item.status === 'error' ? (
                    <AlertCircle className="w-4 h-4 text-rose-500" />
                  ) : item.file.type.startsWith('video/') ? (
                    <FileVideo className="w-4 h-4" />
                  ) : item.file.type.startsWith('audio/') ? (
                    <FileAudio className="w-4 h-4" />
                  ) : (
                    <FileText className="w-4 h-4" />
                  )}
                </div>
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-slate-900 dark:text-[#f4f6fa] truncate">
                    {name}
                  </div>
                  <div className="text-[11.5px] text-slate-500 dark:text-[#9ba3b4] truncate tabular-nums">
                    {item.status === 'error'
                      ? 'Tap to retry'
                      : item.status === 'uploading'
                        ? 'Uploading…'
                        : formatFileSize(item.attachment?.sizeBytes ?? item.file.size)}
                  </div>
                </div>
              </button>
            )}

            {/* Always-visible 44x44 touch target remove button */}
            <button
              type="button"
              onClick={() => onRemove(item.localId)}
              aria-label={`Remove ${name}`}
              className="absolute -top-2.5 -right-2.5 w-11 h-11 flex items-center justify-center active:scale-90 transition"
            >
              <span className="w-6 h-6 rounded-full bg-slate-900/90 text-white dark:bg-slate-200 dark:text-slate-950 shadow-sm flex items-center justify-center">
                <X className="w-3.5 h-3.5" />
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
};

interface MessageAttachmentsGridProps {
  attachments: MediaAttachment[];
  isUser?: boolean;
  onPreviewImage: (url: string, caption: string) => void;
}

export const MessageAttachmentsGrid: React.FC<MessageAttachmentsGridProps> = ({
  attachments,
  isUser = false,
  onPreviewImage,
}) => {
  if (!attachments || attachments.length === 0) return null;

  const images = attachments.filter((a) => a.kind === 'image');
  const others = attachments.filter((a) => a.kind !== 'image');

  return (
    <div className="space-y-2">
      {images.length > 0 && (
        <div className={images.length > 1 ? 'grid grid-cols-2 gap-1.5' : 'space-y-2'}>
          {images.map((att) => (
            <button
              key={att.id}
              type="button"
              onClick={() => onPreviewImage(att.url, att.caption || att.originalName)}
              className="block w-full overflow-hidden rounded-2xl border border-slate-200/80 dark:border-white/[0.1] bg-black/5 dark:bg-white/[0.04] text-left active:opacity-90 transition"
            >
              <img
                src={att.url}
                alt={att.caption || att.originalName}
                loading="lazy"
                decoding="async"
                className={`w-full block ${images.length > 1 ? 'h-36 object-cover' : 'max-h-72 object-cover'}`}
              />
              {(att.caption || !isUser) && (
                <div className="px-3 py-1.5 bg-white/95 text-slate-600 dark:bg-[#12151c] dark:text-[#9ba3b4] text-[12px] flex items-center justify-between gap-2">
                  <span className="truncate">{att.caption || att.originalName}</span>
                  <span className="shrink-0 text-[11.5px] opacity-75">Zoom</span>
                </div>
              )}
            </button>
          ))}
        </div>
      )}

      {others.map((att) => {
        if (att.kind === 'video') {
          return (
            <div
              key={att.id}
              className="overflow-hidden rounded-2xl border border-slate-200/80 dark:border-white/[0.1] bg-white dark:bg-[#12151c]"
            >
              <video
                src={att.url}
                controls
                playsInline
                preload="metadata"
                className="w-full max-h-64 bg-black block"
              />
              <div className="px-3 py-2 flex items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-slate-900 dark:text-[#f4f6fa] truncate">
                    {att.caption || att.originalName}
                  </div>
                  <div className="text-[11.5px] text-slate-500 dark:text-[#9ba3b4] tabular-nums">
                    {formatFileSize(att.sizeBytes)}
                  </div>
                </div>
                <a
                  href={`${att.url}?download=1`}
                  download={att.originalName}
                  aria-label={`Download ${att.originalName}`}
                  className="w-11 h-11 -mr-1.5 rounded-xl flex items-center justify-center text-slate-600 active:bg-slate-100 dark:text-slate-300 dark:active:bg-white/[0.08] shrink-0"
                >
                  <Download className="w-4 h-4" />
                </a>
              </div>
            </div>
          );
        }

        if (att.kind === 'audio') {
          return (
            <div
              key={att.id}
              className="rounded-2xl border border-slate-200/80 dark:border-white/[0.1] bg-white dark:bg-[#12151c] p-3 space-y-2"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileAudio className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-[13px] font-medium text-slate-900 dark:text-[#f4f6fa] truncate">
                    {att.caption || att.originalName}
                  </span>
                </div>
                <span className="text-[11.5px] text-slate-500 dark:text-[#9ba3b4] shrink-0 tabular-nums">
                  {formatFileSize(att.sizeBytes)}
                </span>
              </div>
              <audio src={att.url} controls className="w-full h-10" />
            </div>
          );
        }

        return (
          <a
            key={att.id}
            href={`${att.url}?download=1`}
            download={att.originalName}
            className={`min-h-[54px] px-3.5 py-2.5 rounded-2xl border flex items-center gap-3 active:scale-[0.99] transition ${
              isUser
                ? 'bg-white/80 border-emerald-200/80 text-slate-900 dark:bg-[#0f1a16] dark:border-emerald-500/25 dark:text-[#ecfdf5]'
                : 'bg-white border-slate-200/80 text-slate-900 dark:bg-[#12151c] dark:border-white/[0.08] dark:text-[#f4f6fa]'
            }`}
          >
            <div className="w-9 h-9 rounded-xl bg-slate-100 dark:bg-[#181c26] flex items-center justify-center shrink-0 text-slate-600 dark:text-slate-300">
              <FileText className="w-4 h-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="text-[13.5px] font-semibold truncate">{att.caption || att.originalName}</div>
              <div className="text-[12px] text-slate-500 dark:text-[#9ba3b4] truncate tabular-nums">
                {formatFileSize(att.sizeBytes)} · Tap to download
              </div>
            </div>
            <Download className="w-4 h-4 text-slate-400 dark:text-[#9ba3b4] shrink-0" />
          </a>
        );
      })}
    </div>
  );
};

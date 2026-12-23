import crypto from 'node:crypto';
import fsSync from 'node:fs';
import path from 'node:path';
import type { ClientViewportContext, MediaAttachment, QueuedChatItem } from '@steward/shared';

export interface EnqueueChatInput {
  id?: string;
  message: string;
  taskContextId?: string;
  replyToMessageId?: string;
  selectedOptionIds?: string[];
  customAnswer?: string;
  attachments?: MediaAttachment[];
  attachmentIds?: string[];
  liveViewActive?: boolean;
  recoveryAction?: 'continue' | 'retry';
  clientContext?: ClientViewportContext;
}

export interface ChatQueueCallbacks {
  executeItem: (channel: string, item: QueuedChatItem) => Promise<void>;
  steerItem: (channel: string, item: QueuedChatItem) => Promise<boolean>;
  onQueueChange?: (channel: string, queue: QueuedChatItem[]) => void;
  storagePath?: string;
}

export interface QueueSubmitResult {
  queued: boolean;
  item: QueuedChatItem;
  queue: QueuedChatItem[];
  done?: Promise<void>;
}

export interface QueueSendNowResult {
  found: boolean;
  action: 'steered' | 'started' | 'prioritized' | null;
  item: QueuedChatItem | null;
  queue: QueuedChatItem[];
  done?: Promise<void>;
}

/**
 * Per-channel FIFO chat message queue with non-destructive mid-run steering.
 *
 * Semantics:
 * - If no run is active on `channel`, `submit()` starts executing immediately.
 * - If a run IS active on `channel`, `submit()` appends to `channel`'s FIFO queue
 *   without stopping or interrupting the running turn.
 * - When a run finishes normally (not explicitly stopped via `markCancelled`),
 *   the next queued item is automatically dequeued and executed in order.
 * - `deleteItem()` removes an item before it runs.
 * - `sendNow()` removes an item from the queue and either injects it into the
 *   currently active run (`steerItem`, without killing the run) or starts it
 *   immediately if the channel is idle.
 */
export class ChatQueueManager {
  private readonly queues = new Map<string, QueuedChatItem[]>();
  private readonly runningChannels = new Set<string>();
  private readonly cancelledChannels = new Set<string>();
  private readonly callbacks: ChatQueueCallbacks;
  private shuttingDown = false;

  constructor(callbacks: ChatQueueCallbacks) {
    this.callbacks = callbacks;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const file = this.callbacks.storagePath;
    if (!file) return;
    try {
      const raw = fsSync.readFileSync(file, 'utf8');
      const parsed = JSON.parse(raw) as Record<string, QueuedChatItem[]>;
      if (!parsed || typeof parsed !== 'object') return;
      for (const [ch, list] of Object.entries(parsed)) {
        if (!Array.isArray(list) || list.length === 0) continue;
        const valid = list.filter((it) => it && typeof it.id === 'string' && typeof it.message === 'string');
        if (valid.length > 0) {
          this.queues.set(ch, valid.map((it) => this.cloneItem(it)));
        }
      }
    } catch {
      // No persisted queue or unreadable file
    }
  }

  private persistToDisk(): void {
    const file = this.callbacks.storagePath;
    if (!file) return;
    const snap = this.getAllQueues();
    const hasItems = Object.keys(snap).length > 0;
    if (!hasItems) {
      try {
        fsSync.unlinkSync(file);
      } catch {
        // ignore if absent
      }
      return;
    }
    try {
      fsSync.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      fsSync.writeFileSync(tmp, JSON.stringify(snap, null, 2), 'utf8');
      fsSync.renameSync(tmp, file);
    } catch {
      // Best-effort persistence
    }
  }

  private cloneItem(item: QueuedChatItem): QueuedChatItem {
    return {
      ...item,
      selectedOptionIds: item.selectedOptionIds ? [...item.selectedOptionIds] : undefined,
      attachmentIds: item.attachmentIds ? [...item.attachmentIds] : undefined,
      attachments: item.attachments ? item.attachments.map((a) => ({ ...a })) : undefined,
    };
  }

  public isRunning(channel: string): boolean {
    return this.runningChannels.has(channel);
  }

  public getTotalQueuedCount(): number {
    let total = 0;
    for (const list of this.queues.values()) {
      total += list.length;
    }
    return total;
  }

  public getQueue(channel: string): QueuedChatItem[] {
    const list = this.queues.get(channel) ?? [];
    return list.map((item) => this.cloneItem(item));
  }

  public getAllQueues(): Record<string, QueuedChatItem[]> {
    const out: Record<string, QueuedChatItem[]> = {};
    for (const [ch, list] of this.queues.entries()) {
      if (list.length > 0) {
        out[ch] = list.map((item) => this.cloneItem(item));
      }
    }
    return out;
  }

  private emitQueue(channel: string): QueuedChatItem[] {
    this.persistToDisk();
    const snap = this.getQueue(channel);
    this.callbacks.onQueueChange?.(channel, snap);
    return snap;
  }

  private makeItem(channel: string, input: EnqueueChatInput): QueuedChatItem {
    return {
      id: input.id ?? `q_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      channel,
      message: input.message,
      createdAt: new Date().toISOString(),
      taskContextId: input.taskContextId,
      replyToMessageId: input.replyToMessageId,
      selectedOptionIds: input.selectedOptionIds ? [...input.selectedOptionIds] : undefined,
      customAnswer: input.customAnswer,
      attachments: input.attachments && input.attachments.length > 0 ? input.attachments.map((a) => ({ ...a })) : undefined,
      attachmentIds:
        input.attachmentIds && input.attachmentIds.length > 0 ? [...input.attachmentIds] : undefined,
      liveViewActive: input.liveViewActive,
      recoveryAction: input.recoveryAction,
      clientContext: input.clientContext ? { ...input.clientContext } : undefined,
    };
  }

  private shiftNext(channel: string): QueuedChatItem | null {
    const list = this.queues.get(channel);
    if (!list || list.length === 0) return null;
    const next = list.shift()!;
    if (list.length === 0) {
      this.queues.delete(channel);
    }
    return next;
  }

  private startDrainLoop(channel: string, firstItem: QueuedChatItem): Promise<void> {
    this.runningChannels.add(channel);
    this.cancelledChannels.delete(channel);

    const loop = async () => {
      let current: QueuedChatItem | null = firstItem;
      try {
        while (current) {
          this.cancelledChannels.delete(channel);
          await this.callbacks.executeItem(channel, current);

          // If the user explicitly stopped this run or the host is shutting down,
          // pause draining so remaining queued items stay persisted for after restart / manual send.
          if (this.cancelledChannels.has(channel) || this.shuttingDown) {
            this.cancelledChannels.delete(channel);
            break;
          }

          const next = this.shiftNext(channel);
          if (!next) {
            break;
          }
          this.emitQueue(channel);
          current = next;
        }
      } finally {
        this.runningChannels.delete(channel);
        this.cancelledChannels.delete(channel);
      }
    };

    return loop();
  }

  public submit(channel: string, input: EnqueueChatInput): QueueSubmitResult {
    const item = this.makeItem(channel, input);
    if (this.runningChannels.has(channel)) {
      let list = this.queues.get(channel);
      if (!list) {
        list = [];
        this.queues.set(channel, list);
      }
      list.push(item);
      const queue = this.emitQueue(channel);
      return { queued: true, item: this.cloneItem(item), queue };
    }

    const done = this.startDrainLoop(channel, item);
    return { queued: false, item: this.cloneItem(item), queue: this.getQueue(channel), done };
  }

  public deleteItem(
    channel: string,
    id: string,
  ): { deleted: boolean; item: QueuedChatItem | null; queue: QueuedChatItem[] } {
    const list = this.queues.get(channel);
    if (!list || list.length === 0) {
      return { deleted: false, item: null, queue: [] };
    }
    const idx = list.findIndex((entry) => entry.id === id);
    if (idx === -1) {
      return { deleted: false, item: null, queue: this.getQueue(channel) };
    }
    const [removed] = list.splice(idx, 1);
    if (list.length === 0) {
      this.queues.delete(channel);
    }
    const queue = this.emitQueue(channel);
    return { deleted: true, item: this.cloneItem(removed), queue };
  }

  public async sendNow(channel: string, id: string): Promise<QueueSendNowResult> {
    const removedRes = this.deleteItem(channel, id);
    if (!removedRes.deleted || !removedRes.item) {
      return { found: false, action: null, item: null, queue: removedRes.queue };
    }

    const item = removedRes.item;
    if (this.runningChannels.has(channel)) {
      const steered = await this.callbacks.steerItem(channel, item);
      if (steered) {
        return { found: true, action: 'steered', item, queue: this.getQueue(channel) };
      }

      // If the run finished in the exact instant steerItem executed, start the item right away.
      if (!this.runningChannels.has(channel)) {
        const done = this.startDrainLoop(channel, item);
        return { found: true, action: 'started', item, queue: this.getQueue(channel), done };
      }

      // Otherwise (still running, couldn't inject directly), place at front of queue so it runs immediately next.
      let list = this.queues.get(channel);
      if (!list) {
        list = [];
        this.queues.set(channel, list);
      }
      list.unshift(item);
      const queue = this.emitQueue(channel);
      return { found: true, action: 'prioritized', item, queue };
    }

    const done = this.startDrainLoop(channel, item);
    return { found: true, action: 'started', item, queue: this.getQueue(channel), done };
  }

  public markCancelled(channel: string): void {
    if (this.runningChannels.has(channel)) {
      this.cancelledChannels.add(channel);
    }
  }

  public pauseAllForShutdown(): void {
    this.shuttingDown = true;
    this.persistToDisk();
  }
}

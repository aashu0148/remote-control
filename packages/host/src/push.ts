import fs from 'node:fs/promises';
import webpush, { type PushSubscription } from 'web-push';
import type { StewardPaths } from './config.js';

interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export class PushNotificationManager {
  private readonly paths: StewardPaths;
  private vapid!: VapidKeys;
  private subscriptions: PushSubscription[] = [];

  constructor(paths: StewardPaths) {
    this.paths = paths;
  }

  public async load(): Promise<void> {
    try {
      const raw = await fs.readFile(this.paths.vapidPath, 'utf8');
      this.vapid = JSON.parse(raw) as VapidKeys;
    } catch {
      this.vapid = webpush.generateVAPIDKeys();
      await fs.writeFile(this.paths.vapidPath, JSON.stringify(this.vapid, null, 2) + '\n', { mode: 0o600 });
    }
    webpush.setVapidDetails('mailto:steward@localhost.localdomain', this.vapid.publicKey, this.vapid.privateKey);

    try {
      const rawSubs = await fs.readFile(this.paths.pushSubsPath, 'utf8');
      this.subscriptions = JSON.parse(rawSubs) as PushSubscription[];
    } catch {
      this.subscriptions = [];
    }
  }

  public getPublicKey(): string {
    return this.vapid.publicKey;
  }

  public getSubscriptionCount(): number {
    return this.subscriptions.length;
  }

  public async subscribe(sub: PushSubscription): Promise<void> {
    const exists = this.subscriptions.some((s) => s.endpoint === sub.endpoint);
    if (!exists) {
      this.subscriptions.push(sub);
      await fs.writeFile(this.paths.pushSubsPath, JSON.stringify(this.subscriptions, null, 2) + '\n', { mode: 0o600 });
    }
  }

  public async unsubscribe(endpoint: string): Promise<void> {
    this.subscriptions = this.subscriptions.filter((s) => s.endpoint !== endpoint);
    await fs.writeFile(this.paths.pushSubsPath, JSON.stringify(this.subscriptions, null, 2) + '\n', { mode: 0o600 });
  }

  public async send(payload: {
    kind: string;
    title: string;
    body: string;
    windowId?: string;
    url?: string;
  }): Promise<{ delivered: number; failed: number }> {
    if (this.subscriptions.length === 0) return { delivered: 0, failed: 0 };
    let delivered = 0;
    let failed = 0;
    const valid: PushSubscription[] = [];

    for (const sub of this.subscriptions) {
      try {
        await webpush.sendNotification(sub, JSON.stringify(payload), { TTL: 3600 });
        delivered++;
        valid.push(sub);
      } catch (err: unknown) {
        failed++;
        const statusCode = (err as { statusCode?: number })?.statusCode;
        // Keep subscription unless permanently expired (404/410)
        if (statusCode !== 404 && statusCode !== 410) {
          valid.push(sub);
        }
      }
    }

    if (valid.length !== this.subscriptions.length) {
      this.subscriptions = valid;
      await fs.writeFile(this.paths.pushSubsPath, JSON.stringify(this.subscriptions, null, 2) + '\n', { mode: 0o600 }).catch(() => undefined);
    }
    return { delivered, failed };
  }
}

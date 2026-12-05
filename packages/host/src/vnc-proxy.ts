import net from 'node:net';
import type { WebSocket } from 'ws';

/**
 * Protocol-level RFB client->server view-only filter.
 * Allows RFB handshake and passive framebuffer/encoding requests, while strictly dropping
 * KeyEvent (type 4, 8 bytes) and PointerEvent (type 5, 6 bytes) so Live View can NEVER
 * inject clicks or keystrokes into the host (enforcing read-only / Paused guarantees).
 */
export class RfbViewOnlyFilter {
  private handshakeComplete = false;
  private seenVersion = false;
  private seenSecurity = false;
  private pending: Buffer = Buffer.alloc(0);

  public markServerInitSeen(): void {
    this.handshakeComplete = true;
  }

  public filterClientChunk(chunk: Buffer): Buffer {
    if (!this.handshakeComplete) {
      if (!this.seenVersion && chunk.toString('ascii', 0, Math.min(3, chunk.length)) === 'RFB') {
        this.seenVersion = true;
        return chunk;
      }
      if (this.seenVersion && !this.seenSecurity) {
        this.seenSecurity = true;
        return chunk;
      }
      // Once client starts sending standard RFB post-init requests (SetPixelFormat/SetEncodings/FramebufferUpdateRequest),
      // activate strict view-only filtering automatically regardless of TCP packet coalescing.
      const first = chunk[0];
      if (
        (first === 0 && chunk.length >= 20) ||
        (first === 2 && chunk.length >= 4) ||
        (first === 3 && chunk.length >= 10)
      ) {
        this.handshakeComplete = true;
      } else {
        return chunk;
      }
    }

    let buf = this.pending.length > 0 ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    const allowed: Buffer[] = [];
    let offset = 0;

    while (offset < buf.length) {
      const msgType = buf[offset];
      if (msgType === 4) {
        // KeyEvent: 8 bytes — DROP in view-only mode
        if (buf.length - offset < 8) {
          this.pending = buf.subarray(offset);
          break;
        }
        offset += 8;
      } else if (msgType === 5) {
        // PointerEvent: 6 bytes — DROP in view-only mode
        if (buf.length - offset < 6) {
          this.pending = buf.subarray(offset);
          break;
        }
        offset += 6;
      } else if (msgType === 0) {
        // SetPixelFormat: 20 bytes
        if (buf.length - offset < 20) {
          this.pending = buf.subarray(offset);
          break;
        }
        allowed.push(buf.subarray(offset, offset + 20));
        offset += 20;
      } else if (msgType === 2) {
        // SetEncodings: 4 + 4*numEncodings bytes
        if (buf.length - offset < 4) {
          this.pending = buf.subarray(offset);
          break;
        }
        const count = buf.readUInt16BE(offset + 2);
        const total = 4 + count * 4;
        if (buf.length - offset < total) {
          this.pending = buf.subarray(offset);
          break;
        }
        allowed.push(buf.subarray(offset, offset + total));
        offset += total;
      } else if (msgType === 3) {
        // FramebufferUpdateRequest: 10 bytes
        if (buf.length - offset < 10) {
          this.pending = buf.subarray(offset);
          break;
        }
        allowed.push(buf.subarray(offset, offset + 10));
        offset += 10;
      } else if (msgType === 6) {
        // ClientCutText: 8 + length bytes — drop clipboard writes in view-only mode
        if (buf.length - offset < 8) {
          this.pending = buf.subarray(offset);
          break;
        }
        const len = buf.readUInt32BE(offset + 4);
        const total = 8 + len;
        if (buf.length - offset < total) {
          this.pending = buf.subarray(offset);
          break;
        }
        offset += total;
      } else {
        // Unknown extension message (e.g. Fence/ContinuousUpdates/QEMU); forward remainder safely
        allowed.push(buf.subarray(offset));
        break;
      }
    }

    return allowed.length > 0 ? Buffer.concat(allowed) : Buffer.alloc(0);
  }
}

/**
 * Low-latency authenticated WebSocket-to-TCP VNC proxy for noVNC view-only mode (V2).
 */
export class VncProxyManager {
  private readonly activeSockets = new Set<net.Socket>();
  private readonly activeClients = new Set<WebSocket>();

  public getActiveViewerCount(): number {
    return this.activeClients.size;
  }

  public attach(ws: WebSocket, vncHost: string, vncPort: number): void {
    const tcp = net.createConnection({ host: vncHost, port: vncPort });
    tcp.setNoDelay(true);
    this.activeSockets.add(tcp);
    this.activeClients.add(ws);

    const filter = new RfbViewOnlyFilter();
    let serverChunks = 0;
    let tcpPaused = false;
    let resumeTimer: NodeJS.Timeout | null = null;
    const rawWsSock = (ws as unknown as { _socket?: { setNoDelay?: (noDelay?: boolean) => void } })._socket;
    rawWsSock?.setNoDelay?.(true);

    const cleanup = () => {
      if (resumeTimer) {
        clearInterval(resumeTimer);
        resumeTimer = null;
      }
      this.activeSockets.delete(tcp);
      this.activeClients.delete(ws);
      if (!tcp.destroyed) tcp.destroy();
      if (ws.readyState === ws.OPEN || ws.readyState === ws.CONNECTING) {
        ws.close();
      }
    };

    // Backpressure pump: pause upstream VNC TCP reads when WebSocket send buffer backs up on slow networks
    resumeTimer = setInterval(() => {
      if (tcpPaused && !tcp.destroyed && ws.bufferedAmount < 128 * 1024) {
        tcpPaused = false;
        tcp.resume();
      }
    }, 60);

    tcp.on('data', (chunk: Buffer) => {
      serverChunks++;
      // After initial version + security + SecurityResult (typically chunk >= 4 when ServerInit arrives)
      if (serverChunks >= 4 && chunk.length >= 24) {
        filter.markServerInitSeen();
      }
      if (ws.readyState === ws.OPEN) {
        ws.send(chunk, { binary: true });
        if (!tcpPaused && ws.bufferedAmount > 512 * 1024) {
          tcpPaused = true;
          tcp.pause();
        }
      }
    });

    tcp.on('error', cleanup);
    tcp.on('close', cleanup);

    ws.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      if (!tcp.writable) return;
      const raw = Buffer.isBuffer(data)
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data)
          : Buffer.from(data);
      const filtered = filter.filterClientChunk(raw);
      if (filtered.length > 0) {
        tcp.write(filtered);
      }
    });

    ws.on('close', cleanup);
    ws.on('error', cleanup);
  }

  public closeAll(): void {
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    for (const ws of this.activeClients) {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    this.activeClients.clear();
  }
}

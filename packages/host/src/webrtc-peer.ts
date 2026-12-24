import { isPrivateOrTailscaleIp, type WebrtcConfig } from '@steward/shared';
import {
  MediaStreamTrack,
  type RTCIceCandidateInit,
  type RTCIceServer,
  RTCPeerConnection,
  type RTCRtpTransceiver,
  useFIR,
  useH264,
  useNACK,
  usePLI,
  useREMB,
  useTWCC,
} from 'werift';
import { H264RtpFramePacketizer } from './webrtc-rtp.js';

export type WebrtcRouteKind = 'lan' | 'p2p' | 'turn';
export type WebrtcPeerState = 'connecting' | 'connected' | 'failed' | 'closed';

export interface BrowserIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export function buildBrowserIceServers(cfg: WebrtcConfig): BrowserIceServer[] {
  const servers: BrowserIceServer[] = [];
  const stuns = (cfg.stunUrls ?? []).map((u) => u.trim()).filter(Boolean);
  if (stuns.length > 0) {
    servers.push({ urls: stuns });
  }
  const turns = (cfg.turnUrls ?? []).map((u) => u.trim()).filter(Boolean);
  if (turns.length > 0) {
    servers.push({
      urls: turns,
      ...(cfg.turnUsername ? { username: cfg.turnUsername } : {}),
      ...(cfg.turnCredential ? { credential: cfg.turnCredential } : {}),
    });
  }
  return servers;
}

function toWeriftIceServers(cfg: WebrtcConfig): RTCIceServer[] {
  const out: RTCIceServer[] = [];
  for (const url of cfg.stunUrls ?? []) {
    const trimmed = url.trim();
    if (trimmed) out.push({ urls: trimmed });
  }
  for (const url of cfg.turnUrls ?? []) {
    const trimmed = url.trim();
    if (!trimmed) continue;
    out.push({
      urls: trimmed,
      ...(cfg.turnUsername ? { username: cfg.turnUsername } : {}),
      ...(cfg.turnCredential ? { credential: cfg.turnCredential } : {}),
    });
  }
  return out;
}

export interface WebrtcStreamPeerOptions {
  webrtcConfig: WebrtcConfig;
  includeLoopbackCandidate?: boolean;
  onIceCandidate: (candidate: RTCIceCandidateInit) => void;
  onStateChange: (state: WebrtcPeerState, routeKind?: WebrtcRouteKind) => void;
  onKeyframeRequest: () => void;
}

export class WebrtcStreamPeer {
  private readonly pc: RTCPeerConnection;
  private readonly track: MediaStreamTrack<'video'>;
  private readonly transceiver: RTCRtpTransceiver;
  private readonly packetizer: H264RtpFramePacketizer;
  private readonly browserIceServers: BrowserIceServer[];
  private readonly onIceCandidateCb: (candidate: RTCIceCandidateInit) => void;
  private readonly onStateChangeCb: (state: WebrtcPeerState, routeKind?: WebrtcRouteKind) => void;
  private readonly onKeyframeRequestCb: () => void;

  private state: WebrtcPeerState = 'connecting';
  private routeKind: WebrtcRouteKind | undefined;
  private negotiatedH264Profile: 'baseline' | 'main' = 'main';
  private pliDelta = 0;
  private lastKeyframeNotifiedAt = 0;
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private hasRemoteDescription = false;
  private closed = false;

  constructor(options: WebrtcStreamPeerOptions) {
    this.browserIceServers = buildBrowserIceServers(options.webrtcConfig);
    this.onIceCandidateCb = options.onIceCandidate;
    this.onStateChangeCb = options.onStateChange;
    this.onKeyframeRequestCb = options.onKeyframeRequest;

    const feedback = [useNACK(), usePLI(), useFIR(), useREMB(), useTWCC()];
    this.pc = new RTCPeerConnection({
      iceServers: toWeriftIceServers(options.webrtcConfig),
      iceUseDefaultStunServer: false,
      iceGatheringCompletion: 'standard',
      iceAdditionalHostAddresses: options.includeLoopbackCandidate !== false ? ['127.0.0.1'] : undefined,
      codecs: {
        video: [
          useH264({
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=4d001f',
            rtcpFeedback: feedback,
          }),
          useH264({
            parameters: 'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f',
            rtcpFeedback: feedback,
          }),
        ],
      },
    });

    this.track = new MediaStreamTrack({ kind: 'video' });
    this.transceiver = this.pc.addTransceiver(this.track, { direction: 'sendonly' });
    this.packetizer = new H264RtpFramePacketizer({
      ssrc: this.transceiver.sender.ssrc,
      payloadType: 96,
    });

    this.pc.onIceCandidate.subscribe((cand) => {
      if (this.closed || !cand) return;
      const json = typeof cand.toJSON === 'function' ? cand.toJSON() : {
        candidate: cand.candidate,
        sdpMid: cand.sdpMid ?? '0',
        sdpMLineIndex: cand.sdpMLineIndex ?? 0,
      };
      if (json.candidate) {
        this.onIceCandidateCb(json);
      }
    });

    this.transceiver.sender.onKeyFrameRequest.subscribe(() => {
      if (this.closed) return;
      this.pliDelta += 1;
      const now = Date.now();
      if (now - this.lastKeyframeNotifiedAt >= 250) {
        this.lastKeyframeNotifiedAt = now;
        this.onKeyframeRequestCb();
      }
    });

    const evaluateState = () => {
      if (this.closed) return;
      const conn = this.pc.connectionState;
      const ice = this.pc.iceConnectionState;

      if (conn === 'failed' || ice === 'failed') {
        if (this.state !== 'failed' && this.state !== 'closed') {
          this.state = 'failed';
          this.onStateChangeCb('failed', this.routeKind);
        }
      } else if (conn === 'closed' || ice === 'closed') {
        if (this.state !== 'closed') {
          this.state = 'closed';
          this.onStateChangeCb('closed', this.routeKind);
        }
      } else if (conn === 'connected' && this.state === 'connecting') {
        // ICE alone is insufficient. Wait for DTLS-SRTP before sending media.
        this.routeKind = this.detectRouteKind();
        this.state = 'connected';
        this.onStateChangeCb('connected', this.routeKind);
      }
    };

    this.pc.connectionStateChange.subscribe(evaluateState);
    this.pc.iceConnectionStateChange.subscribe(evaluateState);
  }

  private detectRouteKind(): WebrtcRouteKind {
    for (const transport of this.pc.iceTransports) {
      const pair = transport.getSelectedCandidatePair();
      if (!pair) continue;
      if (pair.local.type === 'relay' || pair.remote.type === 'relay') {
        return 'turn';
      }
      const remoteAddr = pair.remote.address ?? undefined;
      if (
        (pair.local.type === 'host' && pair.remote.type === 'host') ||
        (remoteAddr && isPrivateOrTailscaleIp(remoteAddr))
      ) {
        return 'lan';
      }
      return 'p2p';
    }
    return 'p2p';
  }

  public getState(): WebrtcPeerState {
    return this.state;
  }

  public getRouteKind(): WebrtcRouteKind | undefined {
    return this.routeKind;
  }

  public getNegotiatedProfile(): 'baseline' | 'main' {
    return this.negotiatedH264Profile;
  }

  public consumePliDelta(): number {
    const count = this.pliDelta;
    this.pliDelta = 0;
    return count;
  }

  public async createOffer(): Promise<{ sdp: string; iceServers: BrowserIceServer[] }> {
    const offer = await this.pc.createOffer();
    await this.pc.setLocalDescription(offer);
    return {
      sdp: this.pc.localDescription?.sdp ?? offer.sdp,
      iceServers: this.browserIceServers,
    };
  }

  public async applyAnswer(sdp: string): Promise<void> {
    if (this.closed || !sdp.trim()) return;
    await this.pc.setRemoteDescription({ type: 'answer', sdp });
    this.hasRemoteDescription = true;

    const negotiated = this.transceiver.sender.codec;
    if (negotiated && typeof negotiated.payloadType === 'number') {
      this.packetizer.setPayloadType(negotiated.payloadType);
      const params = (negotiated.parameters ?? '').toLowerCase();
      if (params.includes('42e0') || params.includes('4200') || params.includes('42c0')) {
        this.negotiatedH264Profile = 'baseline';
      } else {
        this.negotiatedH264Profile = 'main';
      }
    }

    if (this.pendingRemoteCandidates.length > 0) {
      const queued = this.pendingRemoteCandidates.splice(0);
      for (const cand of queued) {
        await this.pc.addIceCandidate(cand).catch(() => undefined);
      }
    }
  }

  public async addIceCandidate(candidate: RTCIceCandidateInit | null | undefined): Promise<void> {
    if (this.closed) return;
    if (!candidate || !candidate.candidate) {
      if (this.hasRemoteDescription) {
        await this.pc.addIceCandidate(null).catch(() => undefined);
      }
      return;
    }
    if (!this.hasRemoteDescription) {
      if (this.pendingRemoteCandidates.length < 64) {
        this.pendingRemoteCandidates.push(candidate);
      }
      return;
    }
    await this.pc.addIceCandidate(candidate).catch(() => undefined);
  }

  public updateAvcC(avcC: Buffer): void {
    this.packetizer.updateAvcC(avcC);
  }

  public sendFrame(avccPayload: Buffer, isKeyframe: boolean, tsMs: number): number {
    if (this.closed || this.state !== 'connected' || this.track.readyState !== 'live') {
      return 0;
    }
    const packets = this.packetizer.packetizeAccessUnit(avccPayload, isKeyframe, tsMs);
    let bytesSent = 0;
    for (const pkt of packets) {
      bytesSent += pkt.payload.length + 12;
      try {
        this.track.writeRtp(pkt);
      } catch {
        // ignore transient SRTP send error during teardown
      }
    }
    return bytesSent;
  }

  public async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.state = 'closed';
    this.pendingRemoteCandidates = [];
    try {
      this.track.stop();
    } catch {
      // ignore
    }
    try {
      await this.pc.close();
    } catch {
      // ignore
    }
  }
}

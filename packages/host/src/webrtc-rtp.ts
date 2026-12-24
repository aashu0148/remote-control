import crypto from 'node:crypto';
import { RtpHeader, RtpPacket } from 'werift';

export const DEFAULT_RTP_MAX_PAYLOAD = 1180;
const H264_CLOCK_RATE_KHZ = 90;

export const H264_NALU_TYPE = {
  NON_IDR_SLICE: 1,
  IDR_SLICE: 5,
  SEI: 6,
  SPS: 7,
  PPS: 8,
  AUD: 9,
  STAP_A: 24,
  FU_A: 28,
} as const;

export interface ParsedAvcCRecord {
  naluLengthSize: number;
  profileIdc?: number;
  compat?: number;
  levelIdc?: number;
  sps: Buffer[];
  pps: Buffer[];
}

export function parseAvcCSpsPps(avcC: Buffer): ParsedAvcCRecord {
  if (!Buffer.isBuffer(avcC) || avcC.length < 7 || avcC[0] !== 1) {
    return { naluLengthSize: 4, sps: [], pps: [] };
  }

  const profileIdc = avcC[1];
  const compat = avcC[2];
  const levelIdc = avcC[3];
  const naluLengthSize = ((avcC[4] & 0x03) + 1) || 4;
  const numSps = avcC[5] & 0x1f;

  const sps: Buffer[] = [];
  const pps: Buffer[] = [];
  let offset = 6;

  for (let i = 0; i < numSps; i++) {
    if (offset + 2 > avcC.length) {
      return { naluLengthSize, profileIdc, compat, levelIdc, sps: [], pps: [] };
    }
    const len = avcC.readUInt16BE(offset);
    offset += 2;
    if (len <= 0 || offset + len > avcC.length) {
      return { naluLengthSize, profileIdc, compat, levelIdc, sps: [], pps: [] };
    }
    sps.push(Buffer.from(avcC.subarray(offset, offset + len)));
    offset += len;
  }

  if (offset + 1 > avcC.length) {
    return { naluLengthSize, profileIdc, compat, levelIdc, sps, pps: [] };
  }
  const numPps = avcC[offset];
  offset += 1;

  for (let i = 0; i < numPps; i++) {
    if (offset + 2 > avcC.length) {
      return { naluLengthSize, profileIdc, compat, levelIdc, sps, pps: [] };
    }
    const len = avcC.readUInt16BE(offset);
    offset += 2;
    if (len <= 0 || offset + len > avcC.length) {
      return { naluLengthSize, profileIdc, compat, levelIdc, sps, pps: [] };
    }
    pps.push(Buffer.from(avcC.subarray(offset, offset + len)));
    offset += len;
  }

  return { naluLengthSize, profileIdc, compat, levelIdc, sps, pps };
}

/** Length prefixes are big-endian and excluded from the returned NAL units. */
export function splitAvccNalus(avccPayload: Buffer, naluLengthSize = 4): Buffer[] {
  if (!Buffer.isBuffer(avccPayload) || avccPayload.length <= naluLengthSize) {
    return [];
  }
  const step = naluLengthSize === 1 || naluLengthSize === 2 || naluLengthSize === 4 ? naluLengthSize : 4;
  const nalus: Buffer[] = [];
  let offset = 0;

  while (offset + step <= avccPayload.length) {
    let len = 0;
    if (step === 4) {
      len = avccPayload.readUInt32BE(offset);
    } else if (step === 2) {
      len = avccPayload.readUInt16BE(offset);
    } else {
      len = avccPayload[offset];
    }
    offset += step;
    if (len === 0) continue;
    if (len < 0 || len > 16 * 1024 * 1024 || offset + len > avccPayload.length) {
      break;
    }
    nalus.push(avccPayload.subarray(offset, offset + len));
    offset += len;
  }

  return nalus;
}

export interface H264RtpFramePacketizerOptions {
  payloadType?: number;
  ssrc?: number;
  maxPayloadSize?: number;
  initialSeq?: number;
}

/** RFC 6184 mode 1 requires the marker bit only on the final packet of an access unit. */
export class H264RtpFramePacketizer {
  private payloadType: number;
  private readonly ssrc: number;
  private readonly maxPayloadSize: number;
  private sequenceNumber: number;
  private naluLengthSize = 4;
  private cachedSps: Buffer[] = [];
  private cachedPps: Buffer[] = [];

  constructor(options: H264RtpFramePacketizerOptions = {}) {
    this.payloadType = options.payloadType ?? 96;
    this.ssrc = (options.ssrc ?? crypto.randomBytes(4).readUInt32BE(0)) >>> 0;
    this.maxPayloadSize = Math.max(256, Math.min(1400, options.maxPayloadSize ?? DEFAULT_RTP_MAX_PAYLOAD));
    this.sequenceNumber = (options.initialSeq ?? crypto.randomBytes(2).readUInt16BE(0)) & 0xffff;
  }

  public setPayloadType(pt: number): void {
    if (Number.isInteger(pt) && pt >= 0 && pt <= 127) {
      this.payloadType = pt;
    }
  }

  public getPayloadType(): number {
    return this.payloadType;
  }

  public getSsrc(): number {
    return this.ssrc;
  }

  public hasParameterSets(): boolean {
    return this.cachedSps.length > 0 && this.cachedPps.length > 0;
  }

  public updateAvcC(avcC: Buffer): void {
    const parsed = parseAvcCSpsPps(avcC);
    if (parsed.sps.length > 0) {
      this.cachedSps = parsed.sps;
    }
    if (parsed.pps.length > 0) {
      this.cachedPps = parsed.pps;
    }
    this.naluLengthSize = parsed.naluLengthSize;
  }

  public packetizeAccessUnit(avccPayload: Buffer, isKeyframe: boolean, tsMs: number): RtpPacket[] {
    const rawNalus = splitAvccNalus(avccPayload, this.naluLengthSize);
    if (rawNalus.length === 0) return [];

    let hasInBandSps = false;
    let hasInBandPps = false;
    let hasIdr = isKeyframe;
    const filteredNalus: Buffer[] = [];

    for (const nalu of rawNalus) {
      if (nalu.length < 1) continue;
      const naluType = nalu[0] & 0x1f;
      if (naluType === H264_NALU_TYPE.AUD) {
        continue;
      }
      if (naluType === H264_NALU_TYPE.SPS) {
        hasInBandSps = true;
        this.cachedSps = [Buffer.from(nalu)];
      } else if (naluType === H264_NALU_TYPE.PPS) {
        hasInBandPps = true;
        this.cachedPps = [Buffer.from(nalu)];
      } else if (naluType === H264_NALU_TYPE.IDR_SLICE) {
        hasIdr = true;
      }
      filteredNalus.push(nalu);
    }

    if (filteredNalus.length === 0) return [];

    const orderedNalus: Buffer[] = [];
    if (hasIdr) {
      if (!hasInBandSps && this.cachedSps.length > 0) {
        orderedNalus.push(...this.cachedSps);
      }
      if (!hasInBandPps && this.cachedPps.length > 0) {
        orderedNalus.push(...this.cachedPps);
      }
    }
    orderedNalus.push(...filteredNalus);

    const payloads: Buffer[] = [];
    for (const nalu of orderedNalus) {
      if (nalu.length <= this.maxPayloadSize) {
        payloads.push(Buffer.from(nalu));
        continue;
      }
      if (nalu.length < 2) {
        continue;
      }
      // RFC 6184 Section 5.8 Fragmentation Unit (FU-A)
      const nalHeader = nalu[0];
      const fuIndicator = (nalHeader & 0xe0) | H264_NALU_TYPE.FU_A;
      const nalType = nalHeader & 0x1f;
      const body = nalu.subarray(1);
      const maxChunk = this.maxPayloadSize - 2;

      let pos = 0;
      while (pos < body.length) {
        const end = Math.min(body.length, pos + maxChunk);
        const isStart = pos === 0;
        const isEnd = end === body.length;
        const fuHeader = (isStart ? 0x80 : 0x00) | (isEnd ? 0x40 : 0x00) | nalType;

        const pktBuf = Buffer.allocUnsafe(2 + (end - pos));
        pktBuf[0] = fuIndicator;
        pktBuf[1] = fuHeader;
        body.copy(pktBuf, 2, pos, end);
        payloads.push(pktBuf);
        pos = end;
      }
    }

    if (payloads.length === 0) return [];

    const rtpTimestamp = (Math.round(Math.max(0, tsMs) * H264_CLOCK_RATE_KHZ) >>> 0);
    const packets: RtpPacket[] = [];

    for (let i = 0; i < payloads.length; i++) {
      const isLast = i === payloads.length - 1;
      const seq = this.sequenceNumber;
      this.sequenceNumber = (this.sequenceNumber + 1) & 0xffff;

      const header = new RtpHeader({
        version: 2,
        padding: false,
        paddingSize: 0,
        extension: false,
        marker: isLast,
        payloadType: this.payloadType,
        sequenceNumber: seq,
        timestamp: rtpTimestamp,
        ssrc: this.ssrc,
        csrc: [],
      });
      packets.push(new RtpPacket(header, payloads[i]));
    }

    return packets;
  }
}

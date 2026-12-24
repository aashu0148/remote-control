import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RTP_MAX_PAYLOAD,
  H264_NALU_TYPE,
  H264RtpFramePacketizer,
  parseAvcCSpsPps,
  splitAvccNalus,
} from '../packages/host/src/webrtc-rtp.js';
import { buildAvcCRecord } from '../packages/host/src/screen-stream.js';

function wrapAvcc(nalus: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const n of nalus) {
    const len = Buffer.allocUnsafe(4);
    len.writeUInt32BE(n.length, 0);
    parts.push(len, n);
  }
  return Buffer.concat(parts);
}

describe('RFC 6184 H.264 WebRTC RTP Packetizer (webrtc-rtp.ts)', () => {
  it('parses valid avcC SPS/PPS records and safely handles truncated buffers', () => {
    const sps = Buffer.from([0x67, 0x4d, 0x00, 0x1f, 0x96, 0x54, 0x05, 0x01]);
    const pps = Buffer.from([0x68, 0xee, 0x3c, 0x80]);
    const avcC = buildAvcCRecord(sps, pps)!;
    expect(avcC).not.toBeNull();

    const parsed = parseAvcCSpsPps(avcC);
    expect(parsed.naluLengthSize).toBe(4);
    expect(parsed.profileIdc).toBe(0x4d);
    expect(parsed.levelIdc).toBe(0x1f);
    expect(parsed.sps).toHaveLength(1);
    expect(parsed.pps).toHaveLength(1);
    expect(parsed.sps[0].equals(sps)).toBe(true);
    expect(parsed.pps[0].equals(pps)).toBe(true);

    expect(parseAvcCSpsPps(Buffer.from([1, 2, 3])).sps).toHaveLength(0);
    expect(parseAvcCSpsPps(avcC.subarray(0, 8)).sps).toHaveLength(0);
  });

  it('splits multi-NALU AVCC buffers cleanly and ignores corrupt trailing bytes', () => {
    const n1 = Buffer.from([0x06, 0x05, 0x01]);
    const n2 = Buffer.from([0x41, 0x9a, 0x22, 0x33, 0x44]);
    const avcc = wrapAvcc([n1, n2]);

    const split = splitAvccNalus(avcc);
    expect(split).toHaveLength(2);
    expect(split[0].equals(n1)).toBe(true);
    expect(split[1].equals(n2)).toBe(true);

    const corruptTail = Buffer.concat([avcc, Buffer.from([0x00, 0x00, 0x10, 0x00, 0xaa])]);
    const splitSafe = splitAvccNalus(corruptTail);
    expect(splitSafe).toHaveLength(2);
  });

  it('prepends in-band SPS + PPS before IDR keyframes, fragments large slices via FU-A, and wraps 16-bit seq', () => {
    const sps = Buffer.from([0x67, 0x42, 0xe0, 0x1f, 0xaa, 0xbb]);
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80]);
    const avcC = buildAvcCRecord(sps, pps)!;

    const packetizer = new H264RtpFramePacketizer({
      payloadType: 102,
      ssrc: 0xdeadbeef,
      maxPayloadSize: DEFAULT_RTP_MAX_PAYLOAD,
      initialSeq: 65534,
    });
    packetizer.updateAvcC(avcC);
    expect(packetizer.hasParameterSets()).toBe(true);

    const aud = Buffer.from([0x09, 0x10]);
    const idrBody = Buffer.allocUnsafe(3999);
    for (let i = 0; i < idrBody.length; i++) idrBody[i] = (i * 31) & 0xff;
    const idrNalu = Buffer.concat([Buffer.from([0x65]), idrBody]);

    const pkts = packetizer.packetizeAccessUnit(wrapAvcc([aud, idrNalu]), true, 250);
    // Expected packets: 1 SPS + 1 PPS + ceil(3999 / (1180 - 2)) = 2 + 4 = 6 packets
    expect(pkts).toHaveLength(6);

    // 90 kHz timestamp: 250 ms * 90 = 22500
    for (let i = 0; i < pkts.length; i++) {
      expect(pkts[i].header.payloadType).toBe(102);
      expect(pkts[i].header.ssrc).toBe(0xdeadbeef);
      expect(pkts[i].header.timestamp).toBe(22_500);
      expect(pkts[i].payload.length).toBeLessThanOrEqual(DEFAULT_RTP_MAX_PAYLOAD);
      expect(pkts[i].header.marker).toBe(i === pkts.length - 1);
    }

    expect(pkts.map((p) => p.header.sequenceNumber)).toEqual([65534, 65535, 0, 1, 2, 3]);

    expect(pkts[0].payload.equals(sps)).toBe(true);
    expect(pkts[1].payload.equals(pps)).toBe(true);

    const fuFragments = pkts.slice(2);
    const reassembledChunks: Buffer[] = [];
    fuFragments.forEach((p, idx) => {
      const fuIndicator = p.payload[0];
      const fuHeader = p.payload[1];
      expect(fuIndicator & 0x1f).toBe(H264_NALU_TYPE.FU_A);
      expect(fuIndicator & 0xe0).toBe(0x60);
      const isStart = (fuHeader & 0x80) !== 0;
      const isEnd = (fuHeader & 0x40) !== 0;
      expect(isStart).toBe(idx === 0);
      expect(isEnd).toBe(idx === fuFragments.length - 1);
      expect(fuHeader & 0x1f).toBe(H264_NALU_TYPE.IDR_SLICE);
      if (isStart) {
        const reconstructedHeader = (fuIndicator & 0xe0) | (fuHeader & 0x1f);
        reassembledChunks.push(Buffer.from([reconstructedHeader]));
      }
      reassembledChunks.push(p.payload.subarray(2));
    });
    expect(Buffer.concat(reassembledChunks).equals(idrNalu)).toBe(true);

    const pSlice = Buffer.from([0x41, 0x11, 0x22, 0x33]);
    const deltaPkts = packetizer.packetizeAccessUnit(wrapAvcc([pSlice]), false, 300);
    expect(deltaPkts).toHaveLength(1);
    expect(deltaPkts[0].payload.equals(pSlice)).toBe(true);
    expect(deltaPkts[0].header.marker).toBe(true);
    expect(deltaPkts[0].header.timestamp).toBe(27_000);
  });
});

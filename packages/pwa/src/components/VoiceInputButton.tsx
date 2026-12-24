import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Loader2, Mic, X } from 'lucide-react';
import { api } from '../api';

export type VoiceRecorderState = 'idle' | 'recording' | 'transcribing';

export const TARGET_SAMPLE_RATE = 16000;
export const CHUNK_SAMPLES = 3200; // 200ms @ 16kHz = 6.4 KB per binary WS frame

function writeAscii(view: DataView, offset: number, str: string): void {
  for (let i = 0; i < str.length; i++) {
    view.setUint8(offset + i, str.charCodeAt(i));
  }
}

/**
 * Wraps raw 16kHz mono Int16 LE PCM chunks into a valid WAV Blob (used only
 * if WebSocket streaming drops mid-recording and we fall back to HTTP POST).
 */
export function wrapInt16ChunksAsWav(chunks: Uint8Array[]): Blob {
  let totalBytes = 0;
  for (const c of chunks) totalBytes += c.byteLength;
  const header = new ArrayBuffer(44);
  const view = new DataView(header);
  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + totalBytes, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, totalBytes, true);
  const parts: BlobPart[] = [header, ...chunks.map((c) => new Uint8Array(c))];
  return new Blob(parts, { type: 'audio/wav' });
}

/**
 * Downsamples a Float32 frame from `srcRate` to 16kHz Int16 LE using a continuous
 * phase accumulator so chunks stitch seamlessly with zero clicks or drift.
 */
export function downsampleFloatToInt16(
  input: Float32Array,
  srcRate: number,
  phaseRef: { phase: number },
): Int16Array {
  const ratio = srcRate / TARGET_SAMPLE_RATE;
  const outEstimate = Math.ceil(input.length / ratio) + 1;
  const out = new Int16Array(outEstimate);
  let outIdx = 0;
  let pos = phaseRef.phase;

  while (pos < input.length) {
    const idx0 = Math.floor(pos);
    const idx1 = Math.min(input.length - 1, idx0 + 1);
    const frac = pos - idx0;
    const sample = input[idx0] * (1 - frac) + input[idx1] * frac;
    const clamped = Math.max(-1, Math.min(1, sample));
    out[outIdx++] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff);
    pos += ratio;
  }

  phaseRef.phase = pos - input.length;
  return out.subarray(0, outIdx);
}

export const WORKLET_SOURCE = `
class StewardPcmProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phase = 0;
    this.ratio = sampleRate / 16000;
    this.buf = new Int16Array(3200);
    this.offset = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush' && this.offset > 0) {
        const out = this.buf.slice(0, this.offset);
        this.offset = 0;
        this.port.postMessage(out.buffer, [out.buffer]);
      }
      if (e.data === 'flush') this.port.postMessage('flushed');
    };
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    let pos = this.phase;
    const ratio = this.ratio;
    const len = input.length;
    while (pos < len) {
      const idx0 = Math.floor(pos);
      const idx1 = idx0 + 1 < len ? idx0 + 1 : len - 1;
      const frac = pos - idx0;
      const sample = input[idx0] * (1 - frac) + input[idx1] * frac;
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      this.buf[this.offset++] = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
      if (this.offset >= this.buf.length) {
        const out = this.buf.slice(0, this.offset);
        this.offset = 0;
        this.port.postMessage(out.buffer, [out.buffer]);
      }
      pos += ratio;
    }
    this.phase = pos - len;
    return true;
  }
}
registerProcessor('steward-pcm-processor', StewardPcmProcessor);
`;

export const VOICE_BAR_COUNT = 7;
export const SPEECH_RMS_THRESHOLD = 0.018;
const IDLE_WAVEFORM_BARS: number[] = Array.from({ length: VOICE_BAR_COUNT }, () => 0.12);
const BAR_WEIGHTS = [0.55, 0.78, 0.94, 1.0, 0.94, 0.78, 0.55];

export function formatVoiceDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function computeAudioRms(samples: ArrayLike<number>): number {
  const len = samples.length;
  if (len === 0) return 0;
  let sumSq = 0;
  for (let i = 0; i < len; i++) {
    const s = samples[i];
    sumSq += s * s;
  }
  return Math.sqrt(sumSq / len);
}

/**
 * Maps live microphone RMS + optional frequency bins into normalized waveform bar heights [0.12..1].
 * Settles cleanly to flat low resting bars during silence and dances responsively while speaking.
 */
export function computeVoiceWaveformBars(
  rms: number,
  freqBins: ArrayLike<number> | null,
  tick: number,
  barCount = VOICE_BAR_COUNT,
): { level: number; isSpeaking: boolean; bars: number[] } {
  const isSpeaking = rms >= SPEECH_RMS_THRESHOLD;
  if (!isSpeaking) {
    return {
      level: 0,
      isSpeaking: false,
      bars: Array.from({ length: barCount }, () => 0.12),
    };
  }

  const normalized = Math.min(1, Math.max(0.18, Math.pow((rms - SPEECH_RMS_THRESHOLD) / 0.13, 0.58)));
  const bars: number[] = [];
  const binLen = freqBins ? freqBins.length : 0;

  for (let i = 0; i < barCount; i++) {
    const weight = BAR_WEIGHTS[i % BAR_WEIGHTS.length] ?? 0.8;
    let bandEnergy = normalized;
    if (freqBins && binLen > 0) {
      // Sample voice-relevant lower-mid bins (roughly ~150Hz–3500Hz)
      const startBin = Math.min(binLen - 1, 2 + Math.floor((i / barCount) * Math.min(28, binLen - 2)));
      const endBin = Math.min(binLen, startBin + 3);
      let avg = 0;
      for (let b = startBin; b < endBin; b++) {
        avg += freqBins[b] / 255;
      }
      avg /= Math.max(1, endBin - startBin);
      bandEnergy = normalized * 0.55 + avg * 0.65;
    }
    const dance = 0.72 + 0.28 * Math.sin(tick * 0.52 + i * 1.35);
    const height = Math.min(1, Math.max(0.2, bandEnergy * weight * dance));
    bars.push(height);
  }

  return { level: normalized, isSpeaking: true, bars };
}

export function isVoiceStopCommand(text: string): boolean {
  return /^[\s.,!?]*(?:(?:please|wait|hold\s+on)[\s,]+)?(?:stop|cancel|halt|abort|pause|stop\s+steward|stop\s+it|cancel\s+that|stop\s+now|stop\s+right\s+now)[\s.,!?]*$/i.test(
    text,
  );
}

export interface UseVoiceInputOptions {
  enabled: boolean;
  onTranscript: (text: string) => void;
  onPartialTranscript?: (text: string) => void;
  autoFinishOnSilence?: boolean;
  onError?: (message: string) => void;
}

export function useVoiceInput({
  enabled,
  onTranscript,
  onPartialTranscript,
  autoFinishOnSilence = false,
  onError,
}: UseVoiceInputOptions) {
  const [state, setState] = useState<VoiceRecorderState>('idle');
  const [elapsedSec, setElapsedSec] = useState(0);
  const [partialText, setPartialText] = useState('');
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [waveformBars, setWaveformBars] = useState<number[]>(IDLE_WAVEFORM_BARS);

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const meterRafRef = useRef<number | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const scriptNodeRef = useRef<ScriptProcessorNode | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const timerRef = useRef<number | null>(null);

  const preOpenQueueRef = useRef<Uint8Array[]>([]);
  const allPcmChunksRef = useRef<Uint8Array[]>([]);
  const pendingInt16Ref = useRef<Int16Array>(new Int16Array(CHUNK_SAMPLES));
  const pendingInt16OffsetRef = useRef(0);
  const cancelledRef = useRef(false);
  const finishedRef = useRef(false);
  const wsFailedRef = useRef(false);
  const stopRecordingRef = useRef<() => void>(() => undefined);
  const onTranscriptRef = useRef(onTranscript);
  onTranscriptRef.current = onTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onPartialRef = useRef(onPartialTranscript);
  onPartialRef.current = onPartialTranscript;
  const autoFinishRef = useRef(autoFinishOnSilence);
  autoFinishRef.current = autoFinishOnSilence;

  const stopAudioCapture = useCallback(() => {
    if (meterRafRef.current !== null) {
      window.cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = null;
    }
    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // ignore
      }
      analyserRef.current = null;
    }
    setIsSpeaking(false);
    setAudioLevel(0);
    setWaveformBars(IDLE_WAVEFORM_BARS);
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.onmessage = null;
        workletNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      workletNodeRef.current = null;
    }
    if (workletUrlRef.current) {
      URL.revokeObjectURL(workletUrlRef.current);
      workletUrlRef.current = null;
    }
    if (scriptNodeRef.current) {
      try {
        scriptNodeRef.current.onaudioprocess = null;
        scriptNodeRef.current.disconnect();
      } catch {
        // ignore
      }
      scriptNodeRef.current = null;
    }
    if (audioCtxRef.current) {
      const ctx = audioCtxRef.current;
      audioCtxRef.current = null;
      void ctx.close().catch(() => undefined);
    }
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }
  }, []);

  const closeSocket = useCallback(() => {
    if (wsRef.current) {
      const ws = wsRef.current;
      wsRef.current = null;
      try {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // ignore
      }
    }
  }, []);

  const resetAll = useCallback(() => {
    stopAudioCapture();
    closeSocket();
    preOpenQueueRef.current = [];
    allPcmChunksRef.current = [];
    pendingInt16OffsetRef.current = 0;
    setState('idle');
    setElapsedSec(0);
    setPartialText('');
  }, [closeSocket, stopAudioCapture]);

  useEffect(() => {
    return () => {
      cancelledRef.current = true;
      stopAudioCapture();
      closeSocket();
    };
  }, [closeSocket, stopAudioCapture]);

  const sendPcmBytes = useCallback((bytes: Uint8Array) => {
    if (bytes.byteLength === 0 || cancelledRef.current) return;
    // Keep a local copy for seamless HTTP fallback if the WS drops
    allPcmChunksRef.current.push(bytes);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(bytes);
    } else if (!wsFailedRef.current) {
      preOpenQueueRef.current.push(bytes);
    }
  }, []);

  const fallbackTranscribeHttp = useCallback(async () => {
    const chunks = allPcmChunksRef.current;
    allPcmChunksRef.current = [];
    if (chunks.length === 0) {
      setState('idle');
      setElapsedSec(0);
      setPartialText('');
      return;
    }
    try {
      const wavBlob = wrapInt16ChunksAsWav(chunks);
      const res = await api.transcribeAudio(wavBlob, 'audio/wav');
      const text = res.text.trim();
      if (text) {
        onTranscriptRef.current(text);
      } else {
        onErrorRef.current?.('No speech detected. Try speaking a bit closer to the mic.');
      }
    } catch (err) {
      onErrorRef.current?.(err instanceof Error ? err.message : 'Transcription failed');
    } finally {
      setState('idle');
      setElapsedSec(0);
      setPartialText('');
    }
  }, []);

  const startRecording = useCallback(async () => {
    if (!enabled || state !== 'idle') return;
    if (!navigator.mediaDevices?.getUserMedia) {
      onErrorRef.current?.('Voice recording requires HTTPS and microphone support in your mobile browser.');
      return;
    }

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      onErrorRef.current?.('This mobile browser does not support Web Audio microphone capture.');
      return;
    }

    cancelledRef.current = false;
    finishedRef.current = false;
    wsFailedRef.current = false;
    preOpenQueueRef.current = [];
    allPcmChunksRef.current = [];
    pendingInt16OffsetRef.current = 0;
    setPartialText('');

    // Create AudioContext synchronously inside tap gesture so iOS Safari unlocks audio
    const ctx = new AudioCtx();
    audioCtxRef.current = ctx;

    // Open streaming WebSocket immediately in parallel with mic permission so Mac pre-warms immediately
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/stt`);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;

    ws.onopen = () => {
      if (cancelledRef.current) {
        try {
          ws.send(JSON.stringify({ type: 'cancel' }));
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      for (const chunk of preOpenQueueRef.current) {
        ws.send(chunk);
      }
      preOpenQueueRef.current = [];
      if (finishedRef.current) {
        ws.send(JSON.stringify({ type: 'finish' }));
      }
    };

    ws.onmessage = (ev) => {
      if (cancelledRef.current) return;
      try {
        const msg = JSON.parse(ev.data as string) as {
          type?: string;
          text?: string;
          error?: string;
        };
        if (msg.type === 'partial' && typeof msg.text === 'string') {
          setPartialText(msg.text);
          onPartialRef.current?.(msg.text);
        } else if (msg.type === 'final') {
          const finalText = (msg.text ?? '').trim();
          closeSocket();
          allPcmChunksRef.current = [];
          setState('idle');
          setElapsedSec(0);
          setPartialText('');
          if (finalText) {
            onTranscriptRef.current(finalText);
          } else {
            onErrorRef.current?.('No speech detected. Try speaking a bit closer to the mic.');
          }
        } else if (msg.type === 'error') {
          wsFailedRef.current = true;
          closeSocket();
          if (finishedRef.current) {
            void fallbackTranscribeHttp();
          } else {
            resetAll();
            onErrorRef.current?.(msg.error || 'Voice streaming failed');
          }
        }
      } catch {
        // ignore non-JSON frames
      }
    };

    ws.onerror = () => {
      wsFailedRef.current = true;
    };

    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null;
      }
      if (!cancelledRef.current && finishedRef.current && allPcmChunksRef.current.length > 0) {
        // WS dropped before sending 'final' — seamlessly finish over HTTP
        void fallbackTranscribeHttp();
      }
    };

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      if (cancelledRef.current) {
        for (const t of stream.getTracks()) t.stop();
        resetAll();
        return;
      }

      streamRef.current = stream;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.6;
      source.connect(analyser);
      analyserRef.current = analyser;

      const timeBuf = new Float32Array(analyser.fftSize);
      const byteTimeBuf = new Uint8Array(analyser.fftSize);
      const freqBuf = new Uint8Array(analyser.frequencyBinCount);
      let lastMeterUpdate = 0;
      let tick = 0;
      let smoothedRms = 0;
      let speechAccumMs = 0;
      let silenceSinceMs: number | null = null;
      const sampleMeter = (now: number) => {
        if (!analyserRef.current) return;
        if (now - lastMeterUpdate >= 55) {
          const dt = lastMeterUpdate > 0 ? Math.min(200, now - lastMeterUpdate) : 55;
          lastMeterUpdate = now;
          tick += 1;
          let rms = 0;
          if (typeof analyser.getFloatTimeDomainData === 'function') {
            analyser.getFloatTimeDomainData(timeBuf);
            rms = computeAudioRms(timeBuf);
          } else {
            analyser.getByteTimeDomainData(byteTimeBuf);
            let sumSq = 0;
            for (let i = 0; i < byteTimeBuf.length; i++) {
              const s = (byteTimeBuf[i] - 128) / 128;
              sumSq += s * s;
            }
            rms = Math.sqrt(sumSq / byteTimeBuf.length);
          }
          // Fast attack, smooth decay so speech pops instantly and silence settles cleanly
          smoothedRms = rms > smoothedRms ? smoothedRms * 0.25 + rms * 0.75 : smoothedRms * 0.65 + rms * 0.35;
          analyser.getByteFrequencyData(freqBuf);
          const next = computeVoiceWaveformBars(smoothedRms, freqBuf, tick);
          setIsSpeaking(next.isSpeaking);
          setAudioLevel(next.level);
          setWaveformBars(next.bars);

          if (next.isSpeaking) {
            speechAccumMs += dt;
            silenceSinceMs = null;
          } else if (autoFinishRef.current && speechAccumMs >= 350 && !finishedRef.current) {
            if (silenceSinceMs === null) {
              silenceSinceMs = now;
            } else if (now - silenceSinceMs >= 1150) {
              silenceSinceMs = null;
              stopRecordingRef.current();
              return;
            }
          }
        }
        meterRafRef.current = window.requestAnimationFrame(sampleMeter);
      };
      meterRafRef.current = window.requestAnimationFrame(sampleMeter);

      const silentGain = ctx.createGain();
      silentGain.gain.value = 0;
      silentGain.connect(ctx.destination);

      let usingWorklet = false;
      if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
        try {
          const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
          const url = URL.createObjectURL(blob);
          workletUrlRef.current = url;
          await ctx.audioWorklet.addModule(url);
          const worklet = new AudioWorkletNode(ctx, 'steward-pcm-processor');
          worklet.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
            if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
              sendPcmBytes(new Uint8Array(ev.data));
            }
          };
          source.connect(worklet);
          worklet.connect(silentGain);
          workletNodeRef.current = worklet;
          usingWorklet = true;
        } catch {
          usingWorklet = false;
        }
      }

      if (!usingWorklet) {
        const phaseRef = { phase: 0 };
        const processor = ctx.createScriptProcessor(4096, 1, 1);
        processor.onaudioprocess = (ev) => {
          const input = ev.inputBuffer.getChannelData(0);
          const int16 = downsampleFloatToInt16(input, ctx.sampleRate, phaseRef);
          let srcOff = 0;
          while (srcOff < int16.length) {
            const dst = pendingInt16Ref.current;
            const space = dst.length - pendingInt16OffsetRef.current;
            const toCopy = Math.min(space, int16.length - srcOff);
            dst.set(int16.subarray(srcOff, srcOff + toCopy), pendingInt16OffsetRef.current);
            pendingInt16OffsetRef.current += toCopy;
            srcOff += toCopy;
            if (pendingInt16OffsetRef.current >= dst.length) {
              const copy = dst.slice(0, dst.length);
              pendingInt16OffsetRef.current = 0;
              sendPcmBytes(new Uint8Array(copy.buffer));
            }
          }
        };
        source.connect(processor);
        processor.connect(silentGain);
        scriptNodeRef.current = processor;
      }

      setElapsedSec(0);
      setState('recording');
      const startedAt = Date.now();
      timerRef.current = window.setInterval(() => {
        const secs = Math.floor((Date.now() - startedAt) / 1000);
        setElapsedSec(secs);
        if (secs >= 180) {
          stopRecordingRef.current();
        }
      }, 250);
    } catch (err) {
      resetAll();
      const msg = err instanceof Error ? err.message : String(err);
      if (/permission|denied|notallowed/i.test(msg)) {
        onErrorRef.current?.('Microphone permission denied. Allow mic access in your browser settings.');
      } else {
        onErrorRef.current?.(msg || 'Could not start microphone recording.');
      }
    }
  }, [closeSocket, enabled, fallbackTranscribeHttp, resetAll, sendPcmBytes, state]);

  const stopRecording = useCallback(() => {
    if (finishedRef.current || state !== 'recording') return;
    finishedRef.current = true;
    setState('transcribing');

    // Flush any remaining buffered samples before closing mic
    if (workletNodeRef.current) {
      try {
        workletNodeRef.current.port.postMessage('flush');
      } catch {
        // ignore
      }
    } else if (pendingInt16OffsetRef.current > 0) {
      const tail = pendingInt16Ref.current.slice(0, pendingInt16OffsetRef.current);
      pendingInt16OffsetRef.current = 0;
      sendPcmBytes(new Uint8Array(tail.buffer));
    }

    // Give AudioWorklet 1 tick (~25ms) to deliver flushed tail bytes, then release mic & finalize
    window.setTimeout(() => {
      stopAudioCapture();
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'finish' }));
      } else if (ws && ws.readyState === WebSocket.CONNECTING) {
        // ws.onopen will flush queued PCM and send finish
      } else {
        void fallbackTranscribeHttp();
      }
    }, 25);
  }, [fallbackTranscribeHttp, sendPcmBytes, state, stopAudioCapture]);

  stopRecordingRef.current = stopRecording;

  const cancelRecording = useCallback(() => {
    cancelledRef.current = true;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'cancel' }));
      } catch {
        // ignore
      }
    }
    resetAll();
  }, [resetAll]);

  return {
    state,
    elapsedSec,
    partialText,
    isSpeaking,
    audioLevel,
    waveformBars,
    startRecording,
    stopRecording,
    cancelRecording,
  };
}

interface VoiceButtonProps {
  voice: ReturnType<typeof useVoiceInput>;
  enabled: boolean;
  disabled?: boolean;
  variant?: 'ghost' | 'bordered';
}

/**
 * Mobile-only 44×44px microphone button. Renders nothing when Voice-to-Text
 * is not active on the Mac host. Tap starts recording; tapping again while
 * recording finishes and inserts the transcript.
 */
export const VoiceMicButton: React.FC<VoiceButtonProps> = ({
  voice,
  enabled,
  disabled = false,
  variant = 'ghost',
}) => {
  if (!enabled) return null;

  const isRecording = voice.state === 'recording';
  const isTranscribing = voice.state === 'transcribing';
  const baseClass = isRecording
    ? 'w-11 h-11 rounded-full bg-emerald-500/15 text-emerald-600 active:bg-emerald-500/25 dark:bg-emerald-500/20 dark:text-emerald-400 dark:active:bg-emerald-500/30 flex items-center justify-center shrink-0 transition active:scale-95'
    : variant === 'bordered'
      ? 'w-11 h-11 rounded-full border bg-[#f5f6f8] border-slate-200/80 active:bg-slate-200 text-slate-600 dark:bg-[#12151c] dark:border-white/[0.08] dark:active:bg-[#181c26] dark:text-slate-300 flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-40'
      : 'w-11 h-11 rounded-full text-slate-500 active:bg-slate-100 dark:text-[#687182] dark:active:bg-white/[0.06] flex items-center justify-center shrink-0 transition active:scale-95 disabled:opacity-40';

  return (
    <button
      type="button"
      onClick={() => {
        if (isRecording) {
          voice.stopRecording();
        } else {
          void voice.startRecording();
        }
      }}
      disabled={isRecording ? false : disabled || isTranscribing}
      aria-label={
        isRecording
          ? 'Finish voice recording'
          : isTranscribing
            ? 'Transcribing speech'
            : 'Speak message'
      }
      aria-pressed={isRecording}
      className={baseClass}
    >
      {isTranscribing ? (
        <Loader2 className="w-4 h-4 animate-spin text-emerald-600 dark:text-emerald-400" />
      ) : (
        <Mic className={`w-4 h-4 ${isRecording ? 'animate-pulse' : ''}`} />
      )}
    </button>
  );
};

interface VoiceRecordingPillProps {
  voice: ReturnType<typeof useVoiceInput>;
}

/**
 * Compact floating rounded pill at the TOP of the viewport that only renders while recording.
 * Displays a live dancing waveform reacting to voice vs silence, compact timer, and 44×44px Cancel / Done controls.
 */
export const VoiceRecordingPill: React.FC<VoiceRecordingPillProps> = ({ voice }) => {
  if (voice.state !== 'recording') return null;

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="voice-recording-pill"
      data-speaking={voice.isSpeaking ? 'true' : 'false'}
      className="fixed top-[calc(max(env(safe-area-inset-top),0.5rem)+56px)] left-1/2 -translate-x-1/2 z-[60] pointer-events-auto"
    >
      <div className="animate-pill-in inline-flex items-center h-11 px-0.5 rounded-full bg-slate-950/92 dark:bg-[#161c28]/95 text-white border border-white/12 shadow-[0_8px_28px_rgba(0,0,0,0.24)] backdrop-blur-xl">
        <button
          type="button"
          onClick={voice.cancelRecording}
          aria-label="Cancel voice recording"
          className="w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition active:scale-90"
        >
          <span className="w-7 h-7 rounded-full bg-white/12 flex items-center justify-center">
            <X className="w-3.5 h-3.5 text-white/85" />
          </span>
        </button>

        <div
          aria-hidden="true"
          data-testid="voice-waveform"
          className="flex items-center justify-center gap-[3px] h-6 px-1.5"
        >
          {voice.waveformBars.map((bar, idx) => {
            const heightPx = Math.round(3 + bar * 19);
            return (
              <span
                key={idx}
                style={{ height: `${heightPx}px` }}
                className={`w-[3px] rounded-full transition-[height,background-color] duration-75 ease-out ${
                  voice.isSpeaking ? 'bg-emerald-400' : 'bg-white/40'
                }`}
              />
            );
          })}
        </div>

        <span className="text-[12px] font-mono tabular-nums text-white/75 pl-0.5 pr-1 select-none">
          {formatVoiceDuration(voice.elapsedSec)}
        </span>

        <button
          type="button"
          onClick={voice.stopRecording}
          aria-label="Finish and insert transcript"
          className="w-11 h-11 rounded-full flex items-center justify-center shrink-0 transition active:scale-90"
        >
          <span className="w-7 h-7 rounded-full bg-emerald-500 text-slate-950 flex items-center justify-center">
            <Check className="w-4 h-4 stroke-[2.5]" />
          </span>
        </button>
      </div>
      {voice.partialText.trim().length > 0 && (
        <div
          data-testid="voice-partial-caption"
          className="mt-1.5 mx-auto max-w-[330px] px-3.5 py-1.5 rounded-2xl bg-slate-950/90 dark:bg-[#161c28]/95 border border-white/12 text-[13px] text-emerald-100 leading-snug text-center shadow-lg backdrop-blur-xl line-clamp-2"
        >
          {voice.partialText.trim()}
        </div>
      )}
    </div>
  );
};

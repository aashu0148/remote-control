import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ArrowUp, Keyboard, Loader2, Mic, MicOff, Square } from 'lucide-react';
import { api } from '../api';
import {
  CHUNK_SAMPLES,
  VOICE_BAR_COUNT,
  WORKLET_SOURCE,
  computeAudioRms,
  computeVoiceWaveformBars,
  downsampleFloatToInt16,
  wrapInt16ChunksAsWav,
} from './VoiceInputButton';

const IDLE_BARS: number[] = Array.from({ length: VOICE_BAR_COUNT }, () => 0.12);

/** Rolling pre-speech ring buffer (~600ms = 3 × 200ms 16kHz chunks) so leading consonants are never clipped */
const PRE_ROLL_MAX_CHUNKS = 3;
/** Hysteresis RMS thresholds for speech onset vs speech continuation */
const SPEECH_ONSET_RMS = 0.019;
const SPEECH_SUSTAIN_RMS = 0.014;
/** Require ~70ms of speech energy before opening a streaming STT turn */
const SPEECH_ONSET_HOLD_MS = 70;
/** Minimum speech duration (unless partial words arrived) to treat a segment as real speech */
const MIN_SPEECH_COMMIT_MS = 220;
/** Silently discard tiny noise/cough blips after 650ms of silence */
const NOISE_ABORT_SILENCE_MS = 650;
/** Auto-commit spoken instruction ~1.0s after user pauses speaking */
const UTTERANCE_COMMIT_SILENCE_MS = 1000;
/** Safety cap per single continuous utterance (~3 min, matching /ws/stt 12 MB limit) */
const MAX_UTTERANCE_MS = 180_000;

let primedAudioContext: AudioContext | null = null;

function resolveAudioContextCtor(): typeof AudioContext | null {
  if (typeof window === 'undefined') return null;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext ||
    null
  );
}

/**
 * Call synchronously inside a user tap handler (e.g. toggling Hands-Free ON or tapping Unmute)
 * so iOS Safari unlocks WebAudio immediately even before React re-renders.
 */
export function unlockHandsFreeAudioGesture(): void {
  const AudioCtx = resolveAudioContextCtor();
  if (!AudioCtx) return;
  try {
    if (!primedAudioContext || primedAudioContext.state === 'closed') {
      primedAudioContext = new AudioCtx();
    }
    if (primedAudioContext.state === 'suspended') {
      void primedAudioContext.resume().catch(() => undefined);
    }
  } catch {
    // Ignore environments without WebAudio gesture support
  }
}

function claimPrimedAudioContext(): AudioContext | null {
  const ctx = primedAudioContext;
  primedAudioContext = null;
  if (ctx && ctx.state !== 'closed') {
    return ctx;
  }
  return null;
}

/**
 * Filters empty, punctuation-only, or bracketed Whisper silence/noise hallucinations
 * so ambient noise never dispatches bogus prompts in hands-free mode.
 */
export function isIgnoredHandsFreeTranscript(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;
  if (!/[A-Za-z0-9]/.test(trimmed)) return true;
  if (
    /^[\s.,!?]*(?:\[(?:blank_audio|silence|quiet|music|noise|inaudible|sound|static|cough|sigh)\]|\((?:blank_audio|silence|quiet|music|noise|inaudible|sound|static|cough|sigh)\))[\s.,!?]*$/i.test(
      trimmed,
    )
  ) {
    return true;
  }
  return false;
}

/**
 * Recognizes explicit spoken confirmation commands when a pending confirmation is waiting.
 */
export function parseHandsFreeConfirmationIntent(text: string): 'approve' | 'deny' | null {
  const trimmed = text.trim();
  if (
    /^[\s.,!?]*(?:approve|approved|approve\s+(?:it|that|this)|allow\s+(?:it|that|this)|yes[\s,]+approve|confirm\s+that)[\s.,!?]*$/i.test(
      trimmed,
    )
  ) {
    return 'approve';
  }
  if (
    /^[\s.,!?]*(?:deny|denied|deny\s+(?:it|that|this)|reject|reject\s+(?:it|that|this)|no[\s,]+deny)[\s.,!?]*$/i.test(
      trimmed,
    )
  ) {
    return 'deny';
  }
  return null;
}

const ORDINAL_WORDS: Record<string, number> = {
  '1': 0,
  one: 0,
  first: 0,
  '1st': 0,
  '2': 1,
  two: 1,
  second: 1,
  '2nd': 1,
  '3': 2,
  three: 2,
  third: 2,
  '3rd': 2,
  '4': 3,
  four: 3,
  fourth: 3,
  '4th': 3,
  '5': 4,
  five: 4,
  fifth: 4,
  '5th': 4,
};

function normalizeChoiceToken(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Matches spoken choice text (e.g. "option 2", "the first one", or an option's label)
 * against an unanswered InteractiveQuestionCard's options.
 */
export function matchInteractivePromptOption<T extends { id: string; label: string; value?: string }>(
  options: readonly T[],
  spokenText: string,
): T | null {
  if (options.length === 0) return null;
  const norm = normalizeChoiceToken(spokenText);
  if (!norm) return null;

  const ordinalMatch = norm.match(
    /^(?:choose\s+|pick\s+|select\s+|go\s+with\s+)?(?:the\s+)?(?:option\s+|choice\s+|number\s+)?(1|2|3|4|5|one|two|three|four|five|first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)(?:\s+(?:one|option|choice))?$/,
  );
  if (ordinalMatch) {
    const idx = ORDINAL_WORDS[ordinalMatch[1]];
    if (idx !== undefined && idx < options.length) {
      return options[idx];
    }
  }

  for (const opt of options) {
    const labelNorm = normalizeChoiceToken(opt.label);
    const valueNorm = opt.value ? normalizeChoiceToken(opt.value) : '';
    if ((labelNorm && norm === labelNorm) || (valueNorm && norm === valueNorm)) {
      return opt;
    }
  }

  return null;
}

/**
 * Deterministic FIFO dispatcher so back-to-back utterances always fire `onDeliver`
 * in exact spoken sequence even if utterance N+1 resolves over WS faster than utterance N.
 */
export function createOrderedTranscriptDispatcher(onDeliver: (text: string) => void) {
  let nextAssignedSeq = 0;
  let nextDeliverSeq = 1;
  const resolved = new Map<number, string | null>();

  return {
    reserveSeq(): number {
      nextAssignedSeq += 1;
      return nextAssignedSeq;
    },
    resolveSeq(seq: number, rawText: string | null): void {
      const cleaned =
        typeof rawText === 'string' && !isIgnoredHandsFreeTranscript(rawText) ? rawText.trim() : null;
      resolved.set(seq, cleaned);
      while (resolved.has(nextDeliverSeq)) {
        const ready = resolved.get(nextDeliverSeq) ?? null;
        resolved.delete(nextDeliverSeq);
        nextDeliverSeq += 1;
        if (ready) {
          onDeliver(ready);
        }
      }
    },
    reset(): void {
      nextAssignedSeq = 0;
      nextDeliverSeq = 1;
      resolved.clear();
    },
  };
}

interface ActiveUtterance {
  ws: WebSocket | null;
  wsFailed: boolean;
  committed: boolean;
  readyToFinish?: boolean;
  cancelled: boolean;
  commitSeq: number | null;
  preOpenQueue: Uint8Array[];
  allChunks: Uint8Array[];
  startedAtMs: number;
  speechAccumMs: number;
  silenceSinceMs: number | null;
  latestPartial: string;
}

export interface UseHandsFreeVoiceOptions {
  /** True when Hands-Free mode is turned on AND host STT is active */
  active: boolean;
  /** Controlled mute state shared across views so switching tabs never surprise-unmutes */
  muted: boolean;
  onMutedChange: (muted: boolean) => void;
  /** Called in strict FIFO order whenever a spoken instruction finishes */
  onUtterance: (text: string) => void;
  onPartialTranscript?: (text: string) => void;
  onError?: (message: string) => void;
}

export function useHandsFreeVoice({
  active,
  muted,
  onMutedChange,
  onUtterance,
  onPartialTranscript,
  onError,
}: UseHandsFreeVoiceOptions) {
  const [isListening, setIsListening] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [waveformBars, setWaveformBars] = useState<number[]>(IDLE_BARS);
  const [partialText, setPartialText] = useState('');
  const [pendingCount, setPendingCount] = useState(0);
  const [hasRecording, setHasRecording] = useState(false);
  const [finishing, setFinishing] = useState(false);

  const onUtteranceRef = useRef(onUtterance);
  onUtteranceRef.current = onUtterance;
  const onPartialRef = useRef(onPartialTranscript);
  onPartialRef.current = onPartialTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const onMutedChangeRef = useRef(onMutedChange);
  onMutedChangeRef.current = onMutedChange;

  const manualUnmuteTapRef = useRef(false);
  const sessionTokenRef = useRef(0);
  const mountedRef = useRef(true);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const meterRafRef = useRef<number | null>(null);
  const workletNodeRef = useRef<AudioWorkletNode | null>(null);
  const workletUrlRef = useRef<string | null>(null);
  const scriptNodeRef = useRef<ScriptProcessorNode | null>(null);
  const pendingInt16Ref = useRef<Int16Array>(new Int16Array(CHUNK_SAMPLES));
  const pendingInt16OffsetRef = useRef(0);

  const preRollRef = useRef<Uint8Array[]>([]);
  const activeUtteranceRef = useRef<ActiveUtterance | null>(null);
  const pausedUtteranceRef = useRef<ActiveUtterance | null>(null);
  const finishCaptureRef = useRef<(() => void) | null>(null);
  const flushingUtteranceRef = useRef<ActiveUtterance | null>(null);
  const inFlightSocketsRef = useRef<Set<WebSocket>>(new Set());
  const wasSpeakingRef = useRef(false);

  const dispatcherRef = useRef<ReturnType<typeof createOrderedTranscriptDispatcher> | null>(null);
  if (!dispatcherRef.current) {
    dispatcherRef.current = createOrderedTranscriptDispatcher((text) => {
      onUtteranceRef.current(text);
    });
  }

  const closeUtteranceSocket = useCallback((utt: ActiveUtterance) => {
    const ws = utt.ws;
    utt.ws = null;
    if (!ws) return;
    inFlightSocketsRef.current.delete(ws);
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
  }, []);

  const abortUtteranceSilently = useCallback(
    (utt: ActiveUtterance) => {
      if (utt.cancelled || utt.committed) return;
      utt.cancelled = true;
      if (activeUtteranceRef.current === utt) {
        activeUtteranceRef.current = null;
        setHasRecording(false);
      }
      if (flushingUtteranceRef.current === utt) {
        flushingUtteranceRef.current = null;
      }
      const ws = utt.ws;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'cancel' }));
        } catch {
          // ignore
        }
      }
      closeUtteranceSocket(utt);
      utt.allChunks = [];
      utt.preOpenQueue = [];
      setPartialText('');
    },
    [closeUtteranceSocket],
  );

  const finishCommittedSeq = useCallback((seq: number, text: string | null) => {
    setPendingCount((c) => Math.max(0, c - 1));
    dispatcherRef.current?.resolveSeq(seq, text);
  }, []);

  const fallbackTranscribeUtteranceHttp = useCallback(
    async (utt: ActiveUtterance, commitSeq: number) => {
      if (!mountedRef.current) return;
      const chunks = utt.allChunks;
      utt.allChunks = [];
      if (chunks.length === 0) {
        finishCommittedSeq(commitSeq, null);
        return;
      }
      try {
        const wavBlob = wrapInt16ChunksAsWav(chunks);
        const res = await api.transcribeAudio(wavBlob, 'audio/wav');
        if (mountedRef.current) finishCommittedSeq(commitSeq, res.text);
      } catch (err) {
        if (!mountedRef.current) return;
        finishCommittedSeq(commitSeq, null);
        onErrorRef.current?.(err instanceof Error ? err.message : 'Transcription failed');
      }
    },
    [finishCommittedSeq],
  );

  const beginUtterance = useCallback(
    (nowMs: number, initialSpeechMs: number, guardToken: number) => {
      const paused = pausedUtteranceRef.current;
      pausedUtteranceRef.current = null;
      const preRoll = paused ? [...paused.allChunks, ...preRollRef.current] : preRollRef.current;
      preRollRef.current = [];

      const utt: ActiveUtterance = {
        ws: null,
        wsFailed: false,
        committed: false,
        cancelled: false,
        commitSeq: null,
        preOpenQueue: [...preRoll],
        allChunks: [...preRoll],
        startedAtMs: nowMs,
        speechAccumMs: initialSpeechMs + (paused?.speechAccumMs ?? 0),
        silenceSinceMs: null,
        latestPartial: '',
      };
      activeUtteranceRef.current = utt;
      setHasRecording(true);
      setPartialText('');

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/stt`);
      ws.binaryType = 'arraybuffer';
      utt.ws = ws;
      inFlightSocketsRef.current.add(ws);

      ws.onopen = () => {
        if (utt.cancelled || (!utt.committed && sessionTokenRef.current !== guardToken)) {
          try {
            ws.send(JSON.stringify({ type: 'cancel' }));
          } catch {
            // ignore
          }
          closeUtteranceSocket(utt);
          return;
        }
        for (const chunk of utt.preOpenQueue) {
          ws.send(chunk);
        }
        utt.preOpenQueue = [];
        if (utt.committed && utt.readyToFinish) {
          ws.send(JSON.stringify({ type: 'finish' }));
        }
      };

      ws.onmessage = (ev) => {
        if (utt.cancelled) return;
        try {
          const msg = JSON.parse(ev.data as string) as {
            type?: string;
            text?: string;
            error?: string;
          };
          if (msg.type === 'partial' && typeof msg.text === 'string') {
            utt.latestPartial = msg.text;
            if (activeUtteranceRef.current === utt) {
              setPartialText(msg.text);
              onPartialRef.current?.(msg.text);
            }
          } else if (msg.type === 'final') {
            closeUtteranceSocket(utt);
            utt.allChunks = [];
            if (utt.commitSeq !== null) {
              finishCommittedSeq(utt.commitSeq, msg.text ?? '');
            }
          } else if (msg.type === 'error') {
            utt.wsFailed = true;
            closeUtteranceSocket(utt);
            if (utt.readyToFinish && utt.commitSeq !== null) {
              void fallbackTranscribeUtteranceHttp(utt, utt.commitSeq);
            }
          }
        } catch {
          // ignore non-JSON frames
        }
      };

      ws.onerror = () => {
        utt.wsFailed = true;
      };

      ws.onclose = () => {
        inFlightSocketsRef.current.delete(ws);
        if (utt.ws === ws) {
          utt.ws = null;
        }
        if (!utt.cancelled && utt.readyToFinish && utt.commitSeq !== null) {
          void fallbackTranscribeUtteranceHttp(utt, utt.commitSeq);
        }
      };
    },
    [closeUtteranceSocket, fallbackTranscribeUtteranceHttp, finishCommittedSeq],
  );

  const commitUtterance = useCallback(
    (utt: ActiveUtterance, alreadyFlushed = false) => {
      if (utt.committed || utt.cancelled) return;
      setHasRecording(false);
      utt.committed = true;
      const commitSeq = dispatcherRef.current!.reserveSeq();
      utt.commitSeq = commitSeq;
      setPendingCount((c) => c + 1);

      if (activeUtteranceRef.current === utt) {
        activeUtteranceRef.current = null;
      }
      flushingUtteranceRef.current = utt;
      setPartialText('');

      if (!alreadyFlushed && workletNodeRef.current) {
        try {
          workletNodeRef.current.port.postMessage('flush');
        } catch {
          // ignore
        }
      } else if (!alreadyFlushed && pendingInt16OffsetRef.current > 0) {
        const tail = pendingInt16Ref.current.slice(0, pendingInt16OffsetRef.current);
        pendingInt16OffsetRef.current = 0;
        const bytes = new Uint8Array(tail.buffer);
        utt.allChunks.push(bytes);
        if (utt.ws && utt.ws.readyState === WebSocket.OPEN) {
          utt.ws.send(bytes);
        } else if (!utt.wsFailed) {
          utt.preOpenQueue.push(bytes);
        }
      }

      const finish = () => {
        if (flushingUtteranceRef.current === utt) {
          flushingUtteranceRef.current = null;
        }
        if (utt.cancelled) {
          finishCommittedSeq(commitSeq, null);
          return;
        }
        utt.readyToFinish = true;
        const ws = utt.ws;
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'finish' }));
        } else if (ws && ws.readyState === WebSocket.CONNECTING && !utt.wsFailed) {
          // ws.onopen will flush preOpenQueue and send finish
        } else {
          closeUtteranceSocket(utt);
          void fallbackTranscribeUtteranceHttp(utt, commitSeq);
        }
      };
      if (alreadyFlushed) finish();
      else window.setTimeout(finish, 22);
    },
    [closeUtteranceSocket, fallbackTranscribeUtteranceHttp, finishCommittedSeq],
  );

  const stopHardwareCapture = useCallback(() => {
    sessionTokenRef.current += 1;
    finishCaptureRef.current = null;
    setFinishing(false);
    if (meterRafRef.current !== null) {
      window.cancelAnimationFrame(meterRafRef.current);
      meterRafRef.current = null;
    }
    if (activeUtteranceRef.current) {
      abortUtteranceSilently(activeUtteranceRef.current);
    }
    if (flushingUtteranceRef.current && !flushingUtteranceRef.current.committed) {
      abortUtteranceSilently(flushingUtteranceRef.current);
    }
    flushingUtteranceRef.current = null;
    preRollRef.current = [];
    pendingInt16OffsetRef.current = 0;

    if (analyserRef.current) {
      try {
        analyserRef.current.disconnect();
      } catch {
        // ignore
      }
      analyserRef.current = null;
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
        track.onended = null;
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
      streamRef.current = null;
    }

    wasSpeakingRef.current = false;
    setIsListening(false);
    setIsSpeaking(false);
    setAudioLevel(0);
    setWaveformBars(IDLE_BARS);
    setPartialText('');
  }, [abortUtteranceSilently]);

  const routePcmChunk = useCallback((rawBytes: Uint8Array) => {
    if (rawBytes.byteLength === 0) return;
    const copy = new Uint8Array(rawBytes.byteLength);
    copy.set(rawBytes);

    const target = activeUtteranceRef.current ?? flushingUtteranceRef.current;
    if (target && !target.cancelled) {
      target.allChunks.push(copy);
      if (target.ws && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(copy);
      } else if (!target.wsFailed) {
        target.preOpenQueue.push(copy);
      }
      return;
    }

    preRollRef.current.push(copy);
    if (preRollRef.current.length > PRE_ROLL_MAX_CHUNKS) {
      preRollRef.current.shift();
    }
  }, []);

  useEffect(() => {
    if (!active || muted) {
      if (!active) {
        pausedUtteranceRef.current = null;
        setHasRecording(false);
      }
      stopHardwareCapture();
      return;
    }

    const wasDirectUserTap = manualUnmuteTapRef.current;
    manualUnmuteTapRef.current = false;
    const guardToken = ++sessionTokenRef.current;
    let disposed = false;

    const bootContinuousCapture = async () => {
      if (!navigator.mediaDevices?.getUserMedia) {
        onMutedChangeRef.current(true);
        if (wasDirectUserTap) {
          onErrorRef.current?.(
            'Voice listening requires HTTPS and microphone support in your mobile browser.',
          );
        }
        return;
      }

      const AudioCtx = resolveAudioContextCtor();
      if (!AudioCtx) {
        onMutedChangeRef.current(true);
        if (wasDirectUserTap) {
          onErrorRef.current?.('This mobile browser does not support Web Audio microphone capture.');
        }
        return;
      }

      const ctx = claimPrimedAudioContext() ?? new AudioCtx();
      audioCtxRef.current = ctx;

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            channelCount: 1,
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });

        if (disposed || sessionTokenRef.current !== guardToken) {
          for (const t of stream.getTracks()) t.stop();
          void ctx.close().catch(() => undefined);
          return;
        }

        streamRef.current = stream;
        if (ctx.state === 'suspended') {
          await ctx.resume().catch(() => undefined);
        }

        // If iOS Safari kept AudioContext suspended (e.g. cold page reload before first touch),
        // cleanly rest in Muted state so 1 tap on the Mic orb unlocks audio cleanly.
        if ((ctx.state as string) !== 'running') {
          stopHardwareCapture();
          onMutedChangeRef.current(true);
          return;
        }

        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (!disposed && sessionTokenRef.current === guardToken) {
              stopHardwareCapture();
              onMutedChangeRef.current(true);
            }
          };
        }

        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser);
        analyserRef.current = analyser;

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
            if (disposed || sessionTokenRef.current !== guardToken) return;
            const worklet = new AudioWorkletNode(ctx, 'steward-pcm-processor');
            worklet.port.onmessage = (ev: MessageEvent<ArrayBuffer | 'flushed'>) => {
              if (ev.data === 'flushed') finishCaptureRef.current?.();
              if (ev.data instanceof ArrayBuffer && ev.data.byteLength > 0) {
                routePcmChunk(new Uint8Array(ev.data));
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
                routePcmChunk(new Uint8Array(copy.buffer));
              }
            }
          };
          source.connect(processor);
          processor.connect(silentGain);
          scriptNodeRef.current = processor;
        }

        setIsListening(true);

        const timeBuf = new Float32Array(analyser.fftSize);
        const byteTimeBuf = new Uint8Array(analyser.fftSize);
        const freqBuf = new Uint8Array(analyser.frequencyBinCount);
        let lastMeterUpdate = 0;
        let tick = 0;
        let smoothedRms = 0;
        let onsetHoldMs = 0;

        const sampleMeter = (now: number) => {
          if (disposed || sessionTokenRef.current !== guardToken || !analyserRef.current) return;

          if (now - lastMeterUpdate >= 50) {
            const dt = lastMeterUpdate > 0 ? Math.min(200, now - lastMeterUpdate) : 50;
            lastMeterUpdate = now;
            tick += 1;

            // Detect OS audio interruption (lock screen / incoming phone call)
            const tracksLive =
              streamRef.current?.getAudioTracks().some((t) => t.readyState === 'live') ?? false;
            if (!tracksLive || (ctx.state as string) === 'closed') {
              stopHardwareCapture();
              onMutedChangeRef.current(true);
              return;
            }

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

            smoothedRms =
              rms > smoothedRms
                ? smoothedRms * 0.25 + rms * 0.75
                : smoothedRms * 0.65 + rms * 0.35;

            const activeThreshold =
              activeUtteranceRef.current !== null || onsetHoldMs > 0
                ? SPEECH_SUSTAIN_RMS
                : SPEECH_ONSET_RMS;
            const speakingNow = smoothedRms >= activeThreshold;

            if (speakingNow) {
              analyser.getByteFrequencyData(freqBuf);
              const effectiveRms = Math.max(smoothedRms, 0.019);
              const next = computeVoiceWaveformBars(effectiveRms, freqBuf, tick);
              wasSpeakingRef.current = true;
              setIsSpeaking(true);
              setAudioLevel(next.level);
              setWaveformBars(next.bars);
            } else if (wasSpeakingRef.current) {
              // Transition to silence once — zero idle React re-renders during sustained quiet!
              wasSpeakingRef.current = false;
              setIsSpeaking(false);
              setAudioLevel(0);
              setWaveformBars(IDLE_BARS);
            }

            const currentUtt = activeUtteranceRef.current;
            if (!currentUtt) {
              if (speakingNow) {
                onsetHoldMs += dt;
                if (onsetHoldMs >= SPEECH_ONSET_HOLD_MS) {
                  const held = onsetHoldMs;
                  onsetHoldMs = 0;
                  beginUtterance(now, held, guardToken);
                }
              } else {
                onsetHoldMs = 0;
              }
            } else if (speakingNow) {
              currentUtt.speechAccumMs += dt;
              currentUtt.silenceSinceMs = null;
              if (now - currentUtt.startedAtMs >= MAX_UTTERANCE_MS) {
                commitUtterance(currentUtt);
              }
            } else {
              if (currentUtt.silenceSinceMs === null) {
                currentUtt.silenceSinceMs = now;
              }
              const silentForMs = now - currentUtt.silenceSinceMs;
              const hasRealSpeech =
                currentUtt.speechAccumMs >= MIN_SPEECH_COMMIT_MS ||
                currentUtt.latestPartial.trim().length > 0;
              if (!hasRealSpeech && silentForMs >= NOISE_ABORT_SILENCE_MS) {
                abortUtteranceSilently(currentUtt);
              } else if (hasRealSpeech && silentForMs >= UTTERANCE_COMMIT_SILENCE_MS) {
                commitUtterance(currentUtt);
              }
            }
          }

          meterRafRef.current = window.requestAnimationFrame(sampleMeter);
        };

        meterRafRef.current = window.requestAnimationFrame(sampleMeter);
      } catch (err) {
        stopHardwareCapture();
        onMutedChangeRef.current(true);
        const msg = err instanceof Error ? err.message : String(err);
        if (wasDirectUserTap) {
          if (/permission|denied|notallowed/i.test(msg)) {
            onErrorRef.current?.(
              'Microphone permission denied. Allow mic access in your browser settings.',
            );
          } else {
            onErrorRef.current?.(msg || 'Could not start hands-free microphone.');
          }
        }
      }
    };

    void bootContinuousCapture();

    const handleVisibility = () => {
      if (document.visibilityState !== 'visible') return;
      const ctx = audioCtxRef.current;
      if (ctx && ctx.state === 'suspended') {
        void ctx.resume().catch(() => {
          stopHardwareCapture();
          onMutedChangeRef.current(true);
        });
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);

    return () => {
      disposed = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      stopHardwareCapture();
    };
  }, [
    active,
    muted,
    abortUtteranceSilently,
    beginUtterance,
    commitUtterance,
    routePcmChunk,
    stopHardwareCapture,
  ]);

  // Clean up any lingering finalization sockets on full unmount
  useEffect(() => {
    mountedRef.current = true;
    const sockets = inFlightSocketsRef.current;
    const dispatcher = dispatcherRef.current;
    return () => {
      mountedRef.current = false;
      for (const ws of sockets) {
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      sockets.clear();
      dispatcher?.reset();
    };
  }, []);

  const finishCapture = useCallback((send: boolean) => {
    if (finishCaptureRef.current) return;
    const utt = activeUtteranceRef.current ?? pausedUtteranceRef.current;
    if (!utt) {
      if (!send) onMutedChangeRef.current(true);
      return;
    }
    if (meterRafRef.current !== null) window.cancelAnimationFrame(meterRafRef.current);
    for (const track of streamRef.current?.getTracks() ?? []) track.stop();
    const finish = () => {
      if (finishCaptureRef.current !== finish) return;
      finishCaptureRef.current = null;
      setFinishing(false);
      activeUtteranceRef.current = null;
      if (send) {
        pausedUtteranceRef.current = null;
        commitUtterance(utt, true);
      } else {
        // Keep the audio locally while muted, without keeping a live STT session.
        closeUtteranceSocket(utt);
        utt.preOpenQueue = [];
        pausedUtteranceRef.current = utt;
      }
      onMutedChangeRef.current(true);
    };
    finishCaptureRef.current = finish;
    if (activeUtteranceRef.current && workletNodeRef.current) {
      setFinishing(true);
      window.setTimeout(finish, 150);
      try {
        workletNodeRef.current.port.postMessage('flush');
      } catch {
        finish();
      }
      return;
    }
    if (activeUtteranceRef.current && pendingInt16OffsetRef.current) {
      routePcmChunk(new Uint8Array(pendingInt16Ref.current.slice(0, pendingInt16OffsetRef.current).buffer));
      pendingInt16OffsetRef.current = 0;
    }
    finish();
  }, [closeUtteranceSocket, commitUtterance, routePcmChunk]);

  const stopAndSend = useCallback(() => finishCapture(true), [finishCapture]);
  const toggleMute = useCallback(() => {
    if (muted) {
      unlockHandsFreeAudioGesture();
      manualUnmuteTapRef.current = true;
      onMutedChangeRef.current(false);
    } else {
      finishCapture(false);
    }
  }, [muted, finishCapture]);

  return {
    muted,
    isListening,
    isSpeaking,
    audioLevel,
    waveformBars,
    partialText,
    pendingCount,
    hasRecording,
    finishing,
    stopAndSend,
    toggleMute,
  };
}

const LISTENING_HEIGHTS = [6, 11, 17, 10, 19, 29, 16, 8, 13, 22, 30, 19, 14, 8, 12, 22, 17, 11, 5];

export interface HandsFreeVoiceDockProps {
  conversation?: boolean;
  handsFree: ReturnType<typeof useHandsFreeVoice>;
  voiceEnabled: boolean;
  isRunning?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  isPaused?: boolean;
  onOpenVoiceSetup?: () => void;
  onExit?: () => void;
}

export const HandsFreeVoiceDock: React.FC<HandsFreeVoiceDockProps> = ({
  handsFree,
  voiceEnabled,
  conversation = false,
  isRunning = false,
  stopping = false,
  onStop,
  isPaused = false,
  onOpenVoiceSetup,
  onExit,
}) => {
  const listening = voiceEnabled && !isPaused && !handsFree.muted && handsFree.isListening;
  const starting = voiceEnabled && !isPaused && !handsFree.muted && !handsFree.isListening;
  const speaking = listening && handsFree.isSpeaking;
  const caption = handsFree.partialText.trim();
  const captionRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = captionRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [caption]);

  let status = 'Listening';
  if (!voiceEnabled) status = onOpenVoiceSetup ? 'Set up voice' : 'Voice off on Mac';
  else if (isPaused) status = 'Paused';
  else if (handsFree.muted && handsFree.hasRecording) status = 'Paused';
  else if (handsFree.muted && !handsFree.pendingCount) status = 'Muted';
  else if (starting) status = 'Starting mic…';
  else if (!speaking && handsFree.pendingCount > 0) status = 'Transcribing…';

  return (
    <div
      data-testid="hands-free-voice-dock"
      data-muted={!listening}
      data-speaking={speaking}
      className="flex min-w-0 flex-col gap-2"
    >
      {caption && (
        <div
          ref={captionRef}
          data-testid="hands-free-live-caption"
          className="scroll-y-touch no-scrollbar max-h-12 px-3 text-center text-[0.9375rem]/6 text-slate-800 [overflow-wrap:anywhere] dark:text-slate-100"
        >
          {caption}
        </div>
      )}

      <div className="flex items-center gap-1 rounded-full bg-white p-1.5 ring-1 ring-slate-950/10 dark:bg-[#1a1e25] dark:ring-white/10">
        {onExit && (
          <button
            type="button"
            onClick={onExit}
            aria-label="Exit Hands-Free mode and return to keyboard"
            className="flex size-11 shrink-0 items-center justify-center rounded-full text-slate-600 active:bg-slate-100 dark:text-slate-300 dark:active:bg-white/10"
          >
            <Keyboard className={conversation ? 'size-6' : 'size-5'} />
          </button>
        )}
        {conversation ? (
          <div className={`flex min-w-0 flex-1 items-center justify-center gap-[15px] text-sm font-[540] tracking-[-0.18px] ${
            listening ? 'text-[#007959] dark:text-[#57e5b2]' : 'text-slate-600 dark:text-[#a2a9b5]'
          }`}>
            <div aria-hidden="true" className="flex h-8 min-w-0 items-center gap-[3px] overflow-hidden">
              {LISTENING_HEIGHTS.map((height, i) => {
                const band = Math.round(i * (handsFree.waveformBars.length - 1) / (LISTENING_HEIGHTS.length - 1));
                return (
                  <span
                    key={i}
                    className={`w-[3px] shrink-0 rounded-full bg-current ${listening && !speaking ? 'motion-safe:animate-[listening-bar_720ms_ease-in-out_infinite_alternate]' : ''}`}
                    style={{
                      height: speaking ? 5 + handsFree.waveformBars[band] * 27 : listening ? height : 4,
                      animationDelay: `-${(i * 473) % 1700}ms`,
                    }}
                  />
                );
              })}
            </div>
            <div role="status" className="shrink-0">{status}</div>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-center gap-3">
            <div
              aria-hidden="true"
              className={`flex h-8 shrink-0 items-center gap-0.5 ${listening ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'}`}
            >
              {handsFree.waveformBars.map((level, i) => (
                <span
                  key={i}
                  style={{
                    '--amplitude': speaking ? 0.15 + level * 0.85
                      : listening ? [0.24, 0.5, 0.78, 0.42, 0.66, 0.38, 0.2][i] : 0.12,
                  } as React.CSSProperties}
                  className="h-8 w-0.75 scale-y-(--amplitude) rounded-full bg-current motion-safe:transition-transform motion-safe:duration-75 motion-reduce:scale-y-25"
                />
              ))}
            </div>
            <div role="status" className={`min-w-0 text-sm font-medium ${listening ? 'text-emerald-700 dark:text-[#57e5b2]' : 'text-slate-700 dark:text-slate-200'}`}>
              {status}
            </div>
          </div>
        )}
        {isRunning && onStop && (
          <button
            type="button"
            data-testid="hands-free-stop-button"
            onClick={onStop}
            disabled={stopping}
            aria-label="Stop Steward"
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-rose-50 text-rose-700 active:scale-95 disabled:opacity-50 dark:bg-rose-400/15 dark:text-rose-300"
          >
            {stopping ? <Loader2 className="size-4 animate-spin" /> : <Square className="size-4 fill-current" />}
          </button>
        )}
        <button
          type="button"
          data-testid="hands-free-mic-button"
          disabled={voiceEnabled ? isPaused || handsFree.finishing : !onOpenVoiceSetup}
          onClick={voiceEnabled ? handsFree.toggleMute : onOpenVoiceSetup}
          aria-label={!voiceEnabled ? 'Set up Voice-to-Text' : handsFree.muted ? 'Unmute microphone' : 'Mute microphone'}
          aria-pressed={listening}
          className={`flex size-11 shrink-0 items-center justify-center rounded-full active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-500 disabled:opacity-50 ${
            listening
              ? 'bg-emerald-700 text-white dark:bg-[#57e5b2] dark:text-[#0d251c]'
              : 'bg-slate-100 text-slate-700 dark:bg-white/10 dark:text-slate-200'
          }`}
        >
          {starting ? <Loader2 className="size-5 animate-spin" />
            : listening || !voiceEnabled ? <Mic className="size-5" /> : <MicOff className="size-5" />}
        </button>
        {voiceEnabled && !isPaused && (
          <button
            type="button"
            data-testid="hands-free-stop-and-send"
            aria-label="Stop and send"
            disabled={!handsFree.hasRecording || handsFree.finishing}
            onClick={handsFree.stopAndSend}
            className="flex size-11 shrink-0 items-center justify-center rounded-full bg-emerald-700 text-white active:scale-95 disabled:opacity-40 dark:bg-[#57e5b2] dark:text-[#0d251c]"
          >
            <ArrowUp className="size-6" />
          </button>
        )}
      </div>
    </div>
  );
};

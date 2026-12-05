import { useEffect, useState } from 'react';
import { cleanTextForSpeech, segmentVietnameseSentences } from '../shared/vn-speech';
import type { SpeechEngineMode } from './realtime';

export interface NativeVoiceOption {
  voiceURI: string;
  name: string;
  lang: string;
  localService: boolean;
  isNatural: boolean;
}

export interface SpeechPlayerState {
  status: 'idle' | 'loading' | 'playing' | 'paused';
  activeEngine: 'cloud' | 'native' | null;
  activeVoiceLabel: string;
  fullText: string;
  sentences: string[];
  sentenceIndex: number;
  wordCharIndex: number;
  wordCharLength: number;
  queuePending: number;
}

interface SpeechQueueItem {
  text: string;
  sentences: string[];
  rate: number;
  pitch: number;
  volume: number;
  voicePreset: string;
  engineMode: SpeechEngineMode;
  nativeVoiceURI: string;
  playChimeFirst: boolean;
  staffToken?: string;
}

const INITIAL_PLAYER_STATE: SpeechPlayerState = {
  status: 'idle',
  activeEngine: null,
  activeVoiceLabel: '',
  fullText: '',
  sentences: [],
  sentenceIndex: -1,
  wordCharIndex: -1,
  wordCharLength: 0,
  queuePending: 0,
};

let sharedAudioCtx: AudioContext | null = null;
const ttsBufferCache = new Map<string, AudioBuffer>();
const MAX_TTS_CACHE = 40;

const speechQueue: SpeechQueueItem[] = [];
let queueRunning = false;
let activeRunId = 0;
let activeSource: AudioBufferSourceNode | null = null;
let pendingJumpIndex: number | null = null;
let stopCurrentSentenceFn: (() => void) | null = null;

let playerState: SpeechPlayerState = { ...INITIAL_PLAYER_STATE };
const stateListeners = new Set<(state: SpeechPlayerState) => void>();

function setPlayerState(patch: Partial<SpeechPlayerState>) {
  playerState = { ...playerState, ...patch };
  for (const listener of stateListeners) {
    listener(playerState);
  }
}

export function getSpeechPlayerState(): SpeechPlayerState {
  return playerState;
}

export function subscribeSpeechState(cb: (state: SpeechPlayerState) => void): () => void {
  stateListeners.add(cb);
  cb(playerState);
  return () => {
    stateListeners.delete(cb);
  };
}

export function useSpeechPlayer(): SpeechPlayerState {
  const [state, setState] = useState<SpeechPlayerState>(getSpeechPlayerState);
  useEffect(() => subscribeSpeechState(setState), []);
  return state;
}

// ─── VoiceManager (Web Speech API Vietnamese Voice Discovery) ─────────────────
const voiceListeners = new Set<(voices: NativeVoiceOption[]) => void>();
let voiceListenerBound = false;

function rankVoice(v: SpeechSynthesisVoice): number {
  let score = 0;
  const lang = v.lang.toLowerCase();
  const name = v.name.toLowerCase();
  if (lang === 'vi-vn') score += 50;
  else if (lang.startsWith('vi')) score += 20;
  if (/natural|neural|online|hoaimy|namminh|linh|google/.test(name)) score += 30;
  if (!v.localService) score += 10;
  return score;
}

function getRawVietnameseVoices(): SpeechSynthesisVoice[] {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) return [];
  try {
    return window.speechSynthesis
      .getVoices()
      .filter((v) => v.lang.toLowerCase().startsWith('vi'))
      .sort((a, b) => rankVoice(b) - rankVoice(a));
  } catch {
    return [];
  }
}

export function getVietnameseVoices(): NativeVoiceOption[] {
  return getRawVietnameseVoices().map((v) => ({
    voiceURI: v.voiceURI,
    name: v.name,
    lang: v.lang,
    localService: v.localService,
    isNatural: /natural|neural|online|hoaimy|namminh|linh|google/i.test(v.name),
  }));
}

function notifyVoiceListeners() {
  const list = getVietnameseVoices();
  for (const cb of voiceListeners) {
    cb(list);
  }
}

function bindVoiceChangedEvent() {
  if (voiceListenerBound || typeof window === 'undefined' || !('speechSynthesis' in window)) return;
  voiceListenerBound = true;
  const synth = window.speechSynthesis;
  if (typeof synth.addEventListener === 'function') {
    synth.addEventListener('voiceschanged', notifyVoiceListeners);
  } else {
    synth.onvoiceschanged = notifyVoiceListeners;
  }
}

export function subscribeVietnameseVoices(cb: (voices: NativeVoiceOption[]) => void): () => void {
  bindVoiceChangedEvent();
  voiceListeners.add(cb);
  cb(getVietnameseVoices());
  return () => {
    voiceListeners.delete(cb);
  };
}

// ─── AudioContext & Web Audio Chime ──────────────────────────────────────────
function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  return sharedAudioCtx;
}

export async function unlockAudioEngine(): Promise<void> {
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') {
    await ctx.resume().catch(() => {});
  }
  // Unlock Web Speech API on iOS / Safari inside the same user gesture
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      const prime = new SpeechSynthesisUtterance('');
      prime.lang = 'vi-VN';
      prime.volume = 0;
      window.speechSynthesis.speak(prime);
    } catch {
      // non-fatal
    }
  }
}

export function playTingTingSound(volume = 0.85): void {
  const ctx = getAudioContext();
  if (!ctx) return;
  if (ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }

  const safeVol = Math.max(0.05, Math.min(1, volume));
  const now = ctx.currentTime;

  const notes: Array<{ freq: number; start: number; duration: number }> = [
    { freq: 1318.51, start: 0, duration: 0.24 }, // E6
    { freq: 1975.53, start: 0.14, duration: 0.38 }, // B6
  ];

  for (const n of notes) {
    const osc = ctx.createOscillator();
    const overtone = ctx.createOscillator();
    const gain = ctx.createGain();
    const overGain = ctx.createGain();

    osc.type = 'sine';
    osc.frequency.setValueAtTime(n.freq, now + n.start);

    overtone.type = 'triangle';
    overtone.frequency.setValueAtTime(n.freq * 2, now + n.start);

    gain.gain.setValueAtTime(0.0001, now + n.start);
    gain.gain.exponentialRampToValueAtTime(0.28 * safeVol, now + n.start + 0.015);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.duration);

    overGain.gain.setValueAtTime(0.0001, now + n.start);
    overGain.gain.exponentialRampToValueAtTime(0.07 * safeVol, now + n.start + 0.015);
    overGain.gain.exponentialRampToValueAtTime(0.0001, now + n.start + n.duration * 0.7);

    osc.connect(gain);
    overtone.connect(overGain);
    gain.connect(ctx.destination);
    overGain.connect(ctx.destination);

    osc.start(now + n.start);
    overtone.start(now + n.start);
    osc.stop(now + n.start + n.duration + 0.02);
    overtone.stop(now + n.start + n.duration + 0.02);
  }
}

// ─── Cloud TTS via Web Audio ─────────────────────────────────────────────────
async function fetchGoogleTtsBuffer(
  ctx: AudioContext,
  text: string,
  voicePreset: string,
  staffToken?: string,
): Promise<AudioBuffer> {
  const cacheKey = `${voicePreset}::${text}`;
  const cached = ttsBufferCache.get(cacheKey);
  if (cached) {
    ttsBufferCache.delete(cacheKey);
    ttsBufferCache.set(cacheKey, cached);
    return cached;
  }

  let url = `/api/tts?voice=${encodeURIComponent(voicePreset)}&text=${encodeURIComponent(text)}`;
  if (staffToken) {
    url += `&staff_token=${encodeURIComponent(staffToken)}`;
  }
  const resp = await fetch(url, { credentials: 'same-origin' });
  if (!resp.ok) {
    throw new Error(`TTS HTTP ${resp.status}`);
  }
  const raw = await resp.arrayBuffer();
  const decoded = await ctx.decodeAudioData(raw.slice(0));

  if (ttsBufferCache.size >= MAX_TTS_CACHE) {
    const oldestKey = ttsBufferCache.keys().next().value;
    if (oldestKey !== undefined) ttsBufferCache.delete(oldestKey);
  }
  ttsBufferCache.set(cacheKey, decoded);
  return decoded;
}

function findWordRangeAtRatio(sentence: string, ratio: number): { index: number; length: number } {
  const words: Array<{ index: number; length: number }> = [];
  const re = /\S+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sentence)) !== null) {
    words.push({ index: m.index, length: m[0].length });
  }
  if (words.length === 0) return { index: -1, length: 0 };
  const idx = Math.min(words.length - 1, Math.max(0, Math.floor(ratio * words.length)));
  return words[idx];
}

function playDecodedSentence(
  ctx: AudioContext,
  buffer: AudioBuffer,
  sentenceText: string,
  rate: number,
  pitch: number,
  volume: number,
  runId: number,
): Promise<void> {
  return new Promise((resolve) => {
    if (runId !== activeRunId) {
      resolve();
      return;
    }
    const safeRate = Math.max(0.7, Math.min(1.45, rate));
    const src = ctx.createBufferSource();
    const gain = ctx.createGain();
    src.buffer = buffer;
    src.playbackRate.value = safeRate;
    // Apply detune (+/- semitones) cleanly to reflect pitch preference on Web Audio
    if (typeof src.detune?.setValueAtTime === 'function') {
      src.detune.setValueAtTime(Math.round((Math.max(0.5, Math.min(1.5, pitch)) - 1) * 1200), ctx.currentTime);
    }
    gain.gain.value = Math.max(0.1, Math.min(1, volume));
    src.connect(gain);
    gain.connect(ctx.destination);

    const estDurationMs = Math.max(250, (buffer.duration * 1000) / safeRate);
    let elapsedPlayingMs = 0;
    let lastTick = performance.now();

    const progressTimer = window.setInterval(() => {
      if (runId !== activeRunId) return;
      const now = performance.now();
      if (playerState.status === 'playing') {
        elapsedPlayingMs += now - lastTick;
        const ratio = Math.min(0.99, elapsedPlayingMs / estDurationMs);
        const w = findWordRangeAtRatio(sentenceText, ratio);
        setPlayerState({ wordCharIndex: w.index, wordCharLength: w.length });
      }
      lastTick = now;
    }, 110);

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearInterval(progressTimer);
      if (activeSource === src) activeSource = null;
      if (stopCurrentSentenceFn === abortCurrent) stopCurrentSentenceFn = null;
      resolve();
    };

    const abortCurrent = () => {
      try {
        src.stop();
      } catch {
        // already stopped
      }
      finish();
    };

    activeSource = src;
    stopCurrentSentenceFn = abortCurrent;
    src.onended = finish;

    try {
      src.start(0);
    } catch {
      finish();
    }
  });
}

// ─── Native Browser Web Speech API Sentence Playback ──────────────────────────
function findWordLengthAt(sentence: string, charIndex: number): number {
  if (charIndex < 0 || charIndex >= sentence.length) return 0;
  const tail = sentence.slice(charIndex);
  const match = tail.match(/^\S+/);
  return match ? match[0].length : 0;
}

function playNativeSentence(
  sentence: string,
  rate: number,
  pitch: number,
  volume: number,
  nativeVoiceURI: string,
  runId: number,
): Promise<{ ok: boolean; voiceLabel: string }> {
  return new Promise((resolve) => {
    if (runId !== activeRunId || typeof window === 'undefined' || !('speechSynthesis' in window)) {
      resolve({ ok: false, voiceLabel: '' });
      return;
    }

    const viVoices = getRawVietnameseVoices();
    const chosenVoice =
      (nativeVoiceURI ? viVoices.find((v) => v.voiceURI === nativeVoiceURI) : undefined) || viVoices[0];

    // Never fall back to a non-Vietnamese voice (which reads Vietnamese unintelligibly)
    if (!chosenVoice) {
      resolve({ ok: false, voiceLabel: '' });
      return;
    }

    const synth = window.speechSynthesis;
    if (synth.speaking || synth.pending) {
      synth.cancel();
    }

    const utterance = new SpeechSynthesisUtterance(sentence);
    utterance.lang = chosenVoice.lang || 'vi-VN';
    utterance.voice = chosenVoice;
    utterance.rate = Math.max(0.7, Math.min(1.4, rate));
    utterance.pitch = Math.max(0.5, Math.min(1.5, pitch));
    utterance.volume = Math.max(0.1, Math.min(1, volume));

    let settled = false;
    let boundaryReceived = false;
    const watchdogMs = Math.max(8000, sentence.length * 140);
    const watchdog = window.setTimeout(() => finish(true), watchdogMs);

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(watchdog);
      if (stopCurrentSentenceFn === abortCurrent) stopCurrentSentenceFn = null;
      resolve({ ok, voiceLabel: chosenVoice.name });
    };

    const abortCurrent = () => {
      try {
        synth.cancel();
      } catch {
        // ignore
      }
      finish(true);
    };

    stopCurrentSentenceFn = abortCurrent;

    utterance.onboundary = (ev) => {
      if (runId !== activeRunId) return;
      if (ev.name === 'word' || typeof ev.charIndex === 'number') {
        boundaryReceived = true;
        const len =
          typeof ev.charLength === 'number' && ev.charLength > 0
            ? ev.charLength
            : findWordLengthAt(sentence, ev.charIndex);
        setPlayerState({
          wordCharIndex: ev.charIndex,
          wordCharLength: len,
        });
      }
    };

    utterance.onstart = () => {
      if (runId === activeRunId && !boundaryReceived) {
        setPlayerState({ wordCharIndex: -1, wordCharLength: 0 });
      }
    };

    utterance.onend = () => finish(true);
    utterance.onerror = () => finish(false);

    try {
      synth.speak(utterance);
    } catch {
      finish(false);
    }
  });
}

// ─── Speech Queue & Reader Loop ──────────────────────────────────────────────
async function speakSingleSentence(
  sentence: string,
  item: SpeechQueueItem,
  runId: number,
): Promise<void> {
  if (runId !== activeRunId) return;

  const ctx = getAudioContext();
  const tryNative = async (): Promise<boolean> => {
    const nativeList = getVietnameseVoices();
    if (nativeList.length === 0) return false;
    const picked =
      (item.nativeVoiceURI ? nativeList.find((v) => v.voiceURI === item.nativeVoiceURI) : undefined) ||
      nativeList[0];
    setPlayerState({
      status: 'playing',
      activeEngine: 'native',
      activeVoiceLabel: picked ? `${picked.name} (${picked.lang})` : 'Giọng mặc định của thiết bị',
    });
    const res = await playNativeSentence(
      sentence,
      item.rate,
      item.pitch,
      item.volume,
      item.nativeVoiceURI,
      runId,
    );
    return res.ok;
  };

  const tryCloud = async (): Promise<boolean> => {
    if (!ctx) return false;
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }
    setPlayerState({
      status: 'loading',
      activeEngine: 'cloud',
      activeVoiceLabel: `Google TTS (${item.voicePreset})`,
    });
    const buffer = await fetchGoogleTtsBuffer(ctx, sentence, item.voicePreset, item.staffToken);
    if (runId !== activeRunId) return true;
    setPlayerState({
      status: 'playing',
      activeEngine: 'cloud',
      activeVoiceLabel: `Google TTS (${item.voicePreset})`,
    });
    await playDecodedSentence(ctx, buffer, sentence, item.rate, item.pitch, item.volume, runId);
    return true;
  };

  if (item.engineMode === 'native') {
    const ok = await tryNative();
    if (!ok && runId === activeRunId) {
      await tryCloud().catch(() => false);
    }
    return;
  }

  try {
    const ok = await tryCloud();
    if (!ok && runId === activeRunId) {
      await tryNative();
    }
  } catch {
    if (runId === activeRunId) {
      await tryNative();
    }
  }
}

async function processSpeechQueue(): Promise<void> {
  if (queueRunning) return;
  queueRunning = true;
  const runId = activeRunId;

  try {
    while (speechQueue.length > 0 && runId === activeRunId) {
      const item = speechQueue.shift()!;
      if (item.playChimeFirst) {
        playTingTingSound(item.volume);
        await new Promise((r) => window.setTimeout(r, 340));
        if (runId !== activeRunId) break;
      }

      let idx = 0;
      setPlayerState({
        status: 'loading',
        fullText: item.text,
        sentences: item.sentences,
        sentenceIndex: 0,
        wordCharIndex: -1,
        wordCharLength: 0,
        queuePending: speechQueue.length,
      });

      while (idx < item.sentences.length && runId === activeRunId) {
        pendingJumpIndex = null;
        setPlayerState({
          sentenceIndex: idx,
          wordCharIndex: -1,
          wordCharLength: 0,
          queuePending: speechQueue.length,
        });

        await speakSingleSentence(item.sentences[idx], item, runId);
        if (runId !== activeRunId) break;

        if (pendingJumpIndex !== null) {
          idx = Math.max(0, Math.min(item.sentences.length - 1, pendingJumpIndex));
          pendingJumpIndex = null;
        } else {
          idx++;
        }
      }
    }
  } finally {
    queueRunning = false;
    if (runId === activeRunId && speechQueue.length === 0) {
      setPlayerState({ ...INITIAL_PLAYER_STATE });
    }
  }
}

// ─── Public ReaderController API ─────────────────────────────────────────────
export function pauseSpeech(): void {
  if (playerState.status !== 'playing') return;
  if (playerState.activeEngine === 'native' && typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.pause();
  } else if (playerState.activeEngine === 'cloud') {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'running') {
      void ctx.suspend().catch(() => {});
    }
  }
  setPlayerState({ status: 'paused' });
}

export function resumeSpeech(): void {
  if (playerState.status !== 'paused') return;
  if (playerState.activeEngine === 'native' && typeof window !== 'undefined' && 'speechSynthesis' in window) {
    window.speechSynthesis.resume();
  } else if (playerState.activeEngine === 'cloud') {
    const ctx = getAudioContext();
    if (ctx && ctx.state === 'suspended') {
      void ctx.resume().catch(() => {});
    }
  }
  setPlayerState({ status: 'playing' });
}

export function stopSpeech(): void {
  activeRunId++;
  pendingJumpIndex = null;
  speechQueue.length = 0;

  if (stopCurrentSentenceFn) {
    stopCurrentSentenceFn();
    stopCurrentSentenceFn = null;
  }
  if (activeSource) {
    try {
      activeSource.stop();
    } catch {
      // ignore
    }
    activeSource = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
  const ctx = getAudioContext();
  if (ctx && ctx.state === 'suspended') {
    void ctx.resume().catch(() => {});
  }
  setPlayerState({ ...INITIAL_PLAYER_STATE });
}

export function seekSpeechSentence(targetIndex: number): void {
  if (playerState.sentences.length === 0) return;
  const clamped = Math.max(0, Math.min(playerState.sentences.length - 1, Math.floor(targetIndex)));
  pendingJumpIndex = clamped;
  if (playerState.status === 'paused') {
    resumeSpeech();
  }
  stopCurrentSentenceFn?.();
}

export function skipSpeechSentence(delta: 1 | -1): void {
  if (playerState.sentences.length === 0) return;
  const current = Math.max(0, playerState.sentenceIndex);
  seekSpeechSentence(current + delta);
}

export function speakVietnamese(
  text: string,
  opts: {
    rate?: number;
    pitch?: number;
    volume?: number;
    voicePreset?: string;
    engineMode?: SpeechEngineMode;
    nativeVoiceURI?: string;
    playChimeFirst?: boolean;
    interruptCurrent?: boolean;
    staffToken?: string;
  } = {},
): void {
  const {
    rate = 1,
    pitch = 1,
    volume = 0.95,
    voicePreset = 'google-vi',
    engineMode = 'hybrid',
    nativeVoiceURI = '',
    playChimeFirst = false,
    interruptCurrent = false,
    staffToken,
  } = opts;

  const clean = cleanTextForSpeech(text);
  if (!clean) {
    if (playChimeFirst) playTingTingSound(volume);
    return;
  }

  const sentences = segmentVietnameseSentences(clean, 220);
  if (sentences.length === 0) return;

  if (interruptCurrent) {
    stopSpeech();
  }

  speechQueue.push({
    text: clean,
    sentences,
    rate,
    pitch,
    volume,
    voicePreset,
    engineMode,
    nativeVoiceURI,
    playChimeFirst,
    staffToken,
  });
  setPlayerState({ queuePending: speechQueue.length });
  void processSpeechQueue();
}

import { SpeechSpeed, VoiceEngineState } from '../types';

export type STTProviderKind = 'web_speech' | 'wispr_flow_api' | 'wispr_desktop';
export type RecognitionLanguage = 'en-IN' | 'hi-IN';

export interface STTAdapter {
  readonly name: string;
  isSupported(): boolean;
  setLanguage?(lang: RecognitionLanguage): void;
  pause?(): void;
  resume?(): void;
  start(callbacks: {
    onResult: (transcript: string, isFinal: boolean, confidence?: number) => void;
    onSpeechStart?: () => void;
    onError: (errorMessage: string) => void;
    onEnd: () => void;
  }): void;
  stop(): void;
}

export interface TTSAdapter {
  readonly name: string;
  isSupported(): boolean;
  getAvailableVoices(): SpeechSynthesisVoice[];
  getSelectedVoiceName(): string | null;
  setPreferredVoiceURI(voiceURI: string | null): void;
  speak(
    text: string,
    options: {
      rate: number;
      pitch?: number;
      volume?: number;
      lang?: string;
      onStart?: () => void;
      onEnd?: () => void;
    }
  ): void;
  cancel(): void;
}

interface BrowserSpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives?: number;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onspeechstart?: (() => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionAlternativeLike {
  transcript: string;
  confidence?: number;
}

interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: {
    length: number;
    [index: number]: {
      isFinal: boolean;
      length?: number;
      0: SpeechRecognitionAlternativeLike;
      [altIndex: number]: SpeechRecognitionAlternativeLike;
    };
  };
}

const DOMAIN_ASR_HINT_RE =
  /\b(?:suno\s+chai|chai|ramesh|kumar|venkat|dudh\s*wala|doodh\s*wala|balaji|laxmi|kirana|sharma|auto|rohan|rupees?|rupaye|confirm|cancel|camera|scanner|passbook|balance|kharcha)\b/i;

function selectBestTranscriptAlternative(result: {
  length?: number;
  0: SpeechRecognitionAlternativeLike;
  [altIndex: number]: SpeechRecognitionAlternativeLike;
}): string {
  const primary = result[0]?.transcript?.trim() ?? '';
  const altCount = typeof result.length === 'number' ? result.length : 1;
  if (altCount <= 1 || DOMAIN_ASR_HINT_RE.test(primary)) {
    return primary;
  }
  for (let i = 1; i < altCount; i += 1) {
    const candidate = result[i]?.transcript?.trim() ?? '';
    if (candidate && DOMAIN_ASR_HINT_RE.test(candidate)) {
      return candidate;
    }
  }
  return primary;
}

const MALE_VOICE_KEYWORDS = [
  'rishi',
  'daniel',
  'alex',
  'fred',
  'aaron',
  'albert',
  'arthur',
  'bruce',
  'junior',
  'ralph',
  'prabhat',
  'madhur',
  'hemant',
  'ravi',
  'david',
  'mark',
  'george',
  'ryan',
  'guy',
  'thomas',
  'oliver',
  'jamie',
  'male',
  'reed',
  'rocko',
  'sandy',
  'shelley',
  'grandpa',
  'eddy',
  'jester',
  'jacques',
];

const PREFERRED_FEMALE_KEYWORDS = [
  // Indian English / Hindi natural female voices first
  'veena',
  'lekha',
  'neerja',
  'swara',
  'heera',
  'priya',
  'kajal',
  'aditi',
  'raveena',
  'google हिन्दी',
  // High-quality natural English female voices
  'google uk english female',
  'samantha',
  'ava (enhanced)',
  'ava',
  'allison',
  'victoria',
  'karen',
  'moira',
  'tessa',
  'susan',
  'zira',
  'aria',
  'jenny',
  'sonia',
  'libby',
  'natasha',
  'siri',
  'female',
];

export function isLikelyMaleVoice(voice: Pick<SpeechSynthesisVoice, 'name'>): boolean {
  const lower = voice.name.toLowerCase();
  return MALE_VOICE_KEYWORDS.some((kw) => lower.includes(kw));
}

export function selectPreferredFemaleVoice(
  voices: SpeechSynthesisVoice[],
  preferredVoiceURI?: string | null
): SpeechSynthesisVoice | null {
  if (!voices.length) return null;

  if (preferredVoiceURI) {
    const exact = voices.find((v) => v.voiceURI === preferredVoiceURI);
    if (exact) return exact;
  }

  const nonMale = voices.filter((v) => !isLikelyMaleVoice(v));
  const pool = nonMale.length > 0 ? nonMale : voices;

  // Score each voice for female Indian / natural English fit
  let best: SpeechSynthesisVoice | null = null;
  let bestScore = -1;

  for (const voice of pool) {
    const lowerName = voice.name.toLowerCase();
    const lowerLang = voice.lang.toLowerCase();
    let score = 0;

    if (lowerLang === 'en-in' || lowerLang === 'hi-in') score += 50;
    else if (lowerLang.startsWith('en-')) score += 30;

    const femaleRank = PREFERRED_FEMALE_KEYWORDS.findIndex((kw) => lowerName.includes(kw));
    if (femaleRank >= 0) {
      score += 120 - femaleRank * 3;
    }

    if (/natural|neural|google|enhanced|premium/i.test(lowerName)) {
      score += 20;
    }
    if (!voice.localService) {
      score += 5;
    }

    if (score > bestScore) {
      bestScore = score;
      best = voice;
    }
  }

  return best ?? pool[0];
}

export class WebSpeechSTTAdapter implements STTAdapter {
  readonly name = 'Web Speech API (Browser STT)';
  private recognition: BrowserSpeechRecognition | null = null;
  private manuallyStopped = false;
  private pausedForTts = false;
  private suppressingAborted = false;
  private fatalError = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private lang: RecognitionLanguage = 'en-IN';
  private pendingInterim = '';
  private activeCallbacks: {
    onResult: (transcript: string, isFinal: boolean, confidence?: number) => void;
    onSpeechStart?: () => void;
    onError: (errorMessage: string) => void;
    onEnd: () => void;
  } | null = null;

  setLanguage(lang: RecognitionLanguage): void {
    const changed = this.lang !== lang;
    this.lang = lang;
    if (changed && this.activeCallbacks && !this.manuallyStopped && !this.pausedForTts && !this.fatalError) {
      // Restart active recognition so the new language (en-IN / hi-IN) applies immediately
      this.suppressingAborted = true;
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
      if (this.recognition) {
        const oldRec = this.recognition;
        this.recognition = null;
        try {
          oldRec.abort?.();
        } catch {
          try {
            oldRec.stop();
          } catch {
            // Ignore
          }
        }
      }
      this.restartTimer = setTimeout(() => {
        this.suppressingAborted = false;
        this.launchRecognition();
      }, 120);
    }
  }

  private getConstructor(): (new () => BrowserSpeechRecognition) | null {
    if (typeof window === 'undefined') return null;
    const win = window as unknown as Record<string, unknown>;
    return (
      (win.SpeechRecognition as (new () => BrowserSpeechRecognition) | undefined) ||
      (win.webkitSpeechRecognition as (new () => BrowserSpeechRecognition) | undefined) ||
      null
    );
  }

  isSupported(): boolean {
    return this.getConstructor() !== null;
  }

  private launchRecognition(): void {
    const callbacks = this.activeCallbacks;
    const Ctor = this.getConstructor();
    if (!callbacks || !Ctor || this.manuallyStopped || this.pausedForTts || this.fatalError) {
      return;
    }

    const rec = new Ctor();
    // Use continuous = false with clean auto-restart so Chrome/Google STT segments
    // en-IN / hi-IN utterances crisply without garbling Indian names across long buffers.
    rec.continuous = false;
    rec.interimResults = true;
    rec.lang = this.lang;
    rec.maxAlternatives = 3;

    let emittedFinalForInstance = false;

    rec.onspeechstart = () => {
      if (this.recognition !== rec || this.pausedForTts || this.manuallyStopped) return;
      callbacks.onSpeechStart?.();
    };

    rec.onresult = (event) => {
      if (this.recognition !== rec || this.pausedForTts || this.manuallyStopped) return;
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i];
        const transcript = selectBestTranscriptAlternative(res);
        const confidence = res[0]?.confidence;
        if (transcript) {
          if (res.isFinal) {
            this.pendingInterim = '';
            emittedFinalForInstance = true;
            callbacks.onResult(transcript, true, confidence);
          } else {
            this.pendingInterim = transcript;
            callbacks.onResult(transcript, false, confidence);
          }
        }
      }
    };

    rec.onerror = (event) => {
      // Browser SpeechRecognition fires 'aborted' during TTS pauses, language switches, or
      // internal lifecycle restarts — never surface a scary error banner for benign aborts.
      if (event.error === 'aborted' || event.error === 'no-speech') return;

      if (event.error === 'not-allowed' || event.error === 'audio-capture') {
        this.fatalError = true;
        callbacks.onError(
          event.error === 'not-allowed'
            ? 'Microphone permission denied. Allow mic access or dictate with Wispr Flow in the command box below.'
            : 'No working microphone detected. Dictate with Wispr Flow or type in the command box below.'
        );
        return;
      }

      if (event.error === 'network' || event.error === 'service-not-allowed') {
        this.fatalError = true;
        callbacks.onError(
          'Built-in browser SpeechRecognition could not connect (' +
            event.error +
            '). Use Wispr Flow Dictation in the command box below (auto-runs on speech!), or open in Google Chrome/Safari.'
        );
        return;
      }

      callbacks.onError(`Microphone recognition issue: ${event.error}`);
    };

    rec.onend = () => {
      // Ignore stale onend from a superseded recognition instance
      if (this.recognition && this.recognition !== rec) {
        return;
      }
      if (this.recognition === rec) {
        this.recognition = null;
      }

      // Flush any uncommitted interim speech if the utterance ended before isFinal
      if (
        !emittedFinalForInstance &&
        this.pendingInterim &&
        !this.manuallyStopped &&
        !this.pausedForTts &&
        !this.suppressingAborted
      ) {
        const flushed = this.pendingInterim;
        this.pendingInterim = '';
        callbacks.onResult(flushed, true);
      } else {
        this.pendingInterim = '';
      }

      if (this.manuallyStopped || this.fatalError) {
        callbacks.onEnd();
        return;
      }

      // Stay paused silently while TTS is speaking; resume() will relaunch after 300ms cooldown
      if (this.pausedForTts) {
        return;
      }

      // Cleanly auto-restart after each continuous=false utterance
      if (this.restartTimer) clearTimeout(this.restartTimer);
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.launchRecognition();
      }, 120);
    };

    this.recognition = rec;
    try {
      rec.start();
    } catch {
      this.recognition = null;
      this.fatalError = true;
      callbacks.onError('Could not start microphone recognition.');
      callbacks.onEnd();
    }
  }

  start(callbacks: {
    onResult: (transcript: string, isFinal: boolean, confidence?: number) => void;
    onSpeechStart?: () => void;
    onError: (errorMessage: string) => void;
    onEnd: () => void;
  }): void {
    const Ctor = this.getConstructor();
    if (!Ctor) {
      callbacks.onError(
        'Browser SpeechRecognition is not supported in this browser. Try Chrome/Safari, switch to Wispr Flow in Guardian & Settings, or use the command box below.'
      );
      callbacks.onEnd();
      return;
    }

    this.stop();
    this.manuallyStopped = false;
    this.pausedForTts = false;
    this.suppressingAborted = false;
    this.fatalError = false;
    this.pendingInterim = '';
    this.activeCallbacks = callbacks;

    this.launchRecognition();
  }

  pause(): void {
    if (this.manuallyStopped || this.pausedForTts) return;
    this.pausedForTts = true;
    this.suppressingAborted = true;
    this.pendingInterim = '';
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      try {
        rec.abort?.();
      } catch {
        try {
          rec.stop();
        } catch {
          // Ignore
        }
      }
    }
  }

  resume(): void {
    if (!this.pausedForTts || this.manuallyStopped || this.fatalError || !this.activeCallbacks) {
      return;
    }
    this.pausedForTts = false;
    this.suppressingAborted = false;
    this.launchRecognition();
  }

  stop(): void {
    this.manuallyStopped = true;
    this.pausedForTts = false;
    this.suppressingAborted = true;
    this.pendingInterim = '';
    this.activeCallbacks = null;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.recognition) {
      const rec = this.recognition;
      this.recognition = null;
      try {
        rec.stop();
      } catch {
        try {
          rec.abort?.();
        } catch {
          // Ignore
        }
      }
    }
  }
}

export function encodeFloat32To16kWavBase64(samples: Float32Array, inputSampleRate: number): string {
  const targetRate = 16000;
  const ratio = inputSampleRate / targetRate;
  const newLength = Math.max(1, Math.round(samples.length / ratio));
  const downsampled = new Float32Array(newLength);

  for (let i = 0; i < newLength; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(samples.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j += 1) {
      sum += samples[j];
      count += 1;
    }
    downsampled[i] = count > 0 ? sum / count : samples[Math.min(start, samples.length - 1)] || 0;
  }

  const buffer = new ArrayBuffer(44 + downsampled.length * 2);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + downsampled.length * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, targetRate, true);
  view.setUint32(28, targetRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, downsampled.length * 2, true);

  let offset = 44;
  for (let i = 0; i < downsampled.length; i += 1) {
    const s = Math.max(-1, Math.min(1, downsampled[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export class WisprFlowSTTAdapter implements STTAdapter {
  readonly name = 'Wispr Flow Voice Interface API (16kHz WAV)';
  private apiKey: string;
  private endpoint: string;
  private mediaStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private processor: ScriptProcessorNode | null = null;
  private recordedChunks: Float32Array[] = [];
  private active = false;
  private onCompleteCallbacks: {
    onResult: (transcript: string, isFinal: boolean) => void;
    onError: (errorMessage: string) => void;
    onEnd: () => void;
  } | null = null;

  constructor(options?: { apiKey?: string; endpoint?: string }) {
    this.apiKey = options?.apiKey ?? '';
    this.endpoint = options?.endpoint ?? '/api/wispr';
  }

  setApiKey(key: string): void {
    this.apiKey = key.trim();
  }

  isSupported(): boolean {
    return (
      typeof navigator !== 'undefined' &&
      Boolean(navigator.mediaDevices?.getUserMedia) &&
      typeof AudioContext !== 'undefined'
    );
  }

  async start(callbacks: {
    onResult: (transcript: string, isFinal: boolean) => void;
    onError: (errorMessage: string) => void;
    onEnd: () => void;
  }): Promise<void> {
    if (!this.apiKey) {
      callbacks.onError(
        'Wispr Flow API token is not set. Add your Wispr Flow API key/JWT in Guardian & Settings, or switch to Wispr Flow Desktop Dictation / Web Speech API.'
      );
      callbacks.onEnd();
      return;
    }

    if (!this.isSupported()) {
      callbacks.onError('Microphone audio capture is unavailable in this browser.');
      callbacks.onEnd();
      return;
    }

    this.recordedChunks = [];
    this.onCompleteCallbacks = callbacks;
    this.active = true;

    try {
      this.mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      this.audioCtx = new AudioContext();
      const source = this.audioCtx.createMediaStreamSource(this.mediaStream);
      this.processor = this.audioCtx.createScriptProcessor(4096, 1, 1);

      this.processor.onaudioprocess = (event) => {
        if (!this.active) return;
        const input = event.inputBuffer.getChannelData(0);
        this.recordedChunks.push(new Float32Array(input));
      };

      source.connect(this.processor);
      this.processor.connect(this.audioCtx.destination);
    } catch (err) {
      this.active = false;
      callbacks.onError(
        err instanceof Error
          ? `Wispr Flow mic error: ${err.message}`
          : 'Could not access microphone for Wispr Flow.'
      );
      callbacks.onEnd();
    }
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;

    const sampleRate = this.audioCtx?.sampleRate ?? 44100;
    this.processor?.disconnect();
    this.processor = null;
    this.mediaStream?.getTracks().forEach((t) => t.stop());
    this.mediaStream = null;
    void this.audioCtx?.close();
    this.audioCtx = null;

    const callbacks = this.onCompleteCallbacks;
    this.onCompleteCallbacks = null;
    const chunks = this.recordedChunks;
    this.recordedChunks = [];

    if (!callbacks || chunks.length === 0) {
      callbacks?.onEnd();
      return;
    }

    const totalLen = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Float32Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.length;
    }

    const base64Audio = encodeFloat32To16kWavBase64(merged, sampleRate);
    void this.transcribeWithWispr(base64Audio, callbacks);
  }

  private async transcribeWithWispr(
    base64Audio: string,
    callbacks: {
      onResult: (transcript: string, isFinal: boolean) => void;
      onError: (errorMessage: string) => void;
      onEnd: () => void;
    }
  ): Promise<void> {
    try {
      const response = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          audio: base64Audio,
          language: ['en', 'hi'],
          context: {
            app: { name: 'ChaiPe', type: 'other' },
            dictionary_context: [
              'Suno Chai',
              'ChaiPe',
              'bhejo',
              'kharcha',
              'rupaye',
              'Dudh wala bhaiya',
              'Laxmi Kirana',
              'Auto bhaiya',
              'Rohan',
            ],
          },
        }),
      });

      if (!response.ok) {
        const errTxt = await response.text().catch(() => '');
        callbacks.onError(
          `Wispr Flow API returned ${response.status}${errTxt ? `: ${errTxt.slice(0, 120)}` : ''}.`
        );
        callbacks.onEnd();
        return;
      }

      const data = (await response.json()) as { text?: string };
      if (data.text && data.text.trim()) {
        callbacks.onResult(data.text.trim(), true);
      } else {
        callbacks.onError('Wispr Flow did not detect clear speech. Please try again.');
      }
    } catch (err) {
      callbacks.onError(
        err instanceof Error
          ? `Wispr Flow request failed (${err.message}). If blocked by CORS in browser, use Wispr Flow Desktop Dictation or a local proxy.`
          : 'Wispr Flow transcription request failed.'
      );
    } finally {
      callbacks.onEnd();
    }
  }
}

export class WebSpeechTTSAdapter implements TTSAdapter {
  readonly name = 'Web Speech Female Voice (Natural Pitch + Speed Control)';
  private preferredVoiceURI: string | null = null;
  private currentUtterance: SpeechSynthesisUtterance | null = null;

  isSupported(): boolean {
    return typeof window !== 'undefined' && 'speechSynthesis' in window;
  }

  getAvailableVoices(): SpeechSynthesisVoice[] {
    if (!this.isSupported()) return [];
    try {
      return window.speechSynthesis.getVoices();
    } catch {
      return [];
    }
  }

  setPreferredVoiceURI(voiceURI: string | null): void {
    this.preferredVoiceURI = voiceURI;
  }

  getSelectedVoiceName(): string | null {
    const selected = selectPreferredFemaleVoice(
      this.getAvailableVoices(),
      this.preferredVoiceURI
    );
    return selected ? `${selected.name} (${selected.lang})` : null;
  }

  speak(
    text: string,
    options: {
      rate: number;
      pitch?: number;
      volume?: number;
      lang?: string;
      onStart?: () => void;
      onEnd?: () => void;
    }
  ): void {
    if (!this.isSupported()) {
      options.onEnd?.();
      return;
    }
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
      const utterance = new SpeechSynthesisUtterance(text);
      const voices = this.getAvailableVoices();
      const chosenVoice = selectPreferredFemaleVoice(voices, this.preferredVoiceURI);

      if (chosenVoice) {
        utterance.voice = chosenVoice;
        utterance.lang = chosenVoice.lang || options.lang || 'en-IN';
      } else {
        utterance.lang = options.lang ?? 'en-IN';
      }

      utterance.rate = options.rate;
      if (typeof options.volume === 'number') {
        utterance.volume = Math.max(0, Math.min(1, options.volume));
      }
      // Slightly warmer female pitch; gently lift if fallback voice wasn't explicitly female
      const isExplicitFemale =
        chosenVoice &&
        PREFERRED_FEMALE_KEYWORDS.some((kw) => chosenVoice.name.toLowerCase().includes(kw));
      utterance.pitch = options.pitch ?? (isExplicitFemale ? 1.06 : 1.16);

      // Hold a reference until speech completes so browser GC never collects the utterance mid-sentence
      this.currentUtterance = utterance;
      utterance.onstart = () => {
        options.onStart?.();
      };
      utterance.onend = () => {
        if (this.currentUtterance === utterance) {
          this.currentUtterance = null;
        }
        options.onEnd?.();
      };
      utterance.onerror = () => {
        if (this.currentUtterance === utterance) {
          this.currentUtterance = null;
        }
        options.onEnd?.();
      };
      window.speechSynthesis.speak(utterance);
    } catch {
      this.currentUtterance = null;
      options.onEnd?.();
    }
  }

  cancel(): void {
    if (!this.isSupported()) return;
    this.currentUtterance = null;
    try {
      if (window.speechSynthesis.speaking || window.speechSynthesis.pending) {
        window.speechSynthesis.cancel();
      }
    } catch {
      // Ignore
    }
  }
}

export function speedToRate(speed: SpeechSpeed): number {
  switch (speed) {
    case 'slow':
      return 0.65;
    case 'fast':
      return 0.98;
    case 'normal':
    default:
      return 0.82;
  }
}

export function redactSensitiveDetailsForSpeaker(text: string): string {
  // Pure or prefixed balance readout -> keep exact balance off the speaker
  let out = text.replace(
    /Your (?:ChaiPe|PipoPay) demo wallet balance is\s+₹[\d,.]+\.?/gi,
    'Wallet balance is shown on screen. Turn on Private Earphone Mode to hear sensitive balances privately.'
  );

  return out
    .replace(
      /Your (?:remaining demo wallet|updated) balance is\s+₹[\d,.]+\.?/gi,
      'Remaining balance is shown privately on screen.'
    )
    .replace(
      /Your (?:wallet|demo) balance is\s+₹[\d,.]+/gi,
      'Your wallet balance is insufficient'
    )
    .replace(/You (?:currently )?have\s+₹[\d,.]+/gi, 'Your balance is lower')
    .replace(/,\s*UPI ID\s+[a-zA-Z0-9._-]+@[a-zA-Z0-9]+/gi, '')
    .replace(/\b[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}\b/g, 'saved UPI ID');
}

export const POST_TTS_RESUME_DELAY_MS = 300;

export class VoiceEngine {
  private stt: STTAdapter;
  private tts: TTSAdapter;
  private state: VoiceEngineState = 'DORMANT';
  private speechSpeed: SpeechSpeed = 'normal';
  private recognitionLang: RecognitionLanguage = 'en-IN';
  private privateEarphoneMode = true;
  private publicReceiptAnnouncement = true;
  private lastSpokenText = '';
  private lastSpokenKey = '';
  private lastSpokenAt = 0;
  private readonly duplicateSpeakWindowMs = 2500;
  private isSpeaking = false;
  private sttPausedForTts = false;
  private listeningDesired = false;
  private suppressEchoUntil = 0;
  private speakFailsafeTimer: ReturnType<typeof setTimeout> | null = null;
  private resumeAfterTtsTimer: ReturnType<typeof setTimeout> | null = null;
  private ttsQueue: Array<{ text: string; volume?: number }> = [];
  private activeUtteranceId = 0;
  private activeUtteranceIsCritical = false;
  private onQueueCompleteCallback: (() => void) | null = null;
  private onStateChange?: (state: VoiceEngineState) => void;
  private onAriaAnnounce?: (text: string) => void;

  constructor(options?: {
    stt?: STTAdapter;
    tts?: TTSAdapter;
    enableBargeIn?: boolean;
    onStateChange?: (state: VoiceEngineState) => void;
    onAriaAnnounce?: (text: string) => void;
  }) {
    this.stt = options?.stt ?? new WebSpeechSTTAdapter();
    this.tts = options?.tts ?? new WebSpeechTTSAdapter();
    this.onStateChange = options?.onStateChange;
    this.onAriaAnnounce = options?.onAriaAnnounce;
  }

  setBargeInEnabled(_enabled: boolean): void {
    // No-op: SpeechRecognition is always paused during speak() to prevent speaker self-cancellation.
  }

  setSTTAdapter(adapter: STTAdapter): void {
    this.listeningDesired = false;
    this.clearResumeTimer();
    this.stt.stop();
    this.stt = adapter;
    this.stt.setLanguage?.(this.recognitionLang);
  }

  setRecognitionLanguage(lang: RecognitionLanguage): void {
    this.recognitionLang = lang;
    this.stt.setLanguage?.(lang);
  }

  getTTSAdapter(): TTSAdapter {
    return this.tts;
  }

  getState(): VoiceEngineState {
    return this.state;
  }

  setState(next: VoiceEngineState): void {
    if (this.state !== next) {
      this.state = next;
      this.onStateChange?.(next);
    }
  }

  setSpeechSpeed(speed: SpeechSpeed): void {
    this.speechSpeed = speed;
  }

  setPrivateEarphoneMode(enabled: boolean): void {
    this.privateEarphoneMode = enabled;
  }

  setPublicReceiptAnnouncement(enabled: boolean): void {
    this.publicReceiptAnnouncement = enabled;
  }

  getLastSpokenText(): string {
    return this.lastSpokenText;
  }

  isSpeakingLockActive(): boolean {
    return this.isSpeaking;
  }

  isCurrentlySpeakingOrCoolingDown(): boolean {
    return this.isSpeaking || Date.now() < this.suppressEchoUntil;
  }

  isSTTSupported(): boolean {
    return this.stt.isSupported();
  }

  isTTSSupported(): boolean {
    return this.tts.isSupported();
  }

  getAdapterNames(): { stt: string; tts: string } {
    return { stt: this.stt.name, tts: this.tts.name };
  }

  private clearResumeTimer(): void {
    if (this.resumeAfterTtsTimer) {
      clearTimeout(this.resumeAfterTtsTimer);
      this.resumeAfterTtsTimer = null;
    }
  }

  private clearFailsafeTimer(): void {
    if (this.speakFailsafeTimer) {
      clearTimeout(this.speakFailsafeTimer);
      this.speakFailsafeTimer = null;
    }
  }

  private pauseSttForSpeech(): void {
    if (this.listeningDesired && !this.sttPausedForTts) {
      this.sttPausedForTts = true;
      this.stt.pause?.();
    }
  }

  private scheduleSttResumeAfterTts(): void {
    this.clearResumeTimer();
    if (!this.listeningDesired) return;
    this.resumeAfterTtsTimer = setTimeout(() => {
      this.resumeAfterTtsTimer = null;
      if (this.listeningDesired && !this.isSpeaking) {
        this.sttPausedForTts = false;
        this.stt.resume?.();
      }
    }, POST_TTS_RESUME_DELAY_MS);
  }

  private markSpeakingStarted(
    estimatedMs: number,
    utteranceId: number,
    keepMicOpen = false
  ): void {
    this.clearResumeTimer();
    if (!this.isSpeaking) {
      this.isSpeaking = true;
      if (!keepMicOpen) {
        this.pauseSttForSpeech();
      }
    }
    this.clearFailsafeTimer();
    // Failsafe in case browser SpeechSynthesis never fires onend
    this.speakFailsafeTimer = setTimeout(() => {
      if (utteranceId !== this.activeUtteranceId) return;
      this.speakFailsafeTimer = null;
      this.handleUtteranceComplete(utteranceId);
    }, estimatedMs);
  }

  private keepMicOpenForQueue = false;

  private markSpeakingEnded(scheduleResume = true): void {
    this.clearFailsafeTimer();
    this.isSpeaking = false;
    this.keepMicOpenForQueue = false;
    this.activeUtteranceIsCritical = false;
    this.suppressEchoUntil = Date.now() + POST_TTS_RESUME_DELAY_MS;
    if (scheduleResume) {
      this.scheduleSttResumeAfterTts();
    }
  }

  private handleUtteranceComplete(utteranceId: number): void {
    if (utteranceId !== this.activeUtteranceId) return;
    this.clearFailsafeTimer();
    if (this.ttsQueue.length > 0) {
      this.playNextInQueue();
      return;
    }
    const cb = this.onQueueCompleteCallback;
    this.onQueueCompleteCallback = null;
    this.markSpeakingEnded(true);
    cb?.();
  }

  private playNextInQueue(): void {
    const next = this.ttsQueue.shift();
    if (!next) {
      const cb = this.onQueueCompleteCallback;
      this.onQueueCompleteCallback = null;
      this.markSpeakingEnded(true);
      cb?.();
      return;
    }
    const utteranceId = ++this.activeUtteranceId;
    const estimatedMs = Math.min(
      18000,
      Math.max(2500, Math.round((next.text.length * 90) / speedToRate(this.speechSpeed)))
    );
    this.markSpeakingStarted(estimatedMs, utteranceId, this.keepMicOpenForQueue);
    this.tts.speak(next.text, {
      rate: speedToRate(this.speechSpeed),
      volume: next.volume,
      lang: this.recognitionLang,
      onStart: () => {
        if (!this.keepMicOpenForQueue && utteranceId === this.activeUtteranceId) {
          this.pauseSttForSpeech();
        }
      },
      onEnd: () => this.handleUtteranceComplete(utteranceId),
    });
  }

  speak(
    text: string,
    options?: {
      privateSensitive?: boolean;
      forceSpeak?: boolean;
      queue?: boolean;
      speakKey?: string;
      critical?: boolean;
    }
  ): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    const dedupeKey = (options?.speakKey ?? trimmed).toLowerCase();
    const now = Date.now();
    if (
      !options?.forceSpeak &&
      !options?.queue &&
      dedupeKey === this.lastSpokenKey &&
      (this.isSpeaking || now - this.lastSpokenAt < this.duplicateSpeakWindowMs)
    ) {
      return;
    }

    this.lastSpokenKey = dedupeKey;
    this.lastSpokenAt = now;
    this.lastSpokenText = trimmed;
    this.onAriaAnnounce?.(trimmed);

    const textToSpeak =
      options?.privateSensitive && !this.privateEarphoneMode && !options?.forceSpeak
        ? redactSensitiveDetailsForSpeaker(trimmed)
        : trimmed;

    // Gentle private volume when speaking sensitive info in Private Earphone Mode
    const volume = options?.privateSensitive && this.privateEarphoneMode ? 0.8 : 1.0;

    if (!options?.queue) {
      this.ttsQueue = [];
      this.onQueueCompleteCallback = null;
      const isCritical = Boolean(options?.critical);
      this.activeUtteranceIsCritical = isCritical;
      // Always pause/abort SpeechRecognition during speak(...) so speaker audio never triggers self-interruption
      this.keepMicOpenForQueue = false;
      this.activeUtteranceId += 1;
      this.clearFailsafeTimer();
      this.clearResumeTimer();
      this.pauseSttForSpeech();
      this.tts.cancel();
      this.ttsQueue.push({ text: textToSpeak, volume });
      this.playNextInQueue();
      return;
    }

    this.ttsQueue.push({ text: textToSpeak, volume });
    if (!this.isSpeaking) {
      this.playNextInQueue();
    }
  }

  speakSequence(
    items: Array<{ text: string; privateSensitive?: boolean }>,
    options?: { onComplete?: () => void; allowVoiceBargeIn?: boolean }
  ): void {
    if (items.length === 0) {
      options?.onComplete?.();
      return;
    }

    const joined = items.map((i) => i.text).join(' ');
    this.lastSpokenText = joined;
    this.onAriaAnnounce?.(joined);

    this.ttsQueue = [];
    this.activeUtteranceId += 1;
    this.clearFailsafeTimer();
    this.clearResumeTimer();
    this.activeUtteranceIsCritical = false;
    this.keepMicOpenForQueue = Boolean(options?.allowVoiceBargeIn);
    if (!this.keepMicOpenForQueue) {
      this.pauseSttForSpeech();
    }
    this.tts.cancel();
    this.onQueueCompleteCallback = options?.onComplete ?? null;

    for (const item of items) {
      const textToSpeak =
        item.privateSensitive && !this.privateEarphoneMode
          ? redactSensitiveDetailsForSpeaker(item.text)
          : item.text;
      const volume = item.privateSensitive && this.privateEarphoneMode ? 0.8 : 1.0;
      this.ttsQueue.push({ text: textToSpeak, volume });
    }

    this.playNextInQueue();
  }

  speakPublicReceiptIfEnabled(amount?: number): void {
    if (!this.publicReceiptAnnouncement) return;
    const receiptText =
      typeof amount === 'number' && amount > 0
        ? `Payment of ₹${amount} paid. Transaction completed.`
        : 'Payment successful. Transaction completed.';
    this.ttsQueue.push({ text: receiptText, volume: 1.0 });
    if (!this.isSpeaking) {
      this.playNextInQueue();
    }
  }

  repeatLast(): string {
    if (!this.lastSpokenText) {
      const msg = 'Nothing has been spoken yet. Say Scan QR or Check balance to start.';
      this.speak(msg);
      return msg;
    }
    this.speak(this.lastSpokenText, { forceSpeak: true });
    return this.lastSpokenText;
  }

  startListening(callbacks: {
    onTranscript: (text: string, isFinal: boolean) => void;
    onBargeIn?: () => void;
    onError: (msg: string) => void;
  }): void {
    this.ttsQueue = [];
    this.activeUtteranceId += 1;
    this.tts.cancel();
    this.markSpeakingEnded(false);
    this.sttPausedForTts = false;
    this.suppressEchoUntil = 0;
    this.listeningDesired = true;
    this.setState('LISTENING');
    this.stt.start({
      onSpeechStart: () => {
        // Intentionally never cancel speechSynthesis on onspeechstart so speaker audio cannot cut off TTS mid-sentence
      },
      onResult: (transcript, isFinal) => {
        const tClean = transcript.trim().toLowerCase();
        if (this.activeUtteranceIsCritical && this.isCurrentlySpeakingOrCoolingDown()) {
          return;
        }
        if (this.isCurrentlySpeakingOrCoolingDown()) {
          // Only Passbook speakSequence({ allowVoiceBargeIn: true }) listens during playback,
          // and only an explicit final "Stop" / "Stop reading" voice command stops Passbook reading.
          if (this.keepMicOpenForQueue && isFinal && isStopReadingBargeIn(transcript)) {
            const lastLower = (this.lastSpokenText || '').toLowerCase();
            const isSelfEcho = tClean.length >= 4 && Boolean(lastLower) && lastLower.includes(tClean);
            if (!isSelfEcho) {
              this.stopSpeech();
              callbacks.onBargeIn?.();
              callbacks.onTranscript(transcript, isFinal);
            }
            return;
          }

          const looksLikeSelfConfirmation =
            /\b(yes|yeah|yep|haan|hanji|confirm|theek\s+hai|sahi\s+hai|kar\s+do|approve|within\s+30\s+seconds)\b/i.test(
              transcript
            );
          const looksLikeSelfEcho =
            tClean.length >= 4 &&
            Boolean(this.lastSpokenText) &&
            this.lastSpokenText.toLowerCase().includes(tClean);
          const isUrgentCancel =
            isFinal && (isExplicitCancelBargeIn(transcript) || isStopReadingBargeIn(transcript));
          if (!isFinal || ((looksLikeSelfConfirmation || looksLikeSelfEcho) && !isUrgentCancel)) {
            return;
          }
        }
        callbacks.onTranscript(transcript, isFinal);
      },
      onError: (msg) => {
        callbacks.onError(msg);
      },
      onEnd: () => {
        this.listeningDesired = false;
        this.clearResumeTimer();
        if (this.state === 'LISTENING') {
          this.setState('DORMANT');
        }
      },
    });
  }

  stopListening(): void {
    this.listeningDesired = false;
    this.sttPausedForTts = false;
    this.clearResumeTimer();
    this.stt.stop();
    this.setState('DORMANT');
  }

  stopSpeech(): void {
    this.ttsQueue = [];
    this.onQueueCompleteCallback = null;
    this.activeUtteranceId += 1;
    this.tts.cancel();
    this.markSpeakingEnded(true);
  }
}

export const UTTERANCE_SILENCE_BUFFER_MS = 3500;
export const PRE_EXECUTION_GRACE_MS = 3000;
export const SESSION_INACTIVITY_TIMEOUT_MS = 30_000;

export function isSessionSleepPhrase(text: string): boolean {
  const cleaned = text.trim().toLowerCase();
  if (!cleaned) return false;
  return /^(?:(?:(?:hey|hi|ok|okay|suno)\s+)?(?:chai|chay|chaie)[,\s]+)?(?:go\s+to\s+sleep|sleep(?:\s+mode)?|stop\s+listening|stop\s+(?:the\s+)?mic(?:rophone)?|turn\s+off\s+(?:the\s+)?mic(?:rophone)?|mic\s+band\s+karo|band\s+karo\s+mic|(?:good\s*)?bye(?:\s+(?:chai|chay|chaie))?|so\s+jao)[.!?\s]*$/i.test(
    cleaned
  );
}

export interface WakeSessionGateDecision {
  allowed: boolean;
  nextSessionAwake: boolean;
}

export function evaluateWakeSessionGate(params: {
  text: string;
  isVoice: boolean;
  requireWakeWord: boolean;
  isSessionAwake: boolean;
  isIdle: boolean;
  isSubViewOpen: boolean;
  hasWakeWord: boolean;
}): WakeSessionGateDecision {
  const { text, isVoice, requireWakeWord, isSessionAwake, isIdle, isSubViewOpen, hasWakeWord } =
    params;
  if (isSessionSleepPhrase(text)) {
    return { allowed: true, nextSessionAwake: false };
  }
  if (hasWakeWord) {
    return { allowed: true, nextSessionAwake: true };
  }
  if (!isVoice || !requireWakeWord || isSessionAwake || !isIdle || isSubViewOpen) {
    return { allowed: true, nextSessionAwake: isSessionAwake };
  }
  return { allowed: false, nextSessionAwake: false };
}

export function isStopReadingBargeIn(text: string): boolean {
  const cleaned = text.trim().toLowerCase();
  if (cleaned.replace(/[^a-z0-9\u0900-\u097F]/gi, '').length < 2) {
    return false;
  }
  return (
    /(?:stop\s+reading|reading\s+band\s+karo|padhna\s+band\s+karo|पढ़ना\s+बंद\s+करो)/i.test(
      cleaned
    ) || /^(?:stop|ruko|bas|bas\s+karo|रुको|बस)$/i.test(cleaned)
  );
}

export function isExplicitCancelBargeIn(text: string): boolean {
  const cleaned = text.trim().toLowerCase();
  if (cleaned.replace(/[^a-z0-9\u0900-\u097F]/gi, '').length < 2) {
    return false;
  }
  return (
    /^(?:cancel|cancelled|canceled|cancel\s+payment|nahi|band\s+karo|stop\s+payment|stop\s+reading|ruko|abort|mat\s+bhejo|कैंसल|रद्द|रुको|मत\s+भेजो|नहीं)$/i.test(
      cleaned
    ) ||
    /\b(?:cancel\s+payment|stop\s+payment|stop\s+reading|mat\s+bhejo|band\s+karo)\b/i.test(cleaned)
  );
}

export interface UtteranceBufferState {
  active: boolean;
  text: string;
  deadlineAt: number | null;
}

export class UtteranceBuffer {
  private committedSegments: string[] = [];
  private currentInterim = '';
  private silenceTimer: ReturnType<typeof setTimeout> | null = null;
  private deadlineAt: number | null = null;
  private readonly silenceMs: number;
  private readonly onFlush: (combinedTranscript: string) => void;
  private readonly onUrgentCancel?: (phrase: string) => void;
  private readonly onStateChange?: (state: UtteranceBufferState) => void;

  constructor(options: {
    silenceMs?: number;
    onFlush: (combinedTranscript: string) => void;
    onUrgentCancel?: (phrase: string) => void;
    onStateChange?: (state: UtteranceBufferState) => void;
  }) {
    this.silenceMs = options.silenceMs ?? UTTERANCE_SILENCE_BUFFER_MS;
    this.onFlush = options.onFlush;
    this.onUrgentCancel = options.onUrgentCancel;
    this.onStateChange = options.onStateChange;
  }

  pushChunk(transcript: string, isFinal: boolean): void {
    const trimmed = transcript.trim();
    // Ignore empty or punctuation-only noise
    if (trimmed.replace(/[^a-z0-9\u0900-\u097F]/gi, '').length < 2) {
      return;
    }

    if (isExplicitCancelBargeIn(trimmed) && this.onUrgentCancel) {
      this.clear();
      this.onUrgentCancel(trimmed);
      return;
    }

    if (isFinal) {
      const last = this.committedSegments[this.committedSegments.length - 1];
      if (last) {
        const lastLower = last.toLowerCase();
        const trimmedLower = trimmed.toLowerCase();
        if (lastLower === trimmedLower) {
          this.currentInterim = '';
        } else if (trimmedLower.startsWith(lastLower)) {
          this.committedSegments[this.committedSegments.length - 1] = trimmed;
          this.currentInterim = '';
        } else {
          this.committedSegments.push(trimmed);
          this.currentInterim = '';
        }
      } else {
        this.committedSegments.push(trimmed);
        this.currentInterim = '';
      }
    } else {
      this.currentInterim = trimmed;
    }

    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
    }
    this.deadlineAt = Date.now() + this.silenceMs;
    this.onStateChange?.({
      active: true,
      text: this.getCombinedText(),
      deadlineAt: this.deadlineAt,
    });
    this.silenceTimer = setTimeout(() => {
      this.flushNow();
    }, this.silenceMs);
  }

  getCombinedText(): string {
    const parts = [...this.committedSegments];
    if (this.currentInterim) {
      const last = parts[parts.length - 1]?.toLowerCase() ?? '';
      const interimLower = this.currentInterim.toLowerCase();
      if (last && interimLower.startsWith(last)) {
        parts[parts.length - 1] = this.currentInterim;
      } else if (interimLower !== last) {
        parts.push(this.currentInterim);
      }
    }
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  isBuffering(): boolean {
    return this.silenceTimer !== null;
  }

  flushNow(): string {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    const combined = this.getCombinedText();
    this.committedSegments = [];
    this.currentInterim = '';
    this.deadlineAt = null;
    this.onStateChange?.({ active: false, text: '', deadlineAt: null });
    if (combined) {
      this.onFlush(combined);
    }
    return combined;
  }

  clear(): void {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
    this.committedSegments = [];
    this.currentInterim = '';
    this.deadlineAt = null;
    this.onStateChange?.({ active: false, text: '', deadlineAt: null });
  }
}

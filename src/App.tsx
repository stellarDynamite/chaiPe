import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  BookUser,
  Building2,
  Camera,
  CheckCircle2,
  Headphones,
  Home,
  Mic,
  QrCode,
  Repeat,
  Send,
  Settings,
  ShieldCheck,
  Smartphone,
  User,
  Volume2,
  VolumeX,
  Wallet,
} from 'lucide-react';
import { ExpensesTab } from './components/ExpensesTab';
import { GuardianDrawer } from './components/GuardianDrawer';
import { FraudBadge, QrScannerDrawer } from './components/QrScannerDrawer';
import { SavedContactsTab } from './components/SavedContactsTab';
import { SettingsTab } from './components/SettingsTab';
import {
  deleteContact,
  loadContacts,
  resetContactsToDemo,
  saveOrRenameContact,
  setContactBlockedStatus,
} from './modules/contactDirectory';
import { loadGuardianConfig, saveGuardianConfig } from './modules/guardianService';
import { verifyUserPresenceWithPasskey } from './modules/paymentService';
import {
  buildAiNluRequestContext,
  CONFIRMATION_TIMEOUT_MS,
  createInitialSnapshot,
  finalizeSimulatedPayment,
  handleQrScanned,
  resolveGuardianDecision,
  StateMachineSnapshot,
  transitionWithAiNlu,
  transitionWithIntent,
} from './modules/stateMachine';
import {
  getEnvGeminiApiKey,
  loadSavedGeminiApiKey,
  NO_GEMINI_KEY_MESSAGE,
  routeWithAiNlu,
  routeWithLocalFuzzyFallback,
  saveGeminiApiKey,
  testGeminiConnection,
} from './modules/aiNluService';
import {
  containsChaiWakeWord,
  isStartCameraCommand,
  isStopCameraCommand,
  stripWakeWordsAndPoliteFillers,
} from './modules/intentClassifier';
import { formatTransactionsForSpeech } from './modules/expenseAnalytics';
import { playQrDetectedTone } from './modules/qrScanner';
import {
  evaluateWakeSessionGate,
  isExplicitCancelBargeIn,
  isSessionSleepPhrase,
  isStopReadingBargeIn,
  PRE_EXECUTION_GRACE_MS,
  RecognitionLanguage,
  SESSION_INACTIVITY_TIMEOUT_MS,
  STTProviderKind,
  UTTERANCE_SILENCE_BUFFER_MS,
  UtteranceBuffer,
  UtteranceBufferState,
  VoiceEngine,
  WebSpeechSTTAdapter,
  WisprFlowSTTAdapter,
} from './modules/voiceEngine';
import {
  hasProcessedIdempotencyKey,
  loadBalance,
  loadTransactions,
  resetDemoWallet,
  syncNicknameToTransactions,
} from './modules/walletStore';
import {
  AiConversationTurn,
  ConversationMessage,
  FraudAssessment,
  GuardianConfig,
  SavedContact,
  SpeechSpeed,
  TransactionRecord,
  VoiceEngineState,
} from './types';

type ActiveTab = 'home' | 'contacts' | 'expenses' | 'settings';

const HOME_SAMPLE_COMMANDS = [
  'Scan QR',
  'Check balance',
  'Aaj ka kharcha',
  'Save this as Kirana store',
  'Set limit to 1000',
];

function createMessage(
  sender: ConversationMessage['sender'],
  text: string,
  privateSensitive = false
): ConversationMessage {
  return {
    id: `msg_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    sender,
    text,
    privateSensitive,
    timestamp: new Date().toLocaleTimeString('en-IN', {
      hour: '2-digit',
      minute: '2-digit',
    }),
  };
}

function playActivationChime(): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(660, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(990, ctx.currentTime + 0.12);
    gain.gain.setValueAtTime(0.08, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.16);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.16);
    setTimeout(() => void ctx.close(), 250);
  } catch {
    // Ignore audio context restriction
  }
}

export function App() {
  const [activeTab, setActiveTab] = useState<ActiveTab>('home');
  const [voiceState, setVoiceState] = useState<VoiceEngineState>('DORMANT');
  const [ariaLiveText, setAriaLiveText] = useState(
    'ChaiPe ready. Say Suno Chai after activating the mic, or press Spacebar.'
  );

  const [seniorGuidedMode, setSeniorGuidedMode] = useState(false);
  const [privateEarphoneMode, setPrivateEarphoneMode] = useState(true);
  const [publicReceiptAnnouncement, setPublicReceiptAnnouncement] = useState(true);
  const [speechSpeed, setSpeechSpeed] = useState<SpeechSpeed>('normal');
  const [recognitionLang, setRecognitionLang] = useState<RecognitionLanguage>('en-IN');
  const [sttProvider, setSttProvider] = useState<STTProviderKind>('web_speech');
  const [wisprApiKey, setWisprApiKey] = useState<string>(() => {
    try {
      return sessionStorage.getItem('pipopay_wispr_key') ?? '';
    } catch {
      return '';
    }
  });
  const envGeminiKeyConfigured = Boolean(getEnvGeminiApiKey());
  const [geminiApiKey, setGeminiApiKey] = useState<string>(() => loadSavedGeminiApiKey());
  const geminiApiKeyRef = useRef(geminiApiKey);
  geminiApiKeyRef.current = geminiApiKey;
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [showGeminiKey, setShowGeminiKey] = useState(false);
  const [aiRoutingBusy, setAiRoutingBusy] = useState(false);
  const [nluEngineSource, setNluEngineSource] = useState<'gemini' | 'local_fallback'>(() =>
    loadSavedGeminiApiKey() || getEnvGeminiApiKey() ? 'gemini' : 'local_fallback'
  );
  const [aiConnectionStatus, setAiConnectionStatus] = useState<{
    state: 'idle' | 'testing' | 'connected' | 'error';
    message: string;
  }>(() => {
    const hasKey = Boolean(loadSavedGeminiApiKey() || getEnvGeminiApiKey());
    return {
      state: hasKey ? 'testing' : 'idle',
      message: hasKey
        ? 'Checking Gemini 3.5 Flash-Lite...'
        : NO_GEMINI_KEY_MESSAGE,
    };
  });
  const nluRequestSeqRef = useRef(0);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [selectedVoiceURI, setSelectedVoiceURI] = useState<string | null>(null);
  const [activeVoiceLabel, setActiveVoiceLabel] = useState<string | null>(null);

  const [guardianConfig, setGuardianConfig] = useState<GuardianConfig>(() =>
    loadGuardianConfig()
  );
  const [balance, setBalance] = useState<number>(() => loadBalance());
  const [transactions, setTransactions] = useState<TransactionRecord[]>(() =>
    loadTransactions()
  );
  const [contacts, setContacts] = useState<SavedContact[]>(() => loadContacts());

  const [machine, setMachine] = useState<StateMachineSnapshot>(() =>
    createInitialSnapshot()
  );
  const [lastAssessment, setLastAssessment] = useState<FraudAssessment | null>(null);
  const [qrDrawerOpen, setQrDrawerOpen] = useState(false);
  const [cameraCommand, setCameraCommand] = useState<{
    action: 'start' | 'stop';
    seq: number;
  } | null>(null);
  const cameraSeqRef = useRef(0);
  const [inAppBiometricNotice, setInAppBiometricNotice] = useState<{
    status: 'checking' | 'verified';
    label: string;
  } | null>(null);
  const [guardianDrawerOpen, setGuardianDrawerOpen] = useState(false);
  const [isReadingTransactions, setIsReadingTransactions] = useState(false);
  const [manualInput, setManualInput] = useState('');
  const [autoRunWisprDictation, setAutoRunWisprDictation] = useState(true);
  const [wisprDictationPending, setWisprDictationPending] = useState(false);
  const [interimTranscript, setInterimTranscript] = useState('');
  const [bufferState, setBufferState] = useState<UtteranceBufferState>({
    active: false,
    text: '',
    deadlineAt: null,
  });
  const [bufferCountdownMs, setBufferCountdownMs] = useState(0);
  const [gracePending, setGracePending] = useState<{
    rawText: string;
    deadlineAt: number;
  } | null>(null);
  const gracePendingRef = useRef<{
    rawText: string;
    deadlineAt: number;
  } | null>(null);
  gracePendingRef.current = gracePending;
  const [graceCountdownMs, setGraceCountdownMs] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);
  const [quickRenameValue, setQuickRenameValue] = useState('');
  const [secondsLeft, setSecondsLeft] = useState<number>(0);
  const [wakeWordStandby, setWakeWordStandby] = useState(true);
  // requireWakeWord = commands must contain "Suno Chai" or "Chai" (like Alexa/Siri)
  const [requireWakeWord, setRequireWakeWord] = useState(true);
  const requireWakeWordRef = useRef(true);
  requireWakeWordRef.current = requireWakeWord;

  // wakeOnlyMode = mic is physically running but only listening for "Suno Chai" wake word
  const [wakeOnlyMode, setWakeOnlyMode] = useState(false);
  const wakeOnlyModeRef = useRef(false);
  const userMutedRef = useRef(false);
  const [isSessionAwake, setIsSessionAwake] = useState(false);
  const isSessionAwakeRef = useRef(false);
  const sessionInactivityTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wisprBurstTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const graceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const utteranceBufferRef = useRef<UtteranceBuffer | null>(null);
  const startActiveListeningRef = useRef<(isAutoMount?: boolean) => void>(() => {});
  const processUserUtteranceRef = useRef<(rawText: string, isVoice?: boolean) => void>(() => {});

  const [messages, setMessages] = useState<ConversationMessage[]>(() => [
    createMessage(
      'CHAI',
      'Namaste. ChaiPe is ready to help you check your balance, scan a QR code, or send a payment. Just say "Suno Chai" followed by what you need.'
    ),
  ]);
  const messagesRef = useRef<ConversationMessage[]>(messages);
  messagesRef.current = messages;

  const voiceEngineRef = useRef<VoiceEngine | null>(null);
  if (!voiceEngineRef.current) {
    voiceEngineRef.current = new VoiceEngine({
      enableBargeIn: false,
      onStateChange: (next) => setVoiceState(next),
      onAriaAnnounce: (txt) => setAriaLiveText(txt),
    });
  }

  const machineRef = useRef(machine);
  machineRef.current = machine;

  const guardianConfigRef = useRef(guardianConfig);
  guardianConfigRef.current = guardianConfig;

  const seniorGuidedRef = useRef(seniorGuidedMode);
  seniorGuidedRef.current = seniorGuidedMode;

  const voiceStateRef = useRef(voiceState);
  voiceStateRef.current = voiceState;

  const sttProviderRef = useRef(sttProvider);
  sttProviderRef.current = sttProvider;

  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;

  const qrDrawerOpenRef = useRef(qrDrawerOpen);
  qrDrawerOpenRef.current = qrDrawerOpen;

  const guardianDrawerOpenRef = useRef(guardianDrawerOpen);
  guardianDrawerOpenRef.current = guardianDrawerOpen;

  const isReadingTransactionsRef = useRef(isReadingTransactions);
  isReadingTransactionsRef.current = isReadingTransactions;

  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const cancelledAttemptKeysRef = useRef<Set<string>>(new Set());
  const biometricInFlightKeyRef = useRef<string | null>(null);
  const lastSpokenTransitionRef = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  const biometricBannerTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wisprAdapterRef = useRef<WisprFlowSTTAdapter | null>(null);
  if (!wisprAdapterRef.current) {
    wisprAdapterRef.current = new WisprFlowSTTAdapter({ apiKey: wisprApiKey });
  }

  useEffect(() => {
    wisprAdapterRef.current?.setApiKey(wisprApiKey);
    try {
      if (wisprApiKey) sessionStorage.setItem('pipopay_wispr_key', wisprApiKey);
      else sessionStorage.removeItem('pipopay_wispr_key');
    } catch {
      // Ignore storage error
    }
  }, [wisprApiKey]);

  useEffect(() => {
    voiceEngineRef.current?.setRecognitionLanguage(recognitionLang);
  }, [recognitionLang]);

  useEffect(() => {
    const engine = voiceEngineRef.current;
    if (!engine) return;
    if (sttProvider === 'wispr_flow_api' && wisprAdapterRef.current) {
      engine.setSTTAdapter(wisprAdapterRef.current);
    } else {
      engine.setSTTAdapter(new WebSpeechSTTAdapter());
    }
  }, [sttProvider]);

  useEffect(() => {
    const syncVoices = () => {
      const tts = voiceEngineRef.current?.getTTSAdapter();
      if (!tts) return;
      tts.setPreferredVoiceURI(selectedVoiceURI);
      setAvailableVoices(tts.getAvailableVoices());
      setActiveVoiceLabel(tts.getSelectedVoiceName());
    };
    syncVoices();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.addEventListener?.('voiceschanged', syncVoices);
      return () => {
        window.speechSynthesis.removeEventListener?.('voiceschanged', syncVoices);
      };
    }
    return undefined;
  }, [selectedVoiceURI]);

  useEffect(() => {
    voiceEngineRef.current?.setSpeechSpeed(speechSpeed);
  }, [speechSpeed]);

  useEffect(() => {
    voiceEngineRef.current?.setPrivateEarphoneMode(privateEarphoneMode);
  }, [privateEarphoneMode]);

  useEffect(() => {
    voiceEngineRef.current?.setPublicReceiptAnnouncement(publicReceiptAnnouncement);
  }, [publicReceiptAnnouncement]);

  useEffect(() => {
    if (!bufferState.active && !gracePending) {
      setBufferCountdownMs(0);
      setGraceCountdownMs(0);
      return undefined;
    }

    const updateCountdowns = () => {
      const now = Date.now();
      setBufferCountdownMs(
        bufferState.active && bufferState.deadlineAt
          ? Math.max(0, bufferState.deadlineAt - now)
          : 0
      );
      setGraceCountdownMs(
        gracePending ? Math.max(0, gracePending.deadlineAt - now) : 0
      );
    };

    updateCountdowns();
    const id = setInterval(updateCountdowns, 100);
    return () => clearInterval(id);
  }, [bufferState, gracePending]);

  // Keep continuous voice listening active inside the QR Scanner modal unless muted by user
  useEffect(() => {
    if (!qrDrawerOpen) return;
    if (userMutedRef.current) return;
    if (sttProviderRef.current === 'wispr_desktop') return;

    const engine = voiceEngineRef.current;
    if (!engine) return;
    if (engine.getState() === 'DORMANT') {
      startActiveListeningRef.current(true);
    }
  }, [qrDrawerOpen]);

  useEffect(() => {
    const key = loadSavedGeminiApiKey() || getEnvGeminiApiKey();
    if (!key) {
      setAiConnectionStatus({
        state: 'idle',
        message: NO_GEMINI_KEY_MESSAGE,
      });
      return;
    }
    let cancelled = false;
    void testGeminiConnection(key).then((res) => {
      if (cancelled) return;
      setAiConnectionStatus({
        state: res.ok ? 'connected' : 'error',
        message: res.message,
      });
      setNluEngineSource(res.ok ? 'gemini' : 'local_fallback');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (graceTimerRef.current) clearTimeout(graceTimerRef.current);
      if (wisprBurstTimerRef.current) clearTimeout(wisprBurstTimerRef.current);
      if (biometricBannerTimerRef.current) clearTimeout(biometricBannerTimerRef.current);
      if (sessionInactivityTimerRef.current) clearTimeout(sessionInactivityTimerRef.current);
      utteranceBufferRef.current?.clear();
    };
  }, []);

  const clearSessionInactivityTimer = useCallback(() => {
    if (sessionInactivityTimerRef.current) {
      clearTimeout(sessionInactivityTimerRef.current);
      sessionInactivityTimerRef.current = null;
    }
  }, []);

  const scheduleSessionSleepTimeout = useCallback(() => {
    clearSessionInactivityTimer();
    if (!isSessionAwakeRef.current) return;
    sessionInactivityTimerRef.current = setTimeout(() => {
      sessionInactivityTimerRef.current = null;
      if (
        machineRef.current.phase !== 'IDLE' ||
        voiceEngineRef.current?.isSpeakingLockActive()
      ) {
        scheduleSessionSleepTimeout();
        return;
      }
      isSessionAwakeRef.current = false;
      setIsSessionAwake(false);
    }, SESSION_INACTIVITY_TIMEOUT_MS);
  }, [clearSessionInactivityTimer]);

  const activateWakeSession = useCallback(() => {
    isSessionAwakeRef.current = true;
    setIsSessionAwake(true);
    scheduleSessionSleepTimeout();
  }, [scheduleSessionSleepTimeout]);

  const deactivateWakeSession = useCallback(() => {
    clearSessionInactivityTimer();
    isSessionAwakeRef.current = false;
    setIsSessionAwake(false);
  }, [clearSessionInactivityTimer]);

  const appendMessage = useCallback(
    (sender: ConversationMessage['sender'], text: string, privateSensitive = false) => {
      if (!text.trim()) return;
      setMessages((prev) => [...prev.slice(-24), createMessage(sender, text, privateSensitive)]);
    },
    []
  );

  const speakOnceForTransition = useCallback(
    (
      transitionKey: string,
      text: string,
      options?: { privateSensitive?: boolean; forceSpeak?: boolean; critical?: boolean }
    ): boolean => {
      const trimmed = text.trim();
      if (!trimmed) return false;
      const now = Date.now();
      if (
        !options?.forceSpeak &&
        lastSpokenTransitionRef.current.key === transitionKey &&
        now - lastSpokenTransitionRef.current.at < 2500
      ) {
        return false;
      }
      lastSpokenTransitionRef.current = { key: transitionKey, at: now };
      voiceEngineRef.current?.speak(trimmed, {
        privateSensitive: options?.privateSensitive,
        forceSpeak: options?.forceSpeak,
        speakKey: transitionKey,
        critical: options?.critical,
      });
      return true;
    },
    []
  );

  const refreshStoreState = useCallback(() => {
    setBalance(loadBalance());
    setTransactions(loadTransactions());
    setContacts(loadContacts());
  }, []);

  const triggerBiometricAndFinalize = useCallback(
    async (
      currentSnapshot: StateMachineSnapshot,
      useFallback = false,
      guardianApprovedBy?: string
    ) => {
      const engine = voiceEngineRef.current;
      const wasListening = engine?.getState() === 'LISTENING';
      const attemptKey = currentSnapshot.draft?.idempotencyKey;
      if (
        !attemptKey ||
        biometricInFlightKeyRef.current === attemptKey ||
        hasProcessedIdempotencyKey(attemptKey)
      ) {
        return;
      }
      biometricInFlightKeyRef.current = attemptKey;
      if (biometricBannerTimerRef.current) {
        clearTimeout(biometricBannerTimerRef.current);
        biometricBannerTimerRef.current = null;
      }
      setInAppBiometricNotice({
        status: 'checking',
        label: 'Verified Voice + Device Biometric Check...',
      });
      engine?.setState('PROCESSING');

      try {
        const authRes = await verifyUserPresenceWithPasskey(useFallback);
        await new Promise((resolve) => setTimeout(resolve, 180));

        // Guard against async cancellation while in-app biometric check was running
        if (
          cancelledAttemptKeysRef.current.has(attemptKey) ||
          machineRef.current.phase !== 'AUTHENTICATING_BIOMETRIC' ||
          machineRef.current.draft?.idempotencyKey !== attemptKey
        ) {
          setInAppBiometricNotice(null);
          engine?.setState(wasListening && !userMutedRef.current ? 'LISTENING' : 'DORMANT');
          return;
        }

        setInAppBiometricNotice({
          status: 'verified',
          label: 'Verified Voice + Device Biometric Check passed',
        });
        biometricBannerTimerRef.current = setTimeout(() => {
          setInAppBiometricNotice(null);
          biometricBannerTimerRef.current = null;
        }, 5000);

        appendMessage('SYSTEM', authRes.note);

        const { next, effect } = finalizeSimulatedPayment(
          currentSnapshot,
          authRes.method,
          guardianApprovedBy
        );
        setMachine(next);

        if (effect.onBalanceOrLedgerChanged) refreshStoreState();
        if (effect.onContactsChanged) setContacts(loadContacts());

        if (effect.speak) {
          appendMessage('CHAI', effect.speak, effect.privateSensitive);
          speakOnceForTransition(`complete:${attemptKey}:${effect.speak}`, effect.speak, {
            privateSensitive: effect.privateSensitive,
            critical: effect.criticalSpeech ?? true,
          });
        }
        if (effect.publicReceipt) {
          // Queued sequentially after the main summary so TTS never cuts off mid-sentence
          engine?.speakPublicReceiptIfEnabled(effect.publicReceiptAmount);
        }

        engine?.setState(wasListening && !userMutedRef.current ? 'LISTENING' : 'DORMANT');
      } finally {
        if (biometricInFlightKeyRef.current === attemptKey) {
          biometricInFlightKeyRef.current = null;
        }
      }
    },
    [appendMessage, refreshStoreState, speakOnceForTransition]
  );

  const startReadingPassbook = useCallback(
    (count = 5) => {
      const latestTxs = loadTransactions();
      setTransactions(latestTxs);
      setActiveTab('expenses');

      const { intro, items, fullText } = formatTransactionsForSpeech(latestTxs, count);
      appendMessage('CHAI', fullText);

      const sequence = items.length > 0 ? [{ text: intro }, ...items.map((text) => ({ text }))] : [{ text: intro }];
      setIsReadingTransactions(true);
      voiceEngineRef.current?.speakSequence(sequence, {
        allowVoiceBargeIn: true,
        onComplete: () => setIsReadingTransactions(false),
      });
    },
    [appendMessage]
  );

  const closeActiveSubView = useCallback(
    (
      target: 'passbook' | 'qr' | 'guardian' | 'contacts' | 'settings' | 'any' = 'any',
      announce = true
    ) => {
      const engine = voiceEngineRef.current;
      let closedLabel: string | null = null;

      if (qrDrawerOpenRef.current && (target === 'any' || target === 'qr')) {
        setQrDrawerOpen(false);
        if (machineRef.current.phase === 'SCANNING_QR') {
          setMachine(createInitialSnapshot());
        }
        closedLabel = 'QR Scanner';
      } else if (guardianDrawerOpenRef.current && (target === 'any' || target === 'guardian')) {
        setGuardianDrawerOpen(false);
        closedLabel = 'Guardian Phone Simulator';
      } else if (activeTabRef.current === 'expenses' && (target === 'any' || target === 'passbook')) {
        if (isReadingTransactionsRef.current) {
          engine?.stopSpeech();
          setIsReadingTransactions(false);
        }
        setActiveTab('home');
        closedLabel = 'Passbook';
      } else if (activeTabRef.current === 'contacts' && (target === 'any' || target === 'contacts')) {
        setActiveTab('home');
        closedLabel = 'Saved Contacts';
      } else if (activeTabRef.current === 'settings' && (target === 'any' || target === 'settings')) {
        setActiveTab('home');
        closedLabel = 'Settings';
      } else if (qrDrawerOpenRef.current) {
        setQrDrawerOpen(false);
        closedLabel = 'QR Scanner';
      } else if (guardianDrawerOpenRef.current) {
        setGuardianDrawerOpen(false);
        closedLabel = 'Guardian Phone Simulator';
      } else if (activeTabRef.current !== 'home') {
        if (isReadingTransactionsRef.current) {
          engine?.stopSpeech();
          setIsReadingTransactions(false);
        }
        setActiveTab('home');
        closedLabel = 'screen';
      }

      if (announce) {
        const msg = closedLabel
          ? `Closed ${closedLabel}. Back on the home screen.`
          : 'You are already on the home screen.';
        appendMessage('CHAI', msg);
        engine?.speak(msg);
      }
    },
    [appendMessage]
  );

  const applyEffect = useCallback(
    (
      nextSnapshot: StateMachineSnapshot,
      effect: ReturnType<typeof transitionWithIntent>['effect']
    ) => {
      const engine = voiceEngineRef.current;
      setMachine(nextSnapshot);

      if (effect.onGuardianConfigChanged) {
        const saved = saveGuardianConfig(effect.onGuardianConfigChanged);
        setGuardianConfig(saved);
      }
      if (effect.onBalanceOrLedgerChanged) {
        refreshStoreState();
      }
      if (effect.onContactsChanged) {
        setContacts(loadContacts());
      }
      if (effect.stopReading) {
        engine?.stopSpeech();
        setIsReadingTransactions(false);
      }
      if (effect.closeView) {
        closeActiveSubView(effect.closeTarget ?? 'any', true);
        return;
      }
      if (effect.openTab) {
        setActiveTab(effect.openTab);
      }
      if (effect.readTransactionsCount) {
        startReadingPassbook(effect.readTransactionsCount);
        return;
      }
      if (effect.openQrDrawer) {
        setQrDrawerOpen(true);
      }
      if (effect.startCamera) {
        setQrDrawerOpen(true);
        setCameraCommand({ action: 'start', seq: ++cameraSeqRef.current });
      }
      if (effect.stopCamera) {
        setCameraCommand({ action: 'stop', seq: ++cameraSeqRef.current });
      }
      if (effect.closeQrDrawer) {
        setQrDrawerOpen(false);
      }
      if (effect.openGuardianDrawer) {
        setGuardianDrawerOpen(true);
      }
      if (effect.closeGuardianDrawer) {
        setGuardianDrawerOpen(false);
      }
      if (effect.stopListening) {
        deactivateWakeSession();
        // If wake-word standby is on and STT is running, go wake-only mode
        // instead of truly stopping (keeps the same SpeechRecognition alive).
        if (wakeWordStandby && sttProviderRef.current === 'web_speech' && engine?.getState() === 'LISTENING') {
          userMutedRef.current = false;
          wakeOnlyModeRef.current = true;
          setWakeOnlyMode(true);
          engine?.setState('DORMANT'); // Visual only — STT keeps running
        } else {
          userMutedRef.current = true;
          engine?.stopListening();
        }
      }
      if (effect.activateMic) {
        activateWakeSession();
        if (sttProviderRef.current === 'wispr_desktop') {
          manualInputRef.current?.focus();
        } else if (voiceStateRef.current !== 'LISTENING') {
          startActiveListeningRef.current();
        }
      }
      if (effect.repeatLast) {
        const repeated = engine?.repeatLast() ?? '';
        if (repeated) appendMessage('CHAI', `Repeated: ${repeated}`);
        return;
      }
      const spokenReply =
        effect.speak ||
        (!effect.closeView &&
        !effect.readTransactionsCount &&
        !effect.repeatLast &&
        !effect.requireBiometricAuth
          ? 'Done.'
          : '');

      if (spokenReply) {
        appendMessage('CHAI', spokenReply, effect.privateSensitive);
        const transitionKey = `${nextSnapshot.phase}:${nextSnapshot.draft?.idempotencyKey ?? nextSnapshot.pendingRecipient?.upiId ?? nextSnapshot.pendingRequestedAmount ?? ''}:${spokenReply}`;
        speakOnceForTransition(transitionKey, spokenReply, {
          privateSensitive: effect.privateSensitive,
          critical: effect.criticalSpeech,
        });
      }
      if (effect.requireBiometricAuth) {
        void triggerBiometricAndFinalize(
          nextSnapshot,
          false,
          nextSnapshot.guardianRequest?.status === 'APPROVED'
            ? guardianConfigRef.current.guardianName
            : undefined
        );
      }
    },
    [
      activateWakeSession,
      appendMessage,
      closeActiveSubView,
      deactivateWakeSession,
      refreshStoreState,
      speakOnceForTransition,
      startReadingPassbook,
      triggerBiometricAndFinalize,
      wakeWordStandby,
    ]
  );

  const cancelPendingVoiceAction = useCallback(
    (announce = true) => {
      if (graceTimerRef.current) {
        clearTimeout(graceTimerRef.current);
        graceTimerRef.current = null;
      }
      const hadGrace = Boolean(gracePendingRef.current);
      const hadBuffer = Boolean(utteranceBufferRef.current?.isBuffering());
      setGracePending(null);
      utteranceBufferRef.current?.clear();
      setInterimTranscript('');
      if (announce && (hadGrace || hadBuffer)) {
        const msg = 'Cancelled queued voice action.';
        voiceEngineRef.current?.stopSpeech();
        appendMessage('CHAI', msg);
        voiceEngineRef.current?.speak(msg);
      }
    },
    [appendMessage]
  );

  const flushBufferedSpeechNow = useCallback(() => {
    utteranceBufferRef.current?.flushNow();
  }, []);

  const executeUtteranceNow = useCallback(
    async (rawText: string, isVoice = false) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;

      const engine = voiceEngineRef.current;
      const prevState = engine?.getState() ?? 'DORMANT';
      const isSubViewOpen =
        qrDrawerOpenRef.current ||
        guardianDrawerOpenRef.current ||
        activeTabRef.current !== 'home';

      // If Guardian Phone Simulator is open & awaiting co-sign, accept spoken Approve/Decline directly
      if (
        machineRef.current.phase === 'AWAITING_GUARDIAN_APPROVAL' &&
        guardianDrawerOpenRef.current &&
        /\b(approve|approved|yes\s+approve|haan\s+approve|decline|declined|reject|deny)\b/i.test(
          trimmed
        )
      ) {
        const decision = /\b(approve|approved)\b/i.test(trimmed) ? 'APPROVED' : 'DECLINED';
        appendMessage('GUARDIAN', `${guardianConfigRef.current.guardianName} spoke: ${decision}.`);
        const res = resolveGuardianDecision(
          machineRef.current,
          decision,
          guardianConfigRef.current
        );
        setGuardianDrawerOpen(false);
        applyEffect(res.next, res.effect);
        engine?.setState(prevState === 'LISTENING' ? 'LISTENING' : 'DORMANT');
        return;
      }

      const wakeRemainder = stripWakeWordsAndPoliteFillers(trimmed);
      const hasWake = containsChaiWakeWord(trimmed);
      const gate = evaluateWakeSessionGate({
        text: trimmed,
        isVoice,
        requireWakeWord: requireWakeWordRef.current,
        isSessionAwake: isSessionAwakeRef.current,
        isIdle: machineRef.current.phase === 'IDLE',
        isSubViewOpen,
        hasWakeWord: hasWake,
      });

      if (!gate.allowed) {
        setInterimTranscript(`Hearing: "${trimmed}" (Ignored: say "Suno Chai" to activate)`);
        setTimeout(() => setInterimTranscript(''), 3000);
        return;
      }

      if (gate.nextSessionAwake) {
        activateWakeSession();
      } else if (isSessionSleepPhrase(trimmed)) {
        deactivateWakeSession();
      }

      const lowerCmd = wakeRemainder.toLowerCase().trim();
      const isStopReadingCmd =
        isReadingTransactionsRef.current &&
        /^(?:stop|stop\s+reading|ruko|bas|bas\s+karo|reading\s+band\s+karo|padhna\s+band\s+karo)$/i.test(
          lowerCmd
        );
      const isCloseSubViewCmd =
        isSubViewOpen &&
        (/^(?:close(?:\s+(?:the\s+|my\s+)?(?:this|window|screen|drawer|modal|view|passbook|history|qr\s*scanner|scanner|qr|guardian(?:\s+simulator)?|contacts|apni\s+dukaan|settings))?|go\s+back|back\s+to\s+home|main\s+screen\s+pe\s+jao|wapas\s+jao)$/i.test(
          lowerCmd
        ) ||
          (machineRef.current.phase === 'IDLE' &&
            /^(?:band\s+karo|बंद\s+करो)$/i.test(lowerCmd)));
      const isUrgentCancel =
        !isStopReadingCmd &&
        !isCloseSubViewCmd &&
        isExplicitCancelBargeIn(trimmed) &&
        (machineRef.current.phase !== 'IDLE' ||
          qrDrawerOpenRef.current ||
          isReadingTransactionsRef.current);
      const isRepeatCmd = /^(?:repeat|repeat\s+last|phir\s+se\s+bolo|dobara\s+bolo)$/i.test(
        lowerCmd
      );
      const isStopMicCmd =
        isSessionSleepPhrase(trimmed) ||
        /^(?:stop\s+listening|stop\s+(?:the\s+)?mic|turn\s+off\s+(?:the\s+)?mic|mic\s+band\s+karo|go\s+to\s+sleep|bye\s+chai)$/i.test(
          lowerCmd
        );
      const isCameraControlCmd =
        isStartCameraCommand(lowerCmd) || isStopCameraCommand(lowerCmd);
      const isBareWakeOnly = hasWake && !wakeRemainder;

      // Immediate cancel preemption: stop TTS, invalidate pending async AI turns & pending draft keys
      if (isUrgentCancel || isStopReadingCmd) {
        nluRequestSeqRef.current += 1;
        setAiRoutingBusy(false);
        engine?.stopSpeech();
        setIsReadingTransactions(false);
        if (isUrgentCancel && machineRef.current.draft?.idempotencyKey) {
          cancelledAttemptKeysRef.current.add(machineRef.current.draft.idempotencyKey);
        }
      }

      engine?.setState('PROCESSING');
      appendMessage('USER', trimmed);

      // Fast local handling ONLY for bare wake ping, camera controls, and immediate UI/audio interrupts
      if (
        isUrgentCancel ||
        isStopReadingCmd ||
        isCloseSubViewCmd ||
        isRepeatCmd ||
        isStopMicCmd ||
        isCameraControlCmd ||
        isBareWakeOnly
      ) {
        const { next, effect } = transitionWithIntent(machineRef.current, trimmed, {
          guardianConfig: guardianConfigRef.current,
          seniorGuidedMode: seniorGuidedRef.current,
          requireWakeWord:
            isVoice && !isSessionAwakeRef.current ? requireWakeWordRef.current : false,
          isSubViewOpen,
          isReadingTransactions: isReadingTransactionsRef.current,
        });
        applyEffect(next, effect);
        if (!effect.stopListening && !effect.requireBiometricAuth) {
          engine?.setState(
            effect.activateMic || prevState === 'LISTENING' ? 'LISTENING' : 'DORMANT'
          );
        }
        return;
      }

      // Pure AI Conversational NLU Router (Gemini 3.5 Flash-Lite JSON Schema — zero regex overrides!)
      const nluUtterance = hasWake && wakeRemainder ? wakeRemainder : trimmed;
      const mySeq = ++nluRequestSeqRef.current;
      const rollingHistory: AiConversationTurn[] = messagesRef.current
        .filter((m): m is ConversationMessage & { sender: 'USER' | 'CHAI' } => m.sender === 'USER' || m.sender === 'CHAI')
        .slice(-6)
        .map((m) => ({
          role: m.sender === 'USER' ? 'user' : 'assistant',
          text: m.text,
        }));
      const nluContext = buildAiNluRequestContext(machineRef.current, nluUtterance, {
        guardianConfig: guardianConfigRef.current,
        isPassbookOpen: activeTabRef.current === 'expenses',
        conversationHistory: rollingHistory,
      });

      setAiRoutingBusy(true);
      try {
        const routing = await routeWithAiNlu(nluContext, {
          apiKey: geminiApiKeyRef.current || undefined,
        });

        // Drop stale AI response if user cancelled or issued a newer utterance while waiting
        if (mySeq !== nluRequestSeqRef.current) return;
        setNluEngineSource(routing.source);

        if (routing.source === 'gemini') {
          setAiConnectionStatus({
            state: 'connected',
            message: 'AI: Gemini Active',
          });
        } else if (routing.error) {
          setAiConnectionStatus({
            state: 'error',
            message: routing.error,
          });
        }

        const { next, effect } = transitionWithAiNlu(
          machineRef.current,
          trimmed,
          routing.result,
          {
            guardianConfig: guardianConfigRef.current,
            seniorGuidedMode: seniorGuidedRef.current,
            isSubViewOpen,
            isReadingTransactions: isReadingTransactionsRef.current,
          }
        );

        applyEffect(next, effect);
        if (!effect.stopListening && !effect.requireBiometricAuth) {
          engine?.setState(
            effect.activateMic || prevState === 'LISTENING' ? 'LISTENING' : 'DORMANT'
          );
        }
      } finally {
        if (mySeq === nluRequestSeqRef.current) {
          setAiRoutingBusy(false);
        }
      }
    },
    [activateWakeSession, appendMessage, applyEffect, deactivateWakeSession]
  );

  const processUserUtterance = useCallback(
    (rawText: string, isVoice = false) => {
      const trimmed = rawText.trim();
      if (!trimmed) return;

      const isSubViewOpen =
        qrDrawerOpenRef.current ||
        guardianDrawerOpenRef.current ||
        activeTabRef.current !== 'home';

      if (gracePendingRef.current) {
        if (isExplicitCancelBargeIn(trimmed)) {
          cancelPendingVoiceAction(true);
          return;
        }
        if (graceTimerRef.current) {
          clearTimeout(graceTimerRef.current);
          graceTimerRef.current = null;
        }
        setGracePending(null);
      }

      const gate = evaluateWakeSessionGate({
        text: trimmed,
        isVoice,
        requireWakeWord: requireWakeWordRef.current,
        isSessionAwake: isSessionAwakeRef.current,
        isIdle: machineRef.current.phase === 'IDLE',
        isSubViewOpen,
        hasWakeWord: containsChaiWakeWord(trimmed),
      });

      if (!gate.allowed) {
        setInterimTranscript(`Hearing: "${trimmed}" (Ignored: say "Suno Chai" to activate)`);
        setTimeout(() => setInterimTranscript(''), 3000);
        return;
      }

      if (gate.nextSessionAwake) {
        activateWakeSession();
      }

      const quickLocalNlu = isVoice
        ? routeWithLocalFuzzyFallback(
            buildAiNluRequestContext(machineRef.current, trimmed, {
              guardianConfig: guardianConfigRef.current,
              isPassbookOpen: activeTabRef.current === 'expenses',
              conversationHistory: messagesRef.current
                .filter(
                  (m): m is ConversationMessage & { sender: 'USER' | 'CHAI' } =>
                    m.sender === 'USER' || m.sender === 'CHAI'
                )
                .slice(-6)
                .map((m) => ({
                  role: m.sender === 'USER' ? 'user' : 'assistant',
                  text: m.text,
                })),
            })
          )
        : null;

      const isCriticalVoiceIntent =
        quickLocalNlu?.intent === 'INITIATE_PAYMENT' ||
        quickLocalNlu?.intent === 'CONFIRM_PAYMENT' ||
        quickLocalNlu?.intent === 'RENAME_CONTACT';

      const inDisambiguation =
        machineRef.current.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' ||
        machineRef.current.phase === 'DISAMBIGUATE_CONTACT' ||
        machineRef.current.phase === 'DISAMBIGUATE_QUERY_CONTACT';

      if (isVoice && isCriticalVoiceIntent && !inDisambiguation) {
        const deadlineAt = Date.now() + PRE_EXECUTION_GRACE_MS;
        setGracePending({ rawText: trimmed, deadlineAt });

        // Visual countdown only — never echo the user's own transcript via TTS
        appendMessage(
          'SYSTEM',
          'Preparing command — running in 3 seconds. Say Cancel or Ruko to stop.'
        );

        graceTimerRef.current = setTimeout(() => {
          graceTimerRef.current = null;
          setGracePending(null);
          void executeUtteranceNow(trimmed, true);
        }, PRE_EXECUTION_GRACE_MS);
        return;
      }

      void executeUtteranceNow(trimmed, isVoice);
    },
    [activateWakeSession, appendMessage, cancelPendingVoiceAction, executeUtteranceNow]
  );

  processUserUtteranceRef.current = processUserUtterance;

  const startActiveListening = useCallback(
    (isAutoMount = false) => {
      const engine = voiceEngineRef.current;
      if (!engine) return;

      if (!isAutoMount) {
        userMutedRef.current = false;
        activateWakeSession();
      }

      if (sttProvider === 'wispr_desktop') {
        manualInputRef.current?.focus();
        const msg =
          'Wispr Flow Desktop Dictation ready. Press your Wispr Flow hotkey to speak into the command box, then press Enter.';
        appendMessage('SYSTEM', msg);
        engine.speak(msg, { forceSpeak: true });
        return;
      }

      if (!utteranceBufferRef.current) {
        utteranceBufferRef.current = new UtteranceBuffer({
          silenceMs: UTTERANCE_SILENCE_BUFFER_MS,
          onStateChange: (nextState) => setBufferState(nextState),
          onFlush: (combined) => {
            setInterimTranscript('');
            processUserUtteranceRef.current(combined, true);
          },
        });
      }

      // Exit wake-only mode: full activation requested
      wakeOnlyModeRef.current = false;
      setWakeOnlyMode(false);
      setMicError(null);

      if (!isAutoMount) {
        const activeAnnouncement =
          sttProvider === 'wispr_flow_api'
            ? 'Wispr Flow recording started. Speak your command, then tap the button again to send.'
            : 'Microphone activated. Listening now. Say "Suno Chai", Scan QR, Check balance, or Stop listening.';
        appendMessage('SYSTEM', activeAnnouncement);
      }

      let bargedInRecently = false;
      engine.startListening({
        onBargeIn: () => {
          bargedInRecently = true;
          setIsReadingTransactions(false);
        },
        onTranscript: (transcript, isFinal) => {
          setMicError(null);
          if (isSessionAwakeRef.current) {
            scheduleSessionSleepTimeout();
          }

          // Immediate Stop-Reading barge-in while Passbook is speaking
          if (isReadingTransactionsRef.current && isStopReadingBargeIn(transcript)) {
            utteranceBufferRef.current?.clear();
            setInterimTranscript('');
            executeUtteranceNow(transcript, true);
            return;
          }

          // Urgent barge-in cancel if user explicitly says Cancel/Ruko/Stop while active or queued
          if (
            (gracePendingRef.current !== null ||
              machineRef.current.phase !== 'IDLE' ||
              qrDrawerOpenRef.current) &&
            isExplicitCancelBargeIn(transcript)
          ) {
            if (gracePendingRef.current) {
              cancelPendingVoiceAction(true);
              return;
            }
            utteranceBufferRef.current?.clear();
            setInterimTranscript('');
            const shouldCloseSubView =
              qrDrawerOpenRef.current &&
              machineRef.current.phase === 'IDLE' &&
              /^(?:band\s+karo|बंद\s+करो)$/i.test(transcript.trim());
            executeUtteranceNow(shouldCloseSubView ? transcript : 'Cancel', true);
            return;
          }

          // ── WAKE-ONLY MODE ────────────────────────────────────────────────
          if (wakeOnlyModeRef.current) {
            if (containsChaiWakeWord(transcript)) {
              wakeOnlyModeRef.current = false;
              setWakeOnlyMode(false);
              utteranceBufferRef.current?.pushChunk(transcript, isFinal);
            }
            return;
          }
          // ─────────────────────────────────────────────────────────────────

          if (!isFinal) {
            setInterimTranscript(transcript);
          } else {
            setInterimTranscript('');
          }

          // Accumulate segments & reset the 3.5s silence timer whenever user keeps speaking;
          // flush right away on final result if interrupting TTS or replying to an active prompt
          utteranceBufferRef.current?.pushChunk(transcript, isFinal);
          const inActiveReplyPhase =
            machineRef.current.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' ||
            machineRef.current.phase === 'DISAMBIGUATE_CONTACT' ||
            machineRef.current.phase === 'DISAMBIGUATE_QUERY_CONTACT' ||
            machineRef.current.phase === 'AWAITING_PAYMENT_AMOUNT' ||
            machineRef.current.phase === 'AWAITING_PAYMENT_RECIPIENT' ||
            machineRef.current.phase === 'AWAITING_CONFIRMATION' ||
            machineRef.current.phase === 'QR_SCANNED_AWAITING_AMOUNT';
          if (isFinal && (bargedInRecently || inActiveReplyPhase)) {
            bargedInRecently = false;
            utteranceBufferRef.current?.flushNow();
          }
        },
        onError: (errMsg) => {
          setInterimTranscript('');
          if (isAutoMount) {
            // Silent fallback when browser blocks auto-mic before user gesture
            return;
          }
          setMicError(errMsg);
          appendMessage('SYSTEM', errMsg);
          engine.speak(errMsg, { forceSpeak: true });
          manualInputRef.current?.focus();
        },
      });

      if (!isAutoMount && sttProvider !== 'wispr_flow_api') {
        playActivationChime();
      }
    },
    [
      activateWakeSession,
      appendMessage,
      cancelPendingVoiceAction,
      executeUtteranceNow,
      scheduleSessionSleepTimeout,
      sttProvider,
    ]
  );

  startActiveListeningRef.current = startActiveListening;

  const handleToggleListening = useCallback(() => {
    const engine = voiceEngineRef.current;
    if (!engine) return;

    if (sttProvider === 'wispr_desktop') {
      startActiveListening(false);
      return;
    }

    if (voiceState === 'LISTENING') {
      userMutedRef.current = true;
      deactivateWakeSession();
      cancelPendingVoiceAction(false);
      engine.stopListening();
      setMicError(null);
      if (sttProvider === 'wispr_flow_api') {
        const msg = 'Sending audio to Wispr Flow for transcription...';
        appendMessage('SYSTEM', msg);
      } else {
        const msg = 'Microphone turned off. State is now DORMANT.';
        appendMessage('SYSTEM', msg);
        engine.speak(msg, { forceSpeak: true });
      }
      return;
    }

    startActiveListening(false);
  }, [
    appendMessage,
    cancelPendingVoiceAction,
    deactivateWakeSession,
    startActiveListening,
    sttProvider,
    voiceState,
  ]);

  // Wake-only mode: handled inside startActiveListening onTranscript filter.

  // Global Spacebar & Escape shortcut (when focus is not inside a text input / button / select)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (
          qrDrawerOpenRef.current ||
          guardianDrawerOpenRef.current ||
          activeTabRef.current !== 'home'
        ) {
          closeActiveSubView('any', true);
        }
        return;
      }
      if (e.code === 'Space') {
        const tag = (e.target as HTMLElement | null)?.tagName;
        if (
          tag === 'INPUT' ||
          tag === 'TEXTAREA' ||
          tag === 'SELECT' ||
          tag === 'BUTTON'
        ) {
          return;
        }
        e.preventDefault();
        handleToggleListening();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeActiveSubView, handleToggleListening]);

  // Hands-free Alexa/Siri style auto-listening:
  // Starts microphone immediately on mount without needing to find an activation button.
  // Also attaches global pointerdown/keydown listener so any touch/key anywhere ensures mic is live!
  useEffect(() => {
    startActiveListening(true);

    const handleGlobalInteraction = () => {
      const engine = voiceEngineRef.current;
      if (
        engine &&
        !userMutedRef.current &&
        !engine.isSpeakingLockActive() &&
        engine.getState() === 'DORMANT' &&
        sttProviderRef.current === 'web_speech'
      ) {
        startActiveListening(true);
      }
    };

    window.addEventListener('pointerdown', handleGlobalInteraction);
    window.addEventListener('keydown', handleGlobalInteraction);
    return () => {
      window.removeEventListener('pointerdown', handleGlobalInteraction);
      window.removeEventListener('keydown', handleGlobalInteraction);
    };
  }, [startActiveListening]);

  // 30-second confirmation timeout watcher
  useEffect(() => {
    if (
      machine.phase !== 'AWAITING_CONFIRMATION' ||
      !machine.draft?.confirmationExpiresAt
    ) {
      setSecondsLeft(0);
      return;
    }

    const updateCountdown = () => {
      const expiresAt = machineRef.current.draft?.confirmationExpiresAt;
      if (!expiresAt) return;
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      setSecondsLeft(remaining);

      if (remaining === 0 && machineRef.current.phase === 'AWAITING_CONFIRMATION') {
        const timeoutMsg =
          '30-second confirmation timed out for your safety. Payment cancelled and no money was deducted.';
        setMachine(createInitialSnapshot());
        appendMessage('CHAI', timeoutMsg);
        voiceEngineRef.current?.speak(timeoutMsg);
      }
    };

    updateCountdown();
    const timer = window.setInterval(updateCountdown, 500);
    return () => window.clearInterval(timer);
  }, [machine.phase, machine.draft?.confirmationExpiresAt, appendMessage]);

  const handleQrDetected = useCallback(
    (payload: string, presetId?: string) => {
      setQrDrawerOpen(false);
      const { next, effect, assessment } = handleQrScanned(machineRef.current, payload, {
        guardianConfig: guardianConfigRef.current,
        seniorGuidedMode: seniorGuidedRef.current,
        sourcePresetId: presetId,
      });
      if (!presetId) {
        playQrDetectedTone(assessment.status);
      }
      setLastAssessment(assessment);
      applyEffect(next, effect);
    },
    [applyEffect]
  );

  const handleGuardianDecision = useCallback(
    (decision: 'APPROVED' | 'DECLINED') => {
      const res = resolveGuardianDecision(
        machineRef.current,
        decision,
        guardianConfigRef.current
      );
      setGuardianDrawerOpen(false);
      appendMessage(
        'GUARDIAN',
        `${guardianConfigRef.current.guardianName} tapped ${decision}.`
      );
      applyEffect(res.next, res.effect);
    },
    [activateWakeSession, appendMessage, applyEffect, deactivateWakeSession]
  );

  const handleManualSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (wisprBurstTimerRef.current) {
      clearTimeout(wisprBurstTimerRef.current);
      wisprBurstTimerRef.current = null;
    }
    setWisprDictationPending(false);
    if (!manualInput.trim()) return;
    const cmd = manualInput.trim();
    setManualInput('');
    processUserUtterance(cmd);
  };

  const handleCommandInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextVal = e.target.value;
    setManualInput(nextVal);

    if (wisprBurstTimerRef.current) {
      clearTimeout(wisprBurstTimerRef.current);
      wisprBurstTimerRef.current = null;
    }

    // Automatically dispatch 1.5s after Wispr Flow dictation / typing stops changing
    if (autoRunWisprDictation && nextVal.trim().length > 0) {
      setWisprDictationPending(true);
      wisprBurstTimerRef.current = setTimeout(() => {
        wisprBurstTimerRef.current = null;
        setWisprDictationPending(false);
        const cmd = nextVal.trim();
        if (cmd) {
          setManualInput('');
          processUserUtterance(cmd, false);
        }
      }, 1500);
    } else {
      setWisprDictationPending(false);
    }
  };

  const handleQuickRenameSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickRenameValue.trim()) return;
    const nick = quickRenameValue.trim();
    setQuickRenameValue('');
    processUserUtterance(`Save this as ${nick}`);
  };

  const handleResetDemo = () => {
    resetDemoWallet();
    resetContactsToDemo();
    const defaultGuard = saveGuardianConfig({
      enabled: true,
      limit: 500,
      guardianName: 'Rohan - Son',
    });
    setGuardianConfig(defaultGuard);
    setMachine(createInitialSnapshot());
    setLastAssessment(null);
    refreshStoreState();
    const msg = 'Demo wallet reset to ₹3,500 with 6 sample Indian transactions.';
    appendMessage('SYSTEM', msg);
    voiceEngineRef.current?.speak(msg);
  };

  const adapterNames = useMemo(
    () =>
      voiceEngineRef.current?.getAdapterNames() ?? {
        stt: 'Web Speech API',
        tts: 'Web Speech Synthesis',
      },
    []
  );

  const confirmationTotalSecs = Math.round(CONFIRMATION_TIMEOUT_MS / 1000);

  return (
    <div className="app-shell">
      <div aria-live="polite" className="sr-only">
        {ariaLiveText}
      </div>

      {/* Demo Simulation Banner */}
      <div className="demo-banner" role="region" aria-label="Demo Simulation Notice">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <span className="demo-pill">DEMO SIMULATION</span>
          <button
            type="button"
            onClick={() => setAiDrawerOpen(true)}
            aria-label="Toggle Gemini AI configuration drawer"
            style={{
              padding: '4px 10px',
              borderRadius: '999px',
              fontSize: '0.76rem',
              fontWeight: 800,
              cursor: 'pointer',
              border:
                aiConnectionStatus.state === 'connected'
                  ? '1px solid #22C55E'
                  : aiConnectionStatus.state === 'error'
                    ? '1px solid #EF4444'
                    : aiConnectionStatus.state === 'idle'
                      ? '1px solid #F59E0B'
                      : '1px solid #00BAF2',
              background:
                aiConnectionStatus.state === 'connected'
                  ? 'rgba(34, 197, 94, 0.18)'
                  : aiConnectionStatus.state === 'error'
                    ? 'rgba(239, 68, 68, 0.2)'
                    : aiConnectionStatus.state === 'idle'
                      ? 'rgba(245, 158, 11, 0.16)'
                      : 'rgba(0, 186, 242, 0.16)',
              color:
                aiConnectionStatus.state === 'connected'
                  ? '#4ADE80'
                  : aiConnectionStatus.state === 'error'
                    ? '#FCA5A5'
                    : aiConnectionStatus.state === 'idle'
                      ? '#FDE68A'
                      : '#7DD3FC',
            }}
          >
            {aiConnectionStatus.message}
          </button>
          <span>
            Simulated Wallet Balance: <strong style={{ color: '#FFD60A' }}>₹{balance}</strong>
          </span>
        </div>
        <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn"
            style={{ minHeight: '44px', padding: '8px 14px', fontSize: '0.92rem' }}
            onClick={() => setQrDrawerOpen(true)}
          >
            <Camera size={18} aria-hidden="true" />
            QR Simulator
          </button>
          <button
            type="button"
            className="btn"
            style={{ minHeight: '44px', padding: '8px 14px', fontSize: '0.92rem' }}
            onClick={() => setGuardianDrawerOpen(true)}
          >
            <Smartphone size={18} aria-hidden="true" />
            Guardian Phone
            {machine.guardianRequest?.status === 'PENDING' ? ' (1)' : ''}
          </button>
        </div>
      </div>

      {/* Paytm Style Top Header Bar */}
      <header className="header-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
          {/* User Profile Avatar with verified green badge */}
          <div style={{ position: 'relative' }}>
            <div
              style={{
                width: '42px',
                height: '42px',
                borderRadius: '50%',
                background: 'linear-gradient(135deg, #002970 0%, #00BAF2 100%)',
                color: '#FFFFFF',
                fontWeight: 900,
                fontSize: '1.1rem',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                boxShadow: '0 2px 8px rgba(0, 186, 242, 0.3)',
              }}
              aria-label="User profile"
            >
              C
            </div>
            <span
              style={{
                position: 'absolute',
                bottom: 0,
                right: 0,
                width: '12px',
                height: '12px',
                borderRadius: '50%',
                backgroundColor: '#00BA74',
                border: '2px solid #0C162C',
              }}
              aria-hidden="true"
            />
          </div>

          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
              <span className="brand-title">
                Chai<span className="brand-pay-badge">Pe</span>
              </span>
              <span
                style={{
                  fontSize: '0.68rem',
                  fontWeight: 900,
                  color: '#00BAF2',
                  background: 'rgba(0, 186, 242, 0.15)',
                  padding: '2px 6px',
                  borderRadius: '4px',
                  letterSpacing: '0.05em',
                }}
              >
                UPI
              </span>
            </div>
            <div style={{ fontSize: '0.78rem', color: '#94A3B8' }}>
              suno.chai@upi &bull; SBI Simulated
            </div>
          </div>
        </div>

        {/* Top Right Quick Actions: QR Simulator + Guardian Phone */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <button
            type="button"
            className="action-tile-btn"
            style={{ padding: '4px 8px' }}
            onClick={() => setQrDrawerOpen(true)}
            aria-label="Open QR Scanner & Simulator"
            title="Scan QR"
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '12px',
                background: 'rgba(0, 186, 242, 0.15)',
                color: '#00BAF2',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px solid rgba(0, 186, 242, 0.3)',
              }}
            >
              <QrCode size={20} aria-hidden="true" />
            </div>
            <span style={{ fontSize: '0.7rem', color: '#E2E8F0', fontWeight: 700 }}>Scan QR</span>
          </button>

          <button
            type="button"
            className="action-tile-btn"
            style={{ padding: '4px 8px' }}
            onClick={() => setGuardianDrawerOpen(true)}
            aria-label="Open Family Guardian Co-Sign phone"
            title="Guardian Simulator"
          >
            <div
              style={{
                width: '38px',
                height: '38px',
                borderRadius: '12px',
                background:
                  machine.guardianRequest?.status === 'PENDING'
                    ? 'rgba(255, 71, 87, 0.25)'
                    : 'rgba(255, 184, 0, 0.15)',
                color:
                  machine.guardianRequest?.status === 'PENDING' ? '#FF4757' : '#FFB800',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                border: '1px solid currentColor',
                position: 'relative',
              }}
            >
              <ShieldCheck size={20} aria-hidden="true" />
              {machine.guardianRequest?.status === 'PENDING' && (
                <span
                  style={{
                    position: 'absolute',
                    top: '-3px',
                    right: '-3px',
                    width: '10px',
                    height: '10px',
                    borderRadius: '50%',
                    background: '#FF4757',
                  }}
                />
              )}
            </div>
            <span style={{ fontSize: '0.7rem', color: '#E2E8F0', fontWeight: 700 }}>Guardian</span>
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main>
        {activeTab === 'home' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
            {/* Paytm Soundbox 4.0 Voice Assistant Hero Card */}
            <div className="soundbox-card" role="region" aria-label="Paytm Soundbox Voice Assistant">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                  <div
                    style={{
                      width: '42px',
                      height: '42px',
                      borderRadius: '12px',
                      background: 'rgba(0, 186, 242, 0.2)',
                      border: '1px solid rgba(0, 186, 242, 0.4)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      color: '#00BAF2',
                    }}
                  >
                    <Volume2 size={24} aria-hidden="true" />
                  </div>
                  <div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                      <strong style={{ fontSize: '1.05rem', color: '#FFFFFF', fontWeight: 800 }}>
                        Paytm Soundbox 4.0
                      </strong>
                      <span
                        style={{
                          fontSize: '0.68rem',
                          fontWeight: 800,
                          color: '#00194A',
                          background: '#00BAF2',
                          padding: '2px 6px',
                          borderRadius: '999px',
                          letterSpacing: '0.04em',
                        }}
                      >
                        ALEXA / SIRI MODE
                      </span>
                    </div>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                      <span
                        role="status"
                        aria-live="polite"
                        style={{
                          fontSize: '0.78rem',
                          fontWeight: 800,
                          padding: '3px 10px',
                          borderRadius: '999px',
                          border: isSessionAwake
                            ? '1px solid #22C55E'
                            : '1px solid rgba(56, 189, 248, 0.35)',
                          background: isSessionAwake
                            ? 'rgba(34, 197, 94, 0.2)'
                            : 'rgba(56, 189, 248, 0.12)',
                          color: isSessionAwake ? '#4ADE80' : '#38BDF8',
                        }}
                      >
                        {isSessionAwake
                          ? '● Chai Active — Listening'
                          : voiceState === 'LISTENING'
                            ? '🎙️ Standby — Say "Suno Chai"'
                            : '🎙️ Mic Standby'}
                      </span>
                    </div>
                  </div>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                  {voiceState === 'LISTENING' && (
                    <div className="soundwave-container" aria-hidden="true" title="Audio visualizer">
                      <span className="soundwave-bar" />
                      <span className="soundwave-bar" />
                      <span className="soundwave-bar" />
                      <span className="soundwave-bar" />
                      <span className="soundwave-bar" />
                    </div>
                  )}
                  <button
                    type="button"
                    className="speed-btn"
                    onClick={handleToggleListening}
                    style={{ minHeight: '34px', padding: '4px 12px', fontSize: '0.78rem' }}
                    aria-label={voiceState === 'LISTENING' ? 'Mute microphone' : 'Resume microphone'}
                  >
                    {voiceState === 'LISTENING' ? 'Mute' : 'Resume'}
                  </button>
                </div>
              </div>

              {/* Instructions Pill & Voice Utterance/Grace Progress Bars */}
              <div
                style={{
                  background: 'rgba(0, 0, 0, 0.35)',
                  padding: '10px 14px',
                  borderRadius: '12px',
                  border: '1px solid rgba(0, 186, 242, 0.2)',
                  fontSize: '0.92rem',
                  color: '#F8FAFC',
                }}
              >
                {gracePending ? (
                  <div
                    role="status"
                    aria-live="polite"
                    style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ color: '#FACC15', fontWeight: 700 }}>
                        Heard &ldquo;{stripWakeWordsAndPoliteFillers(gracePending.rawText) || gracePending.rawText}&rdquo; &mdash; executing in{' '}
                        {(graceCountdownMs / 1000).toFixed(1)}s...
                      </span>
                      <button
                        type="button"
                        className="btn btn-danger"
                        style={{ minHeight: '36px', padding: '4px 12px', fontSize: '0.85rem' }}
                        onClick={() => cancelPendingVoiceAction(true)}
                      >
                        Cancel / Ruko
                      </button>
                    </div>
                    <progress
                      max={PRE_EXECUTION_GRACE_MS}
                      value={graceCountdownMs}
                      aria-label="Pre-execution safety grace countdown"
                      style={{ width: '100%', height: '8px', accentColor: '#FACC15' }}
                    />
                  </div>
                ) : bufferState.active ? (
                  <div
                    role="status"
                    aria-live="polite"
                    style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}
                  >
                    <div style={{ color: '#00BAF2', fontWeight: 700 }}>
                      Hearing: &ldquo;{interimTranscript || bufferState.text}&rdquo;
                    </div>
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        gap: '8px',
                        flexWrap: 'wrap',
                      }}
                    >
                      <span style={{ fontSize: '0.84rem', color: '#BAE6FD' }}>
                        Waiting {(bufferCountdownMs / 1000).toFixed(1)}s / 3.5s for you to finish speaking...
                      </span>
                      <div style={{ display: 'flex', gap: '6px' }}>
                        <button
                          type="button"
                          className="btn"
                          style={{ minHeight: '34px', padding: '4px 10px', fontSize: '0.82rem' }}
                          onClick={flushBufferedSpeechNow}
                        >
                          Run Now
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          style={{ minHeight: '34px', padding: '4px 10px', fontSize: '0.82rem' }}
                          onClick={() => cancelPendingVoiceAction(true)}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                    <progress
                      max={UTTERANCE_SILENCE_BUFFER_MS}
                      value={bufferCountdownMs}
                      aria-label="Utterance silence buffer countdown"
                      style={{ width: '100%', height: '8px', accentColor: '#00BAF2' }}
                    />
                  </div>
                ) : interimTranscript ? (
                  <div style={{ color: '#00BAF2', fontWeight: 700 }}>
                    Hearing: &ldquo;{interimTranscript}&rdquo;
                  </div>
                ) : (
                  <div>
                    Say <strong style={{ color: '#00BAF2' }}>&ldquo;Suno Chai&rdquo;</strong>{' '}
                    followed by your command:
                    <div style={{ fontSize: '0.82rem', color: '#94A3B8', marginTop: '4px' }}>
                      &bull; &ldquo;Suno Chai pay Ramesh 400 rs&rdquo; &bull; &ldquo;Suno Chai tell me the balance amount&rdquo; &bull; &ldquo;Suno Chai scan QR&rdquo;
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Paytm 4-Column Money Transfer Action Grid */}
            <section className="paytm-action-grid" aria-label="UPI Money Transfer Actions">
              <button
                type="button"
                className="action-tile-btn"
                onClick={() => setQrDrawerOpen(true)}
              >
                <div
                  className="action-tile-icon"
                  style={{
                    background: 'linear-gradient(135deg, #00BAF2 0%, #0072CE 100%)',
                    color: '#00194A',
                  }}
                >
                  <QrCode size={26} aria-hidden="true" />
                </div>
                <span className="action-tile-label">Scan &amp; Pay</span>
              </button>

              <button
                type="button"
                className="action-tile-btn"
                onClick={() => setActiveTab('contacts')}
              >
                <div
                  className="action-tile-icon"
                  style={{
                    background: 'linear-gradient(135deg, #002970 0%, #0045A5 100%)',
                    color: '#00BAF2',
                  }}
                >
                  <User size={26} aria-hidden="true" />
                </div>
                <span className="action-tile-label">To Contact</span>
              </button>

              <button
                type="button"
                className="action-tile-btn"
                onClick={() => setActiveTab('expenses')}
              >
                <div
                  className="action-tile-icon"
                  style={{
                    background: 'linear-gradient(135deg, #0A2558 0%, #1D4ED8 100%)',
                    color: '#FFFFFF',
                  }}
                >
                  <Building2 size={26} aria-hidden="true" />
                </div>
                <span className="action-tile-label">To Bank A/c</span>
              </button>

              <button
                type="button"
                className="action-tile-btn"
                onClick={() => processUserUtterance('Check balance', false)}
              >
                <div
                  className="action-tile-icon"
                  style={{
                    background: 'linear-gradient(135deg, #00BA74 0%, #008F58 100%)',
                    color: '#FFFFFF',
                  }}
                >
                  <Wallet size={26} aria-hidden="true" />
                </div>
                <span className="action-tile-label">Check Balance</span>
              </button>
            </section>

            {/* Paytm Wallet & Bank Account Balance Card */}
            <div className="wallet-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                <div>
                  <div style={{ fontSize: '0.8rem', color: '#94A3B8', fontWeight: 600 }}>
                    State Bank of India (SBI) &bull; A/c ...4291 &bull; Simulated
                  </div>
                  <div className="wallet-balance-num">
                    ₹{balance.toLocaleString('en-IN')}
                  </div>
                </div>
                <span
                  style={{
                    fontSize: '0.75rem',
                    fontWeight: 700,
                    color: '#00BA74',
                    background: 'rgba(0, 186, 116, 0.15)',
                    padding: '4px 10px',
                    borderRadius: '999px',
                    border: '1px solid rgba(0, 186, 116, 0.3)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  <CheckCircle2 size={14} aria-hidden="true" /> Bank Verified
                </span>
              </div>

              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                  borderTop: '1px solid rgba(255,255,255,0.08)',
                  paddingTop: '10px',
                }}
              >
                <span style={{ fontSize: '0.82rem', color: '#CBD5E1' }}>
                  Guardian Co-Sign: <strong>Above ₹{guardianConfig.limit}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => setActiveTab('expenses')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#00BAF2',
                    fontSize: '0.82rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    gap: '4px',
                  }}
                >
                  Passbook &amp; History <ArrowUpRight size={14} aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* People & Merchants Carousel (Paytm Send Again) */}
            <section className="card" style={{ padding: '14px 16px' }} aria-label="Recent Transfers">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong style={{ fontSize: '0.95rem', color: '#FFFFFF', fontWeight: 800 }}>
                  Recent Transfers &bull; Apni Dukaan
                </strong>
                <button
                  type="button"
                  onClick={() => setActiveTab('contacts')}
                  style={{
                    background: 'transparent',
                    border: 'none',
                    color: '#00BAF2',
                    fontSize: '0.8rem',
                    fontWeight: 700,
                    cursor: 'pointer',
                  }}
                >
                  View All ({contacts.length})
                </button>
              </div>

              <div className="people-carousel">
                {contacts.map((c, i) => {
                  const gradients = [
                    'linear-gradient(135deg, #002970 0%, #00BAF2 100%)',
                    'linear-gradient(135deg, #0088CC 0%, #00BA74 100%)',
                    'linear-gradient(135deg, #4F46E5 0%, #06B6D4 100%)',
                    'linear-gradient(135deg, #059669 0%, #10B981 100%)',
                  ];
                  const grad = gradients[i % gradients.length];
                  const initial = c.customNickname.charAt(0).toUpperCase();

                  return (
                    <button
                      key={c.upiId}
                      type="button"
                      className="people-item"
                      onClick={() => {
                        const amount = c.lastPaidAmount > 0 ? c.lastPaidAmount : 100;
                        processUserUtterance(`Pay ${amount} to ${c.customNickname}`, false);
                      }}
                      title={`Pay ₹${c.lastPaidAmount || 100} to ${c.customNickname}`}
                    >
                      <div className="people-avatar" style={{ background: grad }}>
                        {initial}
                      </div>
                      <span className="people-name">{c.customNickname}</span>
                      <span style={{ fontSize: '0.7rem', color: '#94A3B8' }}>
                        {c.lastPaidAmount > 0 ? `₹${c.lastPaidAmount}` : 'Pay'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Quick Voice Recognition Language Switcher */}
            <div className="speed-group" role="group" aria-label="Voice Recognition Language">
              <button
                type="button"
                className="speed-btn"
                aria-pressed={recognitionLang === 'en-IN'}
                onClick={() => setRecognitionLang('en-IN')}
              >
                English / Hinglish (en-IN)
              </button>
              <button
                type="button"
                className="speed-btn"
                aria-pressed={recognitionLang === 'hi-IN'}
                onClick={() => setRecognitionLang('hi-IN')}
              >
                हिन्दी / Hindi (hi-IN)
              </button>
            </div>

            {voiceState === 'DORMANT' && wakeWordStandby && sttProvider === 'web_speech' && (
              <div className="card" style={{ padding: '10px 16px' }} aria-live="polite">
                <span style={{ color: '#E4E4E7', fontSize: '0.92rem' }}>
                  {wakeOnlyMode
                    ? '🎙️ Wake standby active — say "Suno Chai" or "Chai" (e.g. "Suno Chai check balance") to command hands-free.'
                    : '🎙️ Touch anywhere on screen to enable hands-free "Suno Chai" wake activation.'}
                </span>
              </div>
            )}

            {voiceState === 'LISTENING' && !micError && (
              <div className="card card-highlight" style={{ padding: '12px 16px' }} aria-live="polite">
                <span style={{ color: '#FFD60A', fontWeight: 700 }}>
                  {interimTranscript
                    ? interimTranscript
                    : sttProvider === 'wispr_flow_api'
                      ? 'Recording for Wispr Flow... Speak now, then tap the button again to transcribe.'
                      : '🎙️ Microphone listening hands-free. Say "Suno Chai" with your command (e.g. "Suno Chai pay Ramesh 400 rs", "Suno Chai tell me the balance amount"). Ambient chatter is safely ignored.'}
                </span>
              </div>
            )}

            {micError && (
              <div
                role="alert"
                className="card"
                style={{ padding: '14px 16px', borderColor: '#FF5C5C', background: '#1A0808' }}
              >
                <strong style={{ color: '#FF5C5C' }}>Microphone / Speech Engine Notice:</strong>
                <span style={{ color: '#FFFFFF' }}>{micError}</span>
              </div>
            )}

            {/* In-App Biometric Verification Notice */}
            {inAppBiometricNotice && (
              <div
                role="status"
                aria-live="polite"
                className="card"
                style={{
                  borderColor: inAppBiometricNotice.status === 'verified' ? '#00BA74' : '#00BAF2',
                  background:
                    inAppBiometricNotice.status === 'verified'
                      ? 'rgba(0, 186, 116, 0.14)'
                      : 'rgba(0, 186, 242, 0.12)',
                  padding: '12px 16px',
                  display: 'flex',
                  flexDirection: 'row',
                  alignItems: 'center',
                  gap: '10px',
                }}
              >
                <ShieldCheck
                  size={22}
                  color={inAppBiometricNotice.status === 'verified' ? '#4ADE80' : '#00BAF2'}
                  aria-hidden="true"
                />
                <strong
                  style={{
                    color: inAppBiometricNotice.status === 'verified' ? '#4ADE80' : '#7DD3FC',
                  }}
                >
                  {inAppBiometricNotice.label}
                </strong>
              </div>
            )}

            {/* Active Transaction / Confirmation State Card */}
            {machine.phase !== 'IDLE' && (
              <section
                className="card card-highlight"
                aria-label="Active Payment Step"
              >
                <div className="status-row" style={{ justifyContent: 'space-between' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    <span className="demo-pill">DEMO PAYMENT</span>
                    <strong style={{ color: '#FFD60A', fontSize: '1.1rem' }}>
                      Current Flow: {machine.phase.replace(/_/g, ' ')}
                    </strong>
                  </div>
                  {machine.draft && <FraudBadge status={machine.draft.fraudAssessment.status} />}
                </div>

                {machine.draft && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                    <div>
                      <strong>Recipient:</strong>{' '}
                      {machine.draft.customNickname ? (
                        <>
                          <span style={{ color: '#FFD60A', fontWeight: 800 }}>
                            {machine.draft.customNickname}
                          </span>
                          {machine.draft.customNickname.toLowerCase() !==
                            machine.draft.legalName.toLowerCase() && (
                            <> ({machine.draft.legalName})</>
                          )}
                        </>
                      ) : (
                        machine.draft.legalName
                      )}
                    </div>
                    <div className="mono">UPI ID: {machine.draft.upiId}</div>
                    {machine.draft.amount !== undefined && (
                      <div style={{ fontSize: '1.4rem', fontWeight: 800, color: '#FFD60A' }}>
                        Amount: ₹{machine.draft.amount}
                      </div>
                    )}
                    <ul style={{ margin: '4px 0 0', paddingLeft: '20px', color: '#E4E4E7' }}>
                      {machine.draft.fraudAssessment.reasons.map((r, i) => (
                        <li key={i}>{r}</li>
                      ))}
                    </ul>
                  </div>
                )}

                {machine.phase === 'AWAITING_PAYMENT_RECIPIENT' &&
                  machine.pendingRequestedAmount !== null && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                      <div>
                        <div style={{ fontSize: '1.3rem', fontWeight: 800, color: '#FFD60A' }}>
                          Amount Preserved: ₹{machine.pendingRequestedAmount.toLocaleString('en-IN')}
                        </div>
                        {machine.lastMissingRecipient && (
                          <div style={{ fontSize: '0.92rem', color: '#E2E8F0', marginTop: '4px' }}>
                            &ldquo;{machine.lastMissingRecipient}&rdquo; was not found in your Saved
                            Contacts. Choose a contact below or say a name.
                          </div>
                        )}
                      </div>
                      <div className="chip-grid">
                        {contacts.map((c) => (
                          <button
                            key={c.upiId}
                            type="button"
                            className="btn btn-primary"
                            onClick={() =>
                              processUserUtterance(
                                c.phoneNumber ? c.phoneNumber.slice(-4) : c.customNickname
                              )
                            }
                          >
                            {c.customNickname}
                            {c.customNickname.toLowerCase() !== c.legalName.toLowerCase()
                              ? ` (${c.legalName})`
                              : ''}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn"
                          onClick={() => processUserUtterance('Scan QR')}
                        >
                          Scan QR Instead
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger"
                          onClick={() => processUserUtterance('Cancel')}
                        >
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                {machine.phase === 'AWAITING_PAYMENT_AMOUNT' && machine.pendingRecipient && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div>
                      <div>
                        <strong>Recipient:</strong>{' '}
                        <span style={{ color: '#FFD60A', fontWeight: 800 }}>
                          {machine.pendingRecipient.customNickname ||
                            machine.pendingRecipient.legalName}
                        </span>
                        {machine.pendingRecipient.customNickname &&
                          machine.pendingRecipient.customNickname.toLowerCase() !==
                            machine.pendingRecipient.legalName.toLowerCase() && (
                            <> ({machine.pendingRecipient.legalName})</>
                          )}
                      </div>
                      <div className="mono">UPI ID: {machine.pendingRecipient.upiId}</div>
                    </div>
                    <div className="chip-grid">
                      {[100, 300, 500, 1000].map((amt) => (
                        <button
                          key={amt}
                          type="button"
                          className="btn btn-primary"
                          onClick={() => processUserUtterance(`${amt}`)}
                        >
                          Pay ₹{amt}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {machine.phase === 'QR_SCANNED_AWAITING_AMOUNT' && (
                  <div className="chip-grid">
                    {[50, 100, 250, 600].map((amt) => (
                      <button
                        key={amt}
                        type="button"
                        className="btn btn-primary"
                        onClick={() => processUserUtterance(`Pay ${amt} rupees`)}
                      >
                        Pay ₹{amt}
                      </button>
                    ))}
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => processUserUtterance('Cancel')}
                    >
                      Cancel
                    </button>
                  </div>
                )}

                {machine.phase === 'AWAITING_CONFIRMATION' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <div style={{ fontWeight: 700, color: '#FFD60A' }}>
                      Confirmation timeout: {secondsLeft}s remaining (out of {confirmationTotalSecs}s)
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
                      <button
                        type="button"
                        className="btn btn-success"
                        onClick={() => processUserUtterance('Yes confirm')}
                      >
                        Yes, Confirm Payment
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel Payment
                      </button>
                    </div>
                  </div>
                )}

                {machine.phase === 'AUTHENTICATING_BIOMETRIC' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <p style={{ margin: 0, fontWeight: 700, color: '#4ADE80' }}>
                      Verified Voice + Device Biometric Check in progress...
                    </p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() =>
                          void triggerBiometricAndFinalize(
                            machine,
                            true,
                            machine.guardianRequest?.status === 'APPROVED'
                              ? guardianConfig.guardianName
                              : undefined
                          )
                        }
                      >
                        Complete Verified Payment
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {machine.phase === 'AWAITING_GUARDIAN_APPROVAL' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                    <p style={{ margin: 0 }}>
                      Waiting for <strong>{guardianConfig.guardianName}</strong> to approve or decline in the Guardian Phone Simulator.
                    </p>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '12px' }}>
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={() => setGuardianDrawerOpen(true)}
                      >
                        <Smartphone size={20} aria-hidden="true" />
                        Open Guardian Phone Simulator
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel Request
                      </button>
                    </div>
                  </div>
                )}

                {(machine.phase === 'PAYMENT_SUCCEEDED_OFFER_RENAME' ||
                  machine.phase === 'AWAITING_RENAME_INPUT') &&
                  machine.lastCompletedTx && (
                    <form onSubmit={handleQuickRenameSubmit} className="input-row">
                      <label htmlFor="quick-rename-input" className="sr-only">
                        Save nickname for {machine.lastCompletedTx.legalName}
                      </label>
                      <input
                        id="quick-rename-input"
                        type="text"
                        className="text-input"
                        placeholder={`Save "${machine.lastCompletedTx.legalName}" as e.g. Kirana store`}
                        value={quickRenameValue}
                        onChange={(e) => setQuickRenameValue(e.target.value)}
                      />
                      <button type="submit" className="btn btn-primary">
                        Save Nickname
                      </button>
                      <button
                        type="button"
                        className="btn"
                        onClick={() => setMachine(createInitialSnapshot())}
                      >
                        Skip
                      </button>
                    </form>
                  )}

                {machine.phase === 'DISAMBIGUATE_CONTACT' && machine.pendingDisambiguation && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                    <p style={{ margin: 0, fontWeight: 700 }}>
                      {machine.pendingDisambiguation.action === 'BLOCK' ? (
                        <>Select which contact to <strong style={{ color: '#F87171' }}>block</strong>:</>
                      ) : machine.pendingDisambiguation.action === 'UNBLOCK' ? (
                        <>Select which contact to <strong style={{ color: '#4ADE80' }}>unblock</strong>:</>
                      ) : (
                        <>
                          Select which contact to rename to{' '}
                          <span style={{ color: '#FFD60A' }}>
                            &ldquo;{machine.pendingDisambiguation.newNickname}&rdquo;
                          </span>
                          :
                        </>
                      )}
                    </p>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                      {machine.pendingDisambiguation.candidates.map((cand) => (
                        <button
                          key={cand.upiId}
                          type="button"
                          className="btn"
                          style={{ justifyContent: 'space-between', textAlign: 'left' }}
                          onClick={() =>
                            processUserUtterance(
                              cand.phoneNumber
                                ? cand.phoneNumber.slice(-4)
                                : cand.legalName
                            )
                          }
                        >
                          <span>
                            <strong>{cand.legalName}</strong> ({cand.customNickname})
                          </span>
                          <span className="mono">
                            {cand.upiId}
                            {cand.phoneNumber ? ` • ••••${cand.phoneNumber.slice(-4)}` : ''}
                          </span>
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => processUserUtterance('Cancel')}
                    >
                      Cancel Rename
                    </button>
                  </div>
                )}
                {machine.phase === 'DISAMBIGUATE_QUERY_CONTACT' &&
                  machine.pendingQueryDisambiguation && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      <p style={{ margin: 0, fontWeight: 700 }}>
                        Which{' '}
                        <span style={{ color: '#FFD60A' }}>
                          &ldquo;{machine.pendingQueryDisambiguation.targetQuery}&rdquo;
                        </span>{' '}
                        do you want to check payments for?
                      </p>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {machine.pendingQueryDisambiguation.candidates.map((cand) => (
                          <button
                            key={cand.upiId}
                            type="button"
                            className="btn"
                            style={{ justifyContent: 'space-between', textAlign: 'left' }}
                            onClick={() =>
                              processUserUtterance(
                                cand.phoneNumber ? cand.phoneNumber.slice(-4) : cand.legalName
                              )
                            }
                          >
                            <span>
                              <strong>{cand.legalName}</strong> ({cand.customNickname})
                            </span>
                            <span className="mono">
                              {cand.upiId}
                              {cand.phoneNumber ? ` • ••••${cand.phoneNumber.slice(-4)}` : ''}
                            </span>
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel Query
                      </button>
                    </div>
                  )}

                {machine.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' &&
                  machine.pendingPaymentDisambiguation && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                      <p>
                        Multiple saved contacts matched{' '}
                        <span style={{ color: '#FFD60A' }}>
                          &ldquo;{machine.pendingPaymentDisambiguation.recipientQuery}&rdquo;
                        </span>
                        {machine.pendingPaymentDisambiguation.amount !== null ? (
                          <>
                            {' '}
                            for{' '}
                            <strong className="mono">
                              ₹{machine.pendingPaymentDisambiguation.amount.toLocaleString('en-IN')}
                            </strong>
                            . Which contact should receive this payment?
                          </>
                        ) : (
                          '. Which contact would you like to pay?'
                        )}
                      </p>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
                        {machine.pendingPaymentDisambiguation.candidates.map((cand) => (
                          <button
                            key={cand.upiId}
                            type="button"
                            className="btn"
                            style={{ justifyContent: 'space-between', textAlign: 'left' }}
                            onClick={() =>
                              processUserUtterance(
                                cand.phoneNumber ? cand.phoneNumber.slice(-4) : cand.legalName
                              )
                            }
                          >
                            <span>
                              <strong>{cand.legalName}</strong> ({cand.customNickname})
                            </span>
                            <span className="mono">
                              {cand.upiId}
                              {cand.phoneNumber ? ` • ••••${cand.phoneNumber.slice(-4)}` : ''}
                            </span>
                          </button>
                        ))}
                      </div>
                      <button
                        type="button"
                        className="btn btn-danger"
                        onClick={() => processUserUtterance('Cancel')}
                      >
                        Cancel Payment
                      </button>
                    </div>
                  )}
              </section>
            )}

            {/* Quick Voice & Accessibility Controls on Home Screen */}
            <section className="card" aria-label="Voice and Audio Preferences">
              <div className="controls-grid">
                <button
                  type="button"
                  className="toggle-tile"
                  aria-pressed={wakeWordStandby}
                  onClick={() => setWakeWordStandby((v) => !v)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <Mic size={18} aria-hidden="true" />
                    Wake Standby (Say &quot;Suno Chai&quot; to turn mic ON)
                  </span>
                  <span className="toggle-pill">{wakeWordStandby ? 'ON' : 'OFF'}</span>
                </button>

                <button
                  type="button"
                  className="toggle-tile"
                  aria-pressed={seniorGuidedMode}
                  onClick={() => setSeniorGuidedMode((v) => !v)}
                >
                  <span>Senior Guided Mode</span>
                  <span className="toggle-pill">{seniorGuidedMode ? 'ON' : 'OFF'}</span>
                </button>

                <button
                  type="button"
                  className="toggle-tile"
                  aria-pressed={privateEarphoneMode}
                  onClick={() => setPrivateEarphoneMode((v) => !v)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <Headphones size={18} aria-hidden="true" />
                    Private Earphone Mode
                  </span>
                  <span className="toggle-pill">{privateEarphoneMode ? 'ON' : 'OFF'}</span>
                </button>

                <button
                  type="button"
                  className="toggle-tile"
                  aria-pressed={publicReceiptAnnouncement}
                  onClick={() => setPublicReceiptAnnouncement((v) => !v)}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
                    <Volume2 size={18} aria-hidden="true" />
                    Public Receipt
                  </span>
                  <span className="toggle-pill">
                    {publicReceiptAnnouncement ? 'ON' : 'OFF'}
                  </span>
                </button>
              </div>

              <div>
                <div style={{ fontWeight: 700, marginBottom: '8px' }}>
                  Speech Speed &bull; Voice: {activeVoiceLabel ?? 'Female Auto'}
                </div>
                <div className="speed-group" role="group" aria-label="Speech Speed">
                  {(
                    [
                      { id: 'slow', label: 'SLOW (0.65x)' },
                      { id: 'normal', label: 'NORMAL (0.82x)' },
                      { id: 'fast', label: 'FAST (0.98x)' },
                    ] as Array<{ id: SpeechSpeed; label: string }>
                  ).map((spd) => (
                    <button
                      key={spd.id}
                      type="button"
                      className="speed-btn"
                      aria-pressed={speechSpeed === spd.id}
                      onClick={() => setSpeechSpeed(spd.id)}
                    >
                      {spd.label}
                    </button>
                  ))}
                </div>
              </div>
            </section>

            {/* Sample Commands */}
            <section className="card" aria-label="Sample Voice Commands">
              <div style={{ fontWeight: 700 }}>Try Sample Commands (tap or speak):</div>
              <div className="chip-grid">
                {HOME_SAMPLE_COMMANDS.map((cmd) => (
                  <button
                    key={cmd}
                    type="button"
                    className="sample-chip"
                    onClick={() => processUserUtterance(cmd)}
                  >
                    &quot;{cmd}&quot;
                  </button>
                ))}
              </div>
            </section>

            {/* Conversational Transcript */}
            <section className="card" aria-label="Conversation History">
              <div className="status-row" style={{ justifyContent: 'space-between' }}>
                <h2 style={{ margin: 0, fontSize: '1.2rem', color: '#FFD60A' }}>
                  Conversation &amp; Spoken Output
                </h2>
                <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => processUserUtterance('Repeat')}
                  >
                    <Repeat size={18} aria-hidden="true" />
                    Repeat
                  </button>
                  <button
                    type="button"
                    className={isReadingTransactions ? 'btn btn-danger' : 'btn'}
                    onClick={() => {
                      voiceEngineRef.current?.stopSpeech();
                      setIsReadingTransactions(false);
                    }}
                  >
                    <VolumeX size={18} aria-hidden="true" />
                    {isReadingTransactions ? 'Stop Reading' : 'Stop Speech'}
                  </button>
                </div>
              </div>

              <div className="transcript-feed">
                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={`msg-bubble ${
                      m.sender === 'CHAI'
                        ? 'msg-chai'
                        : m.sender === 'USER'
                          ? 'msg-user'
                          : m.sender === 'GUARDIAN'
                            ? 'msg-guardian'
                            : ''
                    }`}
                  >
                    <div className="msg-meta">
                      {m.sender} &bull; {m.timestamp}
                      {m.privateSensitive ? ' • PRIVATE AUDIO' : ''}
                    </div>
                    <div>{m.text}</div>
                  </div>
                ))}
              </div>
            </section>
          </div>
        )}

        {activeTab === 'contacts' && (
          <SavedContactsTab
            contacts={contacts}
            onClose={() => closeActiveSubView('contacts', true)}
            onSaveOrRename={(upiId, customNickname, legalName) => {
              const saved = saveOrRenameContact({ upiId, customNickname, legalName });
              syncNicknameToTransactions(upiId, saved.customNickname);
              refreshStoreState();
              const msg = `Saved ${saved.legalName} as "${saved.customNickname}".`;
              appendMessage('CHAI', msg);
              voiceEngineRef.current?.speak(msg);
            }}
            onDelete={(upiId) => {
              const updated = deleteContact(upiId);
              setContacts(updated);
              const msg = `Removed ${upiId} from Saved Contacts.`;
              appendMessage('SYSTEM', msg);
              voiceEngineRef.current?.speak(msg);
            }}
            onToggleBlock={(upiId, nextBlocked) => {
              const updated = setContactBlockedStatus(upiId, nextBlocked);
              refreshStoreState();
              if (updated) {
                const label = updated.customNickname || updated.legalName;
                const msg = nextBlocked
                  ? `${label} has been blocked. Future payments to them are disabled.`
                  : `${label} has been unblocked. You can pay them again.`;
                appendMessage('CHAI', msg);
                voiceEngineRef.current?.speak(msg);
              }
            }}
            onQuickPayPrompt={(contact) => {
              setActiveTab('home');
              const amount = contact.lastPaidAmount > 0 ? contact.lastPaidAmount : 60;
              processUserUtterance(`Pay ${amount} to ${contact.customNickname}`);
            }}
          />
        )}

        {activeTab === 'expenses' && (
          <ExpensesTab
            balance={balance}
            transactions={transactions}
            onClose={() => closeActiveSubView('passbook', true)}
            isReadingTransactions={isReadingTransactions}
            onReadTransactions={(count) => startReadingPassbook(count)}
            onStopReading={() => {
              voiceEngineRef.current?.stopSpeech();
              setIsReadingTransactions(false);
              appendMessage('CHAI', 'Stopped reading transactions.');
            }}
            onRunCommand={(cmd) => {
              setActiveTab('home');
              processUserUtterance(cmd);
            }}
            onResetDemo={handleResetDemo}
          />
        )}

        {activeTab === 'settings' && (
          <SettingsTab
            onClose={() => closeActiveSubView('settings', true)}
            guardianConfig={guardianConfig}
            onUpdateGuardianConfig={(nextCfg) => {
              const saved = saveGuardianConfig(nextCfg);
              setGuardianConfig(saved);
            }}
            seniorGuidedMode={seniorGuidedMode}
            onToggleSeniorMode={() => setSeniorGuidedMode((v) => !v)}
            privateEarphoneMode={privateEarphoneMode}
            onTogglePrivateEarphoneMode={() => setPrivateEarphoneMode((v) => !v)}
            publicReceiptAnnouncement={publicReceiptAnnouncement}
            onTogglePublicReceiptAnnouncement={() =>
              setPublicReceiptAnnouncement((v) => !v)
            }
            speechSpeed={speechSpeed}
            onChangeSpeechSpeed={setSpeechSpeed}
            availableVoices={availableVoices}
            selectedVoiceURI={selectedVoiceURI}
            activeVoiceLabel={activeVoiceLabel}
            onSelectVoiceURI={setSelectedVoiceURI}
            onTestFemaleVoice={() =>
              voiceEngineRef.current?.speak(
                'Namaste! I am Chai, your accessible female voice payment assistant for ChaiPe. How can I help you today?',
                { forceSpeak: true }
              )
            }
            sttProvider={sttProvider}
            onChangeSTTProvider={setSttProvider}
            wisprApiKey={wisprApiKey}
            onChangeWisprApiKey={setWisprApiKey}
            geminiApiKey={geminiApiKey}
            onChangeGeminiApiKey={(nextKey) => {
              const saved = saveGeminiApiKey(nextKey);
              setGeminiApiKey(saved);
              setNluEngineSource(saved || envGeminiKeyConfigured ? 'gemini' : 'local_fallback');
              setAiConnectionStatus({
                state: 'idle',
                message:
                  saved || envGeminiKeyConfigured
                    ? 'Key saved — click Test AI Connection'
                    : NO_GEMINI_KEY_MESSAGE,
              });
            }}
            envGeminiKeyConfigured={envGeminiKeyConfigured}
            aiConnectionStatus={aiConnectionStatus}
            onTestGeminiConnection={async () => {
              setAiConnectionStatus({
                state: 'testing',
                message: 'Testing connection to Gemini 3.5 Flash-Lite...',
              });
              const res = await testGeminiConnection(geminiApiKeyRef.current || undefined);
              setAiConnectionStatus({
                state: res.ok
                  ? 'connected'
                  : res.message === NO_GEMINI_KEY_MESSAGE
                    ? 'idle'
                    : 'error',
                message: res.message,
              });
              setNluEngineSource(res.ok ? 'gemini' : 'local_fallback');
            }}
            adapterNames={adapterNames}
            requireWakeWord={requireWakeWord}
            onToggleRequireWakeWord={() => setRequireWakeWord((v) => !v)}
          />
        )}
      </main>

      {/* Persistent Wispr Flow Dictation & Global Voice Command Bar (active across all tabs) */}
      <section aria-label="Persistent Voice Command Bar" style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {activeTab !== 'home' && messages.length > 0 && (
          <div className="msg-bubble msg-chai" aria-live="polite">
            <div className="msg-meta">LATEST CHAI RESPONSE</div>
            <div>{messages[messages.length - 1].text}</div>
          </div>
        )}

        <form className="card" onSubmit={handleManualSubmit}>
          <div className="status-row" style={{ justifyContent: 'space-between' }}>
            <label htmlFor="manual-command-input" style={{ fontWeight: 700 }}>
              Wispr Flow Dictation / Command Input
            </label>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn"
                style={{ minHeight: '44px', padding: '8px 14px', fontSize: '0.9rem' }}
                onClick={() => manualInputRef.current?.focus()}
              >
                Focus for Wispr Flow
              </button>
              <button
                type="button"
                className="toggle-tile"
                style={{ minHeight: '44px', padding: '8px 12px', fontSize: '0.88rem' }}
                aria-pressed={autoRunWisprDictation}
                onClick={() => setAutoRunWisprDictation((v) => !v)}
              >
                <span>Auto-Run Dictation</span>
                <span className="toggle-pill">
                  {autoRunWisprDictation ? 'ON' : 'OFF'}
                </span>
              </button>
              <button
                type="button"
                className="toggle-tile"
                style={{ minHeight: '44px', padding: '8px 12px', fontSize: '0.88rem' }}
                aria-expanded={aiDrawerOpen}
                onClick={() => setAiDrawerOpen((v) => !v)}
              >
                <span>AI NLU Router</span>
                <span className="toggle-pill">
                  {aiConnectionStatus.state === 'connected'
                    ? 'AI: Gemini Active'
                    : aiConnectionStatus.state === 'error'
                      ? 'AI Error'
                      : geminiApiKey.trim() || envGeminiKeyConfigured
                        ? 'Gemini 3.5'
                        : 'Zero-Key Local NLP'}
                </span>
              </button>
            </div>
          </div>
          {!geminiApiKey.trim() &&
            !envGeminiKeyConfigured &&
            aiConnectionStatus.state !== 'connected' && (
              <div
                role="status"
                aria-live="polite"
                style={{
                  fontSize: '0.84rem',
                  fontWeight: 700,
                  color: '#93C5FD',
                }}
              >
                {NO_GEMINI_KEY_MESSAGE}
              </div>
            )}
          <div className="input-row">
            <input
              ref={manualInputRef}
              id="manual-command-input"
              type="text"
              className="text-input"
              placeholder='Click here & hold your Wispr Flow hotkey (or type): "Pay 400 to Ramesh", "Block Ramesh Kumar"...'
              value={manualInput}
              onChange={handleCommandInputChange}
            />
            <button type="submit" className="btn btn-primary">
              <Send size={20} aria-hidden="true" />
              Send Command
            </button>
          </div>
          {wisprDictationPending && (
            <div style={{ color: '#FFD60A', fontWeight: 700 }} aria-live="polite">
              Wispr Flow dictation detected — running automatically 1.5s after text stops changing...
            </div>
          )}
          {aiRoutingBusy && (
            <div style={{ color: '#00BAF2', fontWeight: 700 }} aria-live="polite">
              Understanding your request with Chai AI NLU ({nluEngineSource === 'gemini' ? 'Gemini 3.5 Flash-Lite' : 'Local Fuzzy NLU'})...
            </div>
          )}

          {/* Collapsible Gemini API Key Settings Drawer */}
          {aiDrawerOpen && (
            <div
              role="region"
              aria-label="Gemini AI NLU Settings Drawer"
              style={{
                marginTop: '10px',
                padding: '12px 14px',
                borderRadius: '12px',
                border:
                  aiConnectionStatus.state === 'error'
                    ? '1px solid rgba(239, 68, 68, 0.6)'
                    : '1px solid rgba(0, 186, 242, 0.35)',
                background: 'rgba(10, 25, 58, 0.72)',
                display: 'flex',
                flexDirection: 'column',
                gap: '8px',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}>
                <strong style={{ color: '#00BAF2' }}>
                  Gemini 3.5 Flash-Lite NLU Configuration (VITE_GEMINI_API_KEY)
                </strong>
                <span
                  role="status"
                  aria-live="polite"
                  style={{
                    fontSize: '0.84rem',
                    fontWeight: 700,
                    color:
                      aiConnectionStatus.state === 'connected'
                        ? '#4ADE80'
                        : aiConnectionStatus.state === 'error'
                          ? '#F87171'
                          : '#CBD5E1',
                  }}
                >
                  {aiConnectionStatus.message}
                </span>
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                <input
                  id="drawer-gemini-api-key"
                  aria-label="Gemini API Key"
                  type={showGeminiKey ? 'text' : 'password'}
                  className="text-input"
                  style={{ flex: 1, minWidth: '220px' }}
                  placeholder={
                    envGeminiKeyConfigured
                      ? 'VITE_GEMINI_API_KEY active from .env (paste here to override)'
                      : 'Paste Gemini API key (optional — Smart Local NLU works without a key)'
                  }
                  value={geminiApiKey}
                  onChange={(e) => {
                    const saved = saveGeminiApiKey(e.target.value);
                    setGeminiApiKey(saved);
                    setNluEngineSource(
                      saved || envGeminiKeyConfigured ? 'gemini' : 'local_fallback'
                    );
                    setAiConnectionStatus({
                      state: 'idle',
                      message:
                        saved || envGeminiKeyConfigured
                          ? 'Key updated — click Test AI Connection to verify.'
                          : NO_GEMINI_KEY_MESSAGE,
                    });
                  }}
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ minHeight: '44px' }}
                  disabled={aiConnectionStatus.state === 'testing'}
                  onClick={async () => {
                    setAiConnectionStatus({
                      state: 'testing',
                      message: 'Testing connection to Gemini 3.5 Flash-Lite...',
                    });
                    const res = await testGeminiConnection(geminiApiKeyRef.current || undefined);
                    setAiConnectionStatus({
                      state: res.ok
                        ? 'connected'
                        : res.message === NO_GEMINI_KEY_MESSAGE
                          ? 'idle'
                          : 'error',
                      message: res.message,
                    });
                    setNluEngineSource(res.ok ? 'gemini' : 'local_fallback');
                  }}
                >
                  {aiConnectionStatus.state === 'testing' ? 'Testing...' : 'Test AI Connection'}
                </button>
                <button
                  type="button"
                  className="btn"
                  style={{ minHeight: '44px' }}
                  onClick={() => setShowGeminiKey((v) => !v)}
                >
                  {showGeminiKey ? 'Hide' : 'Show'}
                </button>
                {geminiApiKey && (
                  <button
                    type="button"
                    className="btn btn-danger"
                    style={{ minHeight: '44px' }}
                    onClick={() => {
                      saveGeminiApiKey('');
                      setGeminiApiKey('');
                      setNluEngineSource(envGeminiKeyConfigured ? 'gemini' : 'local_fallback');
                      setAiConnectionStatus({
                        state: 'idle',
                        message: envGeminiKeyConfigured
                          ? 'Using VITE_GEMINI_API_KEY — click Test AI Connection to verify.'
                          : NO_GEMINI_KEY_MESSAGE,
                      });
                    }}
                  >
                    Clear Key
                  </button>
                )}
              </div>
              <div style={{ fontSize: '0.82rem', color: '#94A3B8' }}>
                All financial actions still pass deterministic TypeScript guardrails (wallet balance, 30s confirmation state, and Guardian Co-Sign limits).
              </div>
            </div>
          )}
        </form>
      </section>

      {/* Paytm Style Fixed Bottom Navigation Dock */}
      <nav className="paytm-bottom-bar" role="navigation" aria-label="Bottom Navigation">
        <button
          type="button"
          className="nav-dock-btn"
          aria-selected={activeTab === 'home'}
          onClick={() => setActiveTab('home')}
        >
          <Home size={22} aria-hidden="true" />
          <span>Home</span>
        </button>

        <button
          type="button"
          className="nav-dock-btn"
          aria-selected={activeTab === 'contacts'}
          onClick={() => setActiveTab('contacts')}
        >
          <BookUser size={22} aria-hidden="true" />
          <span>Contacts</span>
        </button>

        {/* Floating Center Scan QR Button */}
        <button
          type="button"
          className="nav-dock-scan-btn"
          onClick={() => setQrDrawerOpen(true)}
          aria-label="Scan Any QR Code"
          title="Scan Any QR"
        >
          <QrCode size={26} aria-hidden="true" />
        </button>

        <button
          type="button"
          className="nav-dock-btn"
          aria-selected={activeTab === 'expenses'}
          onClick={() => setActiveTab('expenses')}
        >
          <Wallet size={22} aria-hidden="true" />
          <span>Passbook</span>
        </button>

        <button
          type="button"
          className="nav-dock-btn"
          aria-selected={activeTab === 'settings'}
          onClick={() => setActiveTab('settings')}
        >
          <Settings size={22} aria-hidden="true" />
          <span>Settings</span>
        </button>
      </nav>

      {/* Smart QR Scanner & 4-Preset Demo Simulator */}
      <QrScannerDrawer
        isOpen={qrDrawerOpen}
        onClose={() => closeActiveSubView('qr', true)}
        onQrDetected={handleQrDetected}
        lastAssessment={lastAssessment}
        voiceState={voiceState}
        interimTranscript={interimTranscript}
        bufferCountdownMs={bufferCountdownMs}
        bufferText={bufferState.text}
        graceCountdownMs={graceCountdownMs}
        graceText={
          gracePending
            ? stripWakeWordsAndPoliteFillers(gracePending.rawText) || gracePending.rawText
            : undefined
        }
        onCancelVoicePending={() => cancelPendingVoiceAction(true)}
        onRunVoiceNow={flushBufferedSpeechNow}
        cameraActionRequest={cameraCommand}
      />

      {/* Guardian Phone Simulator Modal */}
      <GuardianDrawer
        isOpen={guardianDrawerOpen}
        onClose={() => closeActiveSubView('guardian', true)}
        guardianConfig={guardianConfig}
        request={machine.guardianRequest}
        onDecision={handleGuardianDecision}
      />
    </div>
  );
}

export default App;

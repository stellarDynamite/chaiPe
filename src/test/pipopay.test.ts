import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getContactByUpiId,
  loadContacts,
  resetContactsToDemo,
  saveOrRenameContact,
} from '../modules/contactDirectory';
import {
  levenshteinSimilarity,
  phoneticNormalize,
  resolveContactMatches,
} from '../modules/contactResolver';
import { analyzeExpenses, formatTransactionsForSpeech } from '../modules/expenseAnalytics';
import { evaluateFraudRisk, parseUpiUri } from '../modules/fraudShield';
import {
  DEFAULT_GUARDIAN_CONFIG,
  loadGuardianConfig,
  requiresGuardianApproval,
  saveGuardianConfig,
} from '../modules/guardianService';
import {
  classifyIntent,
  containsChaiWakeWord,
  stripWakeWordsAndPoliteFillers,
} from '../modules/intentClassifier';
import { executeSimulatedPayment, verifyUserPresenceWithPasskey } from '../modules/paymentService';
import { DEMO_QR_PRESETS } from '../modules/qrScanner';
import {
  buildAiNluRequestContext,
  CONFIRMATION_TIMEOUT_MS,
  createInitialSnapshot,
  finalizeSimulatedPayment,
  handleQrScanned,
  resolveGuardianDecision,
  transitionWithAiNlu,
  transitionWithIntent,
} from '../modules/stateMachine';
import {
  GEMINI_NLU_RESPONSE_SCHEMA,
  getEnvGeminiApiKey,
  NO_GEMINI_KEY_MESSAGE,
  resolveGeminiApiKey,
  routeWithAiNlu,
  routeWithLocalFuzzyFallback,
  testGeminiConnection,
} from '../modules/aiNluService';
import {
  encodeFloat32To16kWavBase64,
  evaluateWakeSessionGate,
  isExplicitCancelBargeIn,
  isSessionSleepPhrase,
  isStopReadingBargeIn,
  POST_TTS_RESUME_DELAY_MS,
  redactSensitiveDetailsForSpeaker,
  selectPreferredFemaleVoice,
  SESSION_INACTIVITY_TIMEOUT_MS,
  speedToRate,
  STTAdapter,
  TTSAdapter,
  UTTERANCE_SILENCE_BUFFER_MS,
  UtteranceBuffer,
  VoiceEngine,
  WebSpeechSTTAdapter,
  WebSpeechTTSAdapter,
} from '../modules/voiceEngine';
import {
  INITIAL_DEMO_BALANCE,
  loadBalance,
  loadTransactions,
  resetDemoWallet,
} from '../modules/walletStore';

describe('ChaiPe Core Engines', () => {
  beforeEach(() => {
    localStorage.clear();
    resetDemoWallet();
    resetContactsToDemo();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe('Intent Classification & Accidental Payment Guard', () => {
    it('classifies all core voice intents in English and Hinglish', () => {
      expect(classifyIntent('Scan QR').intent).toBe('SCAN_QR');
      expect(classifyIntent('Check balance').intent).toBe('CHECK_BALANCE');
      expect(classifyIntent('Aaj kitna kharcha hua?').intent).toBe('VIEW_EXPENSES');
      expect(classifyIntent('Abhi 500 bhejo').intent).toBe('INITIATE_PAYMENT');
      expect(classifyIntent('Pay 85 rupees').intent).toBe('INITIATE_PAYMENT');
      expect(classifyIntent('Yes confirm', 'AWAITING_CONFIRMATION').intent).toBe('CONFIRM_PAYMENT');
      expect(classifyIntent('Cancel').intent).toBe('CANCEL_PAYMENT');
      expect(classifyIntent('Save this as Dudh wala bhaiya').nickname).toBe('Dudh wala bhaiya');
      expect(classifyIntent('Isse Kirana store naam se save karo').nickname).toBe('Kirana store');
      expect(classifyIntent('Set guardian limit to 1000').guardianLimit).toBe(1000);
      expect(classifyIntent('Repeat').intent).toBe('REPEAT_LAST');
      expect(classifyIntent('Stop listening').intent).toBe('STOP_LISTENING');
      expect(classifyIntent('Suno Chai').intent).toBe('ACTIVATE_WAKE_WORD');
      expect(classifyIntent('Suno Chai check balance').intent).toBe('CHECK_BALANCE');
    });

    it('blocks casual or future-tense money statements via Accidental Payment Guard', () => {
      const futureHinglish = classifyIntent('Kal 500 dunga');
      expect(futureHinglish.accidentalPaymentBlocked).toBe(true);
      expect(futureHinglish.intent).toBe('UNKNOWN');

      const obligation = classifyIntent('Mujhe 500 dene hain');
      expect(obligation.accidentalPaymentBlocked).toBe(true);
      expect(obligation.intent).toBe('UNKNOWN');

      const futureEnglish = classifyIntent('I will pay 500 tomorrow');
      expect(futureEnglish.accidentalPaymentBlocked).toBe(true);
      expect(futureEnglish.intent).toBe('UNKNOWN');
    });
    it('understands Devanagari Hindi commands and Devanagari numerals, and guards future Hindi statements', () => {
      expect(classifyIntent('सुनो चाय').intent).toBe('ACTIVATE_WAKE_WORD');
      expect(classifyIntent('बैलेंस चेक करो').intent).toBe('CHECK_BALANCE');
      expect(classifyIntent('क्यूआर स्कैन करो').intent).toBe('SCAN_QR');
      expect(classifyIntent('आज कितना खर्चा हुआ').intent).toBe('VIEW_EXPENSES');
      expect(classifyIntent('अभी ५०० भेजो').intent).toBe('INITIATE_PAYMENT');
      expect(classifyIntent('अभी ५०० भेजो').amount).toBe(500);
      expect(classifyIntent('हाँ', 'AWAITING_CONFIRMATION').intent).toBe('CONFIRM_PAYMENT');
      expect(classifyIntent('कैंसल').intent).toBe('CANCEL_PAYMENT');
      expect(classifyIntent('इसे किराना स्टोर नाम से सेव करो').nickname).toBe('किराना स्टोर');
      expect(classifyIntent('गार्डियन लिमिट १००० रखो').guardianLimit).toBe(1000);

      const futureHindi = classifyIntent('कल ५०० दूंगा');
      expect(futureHindi.accidentalPaymentBlocked).toBe(true);
      expect(futureHindi.intent).toBe('UNKNOWN');
    });

    it('handles natural conversational phrasing, greetings, and noisy requests safely', () => {
      const chattyBalance = transitionWithIntent(
        createInitialSnapshot(),
        'hey bro how are you, can u please please go to my account the check what is my current balance',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(chattyBalance.intent.intent).toBe('CHECK_BALANCE');
      expect(chattyBalance.effect.speak).toContain('thanks for asking');
      expect(chattyBalance.effect.speak).toContain(`₹${INITIAL_DEMO_BALANCE}`);

      const smallTalkOnly = transitionWithIntent(
        createInitialSnapshot(),
        'hey bro how are you doing today',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(smallTalkOnly.intent.intent).toBe('SMALL_TALK');
      expect(smallTalkOnly.effect.speak).toContain('Chai');

      const thanks = classifyIntent('thank you so much bro');
      expect(thanks.intent).toBe('SMALL_TALK');

      const chattyQr = classifyIntent('hey can you please open the camera to scan a qr code');
      expect(chattyQr.intent).toBe('SCAN_QR');

      const chattyExpenses = classifyIntent('hello, how much did I spend on groceries?');
      expect(chattyExpenses.intent).toBe('VIEW_EXPENSES');
      expect(chattyExpenses.expenseCategory).toBe('Grocery');

      const chattyPayment = classifyIntent(
        'hey bro please pay 60 rupees to dudh wala bhaiya right now'
      );
      expect(chattyPayment.intent).toBe('INITIATE_PAYMENT');
      expect(chattyPayment.amount).toBe(60);
      expect(chattyPayment.recipientQuery).toBe('dudh wala bhaiya');

      const chattyGuardian = classifyIntent('can you change my guardian limit to 1500 rupees');
      expect(chattyGuardian.intent).toBe('SET_GUARDIAN_LIMIT');
      expect(chattyGuardian.guardianLimit).toBe(1500);

      // Greeting must NEVER bypass Accidental Payment Guard
      const guardedChattyFuture = classifyIntent('hey bro how are you, I will pay 500 tomorrow');
      expect(guardedChattyFuture.accidentalPaymentBlocked).toBe(true);
      expect(guardedChattyFuture.intent).toBe('UNKNOWN');
    });

    it('activates mic on any "Suno Chai" / "Chai" wake phrase without false-triggering on ChaiPe or Chai Tapri', () => {
      for (const phrase of [
        'chai',
        'suno chai',
        'hey chai',
        'yo bro chai',
        'ok turn on mic chai',
        'अरे चाय',
      ]) {
        expect(containsChaiWakeWord(phrase)).toBe(true);
        const res = transitionWithIntent(createInitialSnapshot(), phrase, {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        });
        expect(res.intent.intent).toBe('ACTIVATE_WAKE_WORD');
        expect(res.intent.activateMic).toBe(true);
        expect(res.effect.activateMic).toBe(true);
      }

      // Command + chai or suno chai + command both activate mic AND run the command
      const afterWake = transitionWithIntent(
        createInitialSnapshot(),
        'hey bro suno chai check my current balance',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(afterWake.intent.intent).toBe('CHECK_BALANCE');
      expect(afterWake.effect.activateMic).toBe(true);
      expect(afterWake.effect.speak).toContain(`₹${INITIAL_DEMO_BALANCE}`);

      const beforeWake = transitionWithIntent(createInitialSnapshot(), 'check balance chai', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(beforeWake.intent.intent).toBe('CHECK_BALANCE');
      expect(beforeWake.effect.activateMic).toBe(true);

      // "ChaiPe" and "Chai Tapri" do not false-trigger wake-word stripping, and "chai stop listening" stays stopped
      expect(containsChaiWakeWord('check my ChaiPe balance')).toBe(false);
      expect(containsChaiWakeWord('Pay 20 to Chai Tapri')).toBe(false);
      const stopWithWake = transitionWithIntent(createInitialSnapshot(), 'suno chai stop listening', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(stopWithWake.intent.intent).toBe('STOP_LISTENING');
      expect(stopWithWake.effect.stopListening).toBe(true);
      expect(stopWithWake.effect.activateMic).toBeUndefined();
    });
  });

  describe('Fraud Shield & Demo QR Presets', () => {
    it('correctly classifies Verified, Unverified, Warning, and Blocked QRs', () => {
      const verified = evaluateFraudRisk(DEMO_QR_PRESETS[0].payload);
      expect(verified.status).toBe('VERIFIED');
      expect(verified.payload?.upiId).toBe('laxmikirana@okaxis');

      const unverified = evaluateFraudRisk(DEMO_QR_PRESETS[1].payload);
      expect(unverified.status).toBe('UNVERIFIED');
      expect(unverified.spokenAdvisory).toContain('authoritative bank registry');

      const warning = evaluateFraudRisk(DEMO_QR_PRESETS[2].payload);
      expect(warning.status).toBe('WARNING');
      expect(warning.payload?.prefilledAmount).toBe(2500);

      const blocked = evaluateFraudRisk(DEMO_QR_PRESETS[3].payload);
      expect(blocked.status).toBe('BLOCKED');
      expect(blocked.payload).toBeNull();
    });

    it('flags mid-session QR recipient switches as WARNING', () => {
      const switched = evaluateFraudRisk(DEMO_QR_PRESETS[0].payload, {
        previousUpiIdInSession: 'other@okaxis',
      });
      expect(switched.status).toBe('WARNING');
      expect(switched.reasons.some((r) => r.includes('mid-session'))).toBe(true);
    });
  });

  describe('Deterministic State Machine, Guardian Co-Sign & Safety Rules', () => {
    it('rejects out-of-state "yes" when no payment is awaiting confirmation', () => {
      const init = createInitialSnapshot();
      const { next, effect } = transitionWithIntent(init, 'yes', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(next.phase).toBe('IDLE');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);
      expect(effect.speak).toContain('no payment waiting');
    });

    it('enforces 30-second confirmation timeout and invalidates confirmation on amount change', () => {
      const now = 1_000_000;
      const qrRes = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now,
      });
      expect(qrRes.next.phase).toBe('QR_SCANNED_AWAITING_AMOUNT');

      const amt1 = transitionWithIntent(qrRes.next, 'Pay 100 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now,
      });
      expect(amt1.next.phase).toBe('AWAITING_CONFIRMATION');
      const firstKey = amt1.next.draft?.idempotencyKey;

      // Change amount -> invalidates prior confirmation & assigns new idempotency key
      const amt2 = transitionWithIntent(amt1.next, 'Pay 200 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 5_000,
      });
      expect(amt2.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(amt2.next.draft?.amount).toBe(200);
      expect(amt2.next.draft?.idempotencyKey).not.toBe(firstKey);

      // Expired after 30s -> cancelled
      const expired = transitionWithIntent(amt2.next, 'Yes confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 5_000 + CONFIRMATION_TIMEOUT_MS + 1,
      });
      expect(expired.next.phase).toBe('IDLE');
      expect(expired.effect.speak).toContain('expired');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);
    });

    it('pauses above Guardian threshold and completes or cancels based on Guardian decision', () => {
      const now = 2_000_000;
      const qrRes = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[2].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG, // limit ₹500
        seniorGuidedMode: false,
        now,
      });
      // Pre-filled ₹2,500 enters AWAITING_CONFIRMATION
      expect(qrRes.next.phase).toBe('AWAITING_CONFIRMATION');

      // Confirming > ₹500 pauses for Guardian Co-Sign
      const confirmRes = transitionWithIntent(qrRes.next, 'Yes confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 1000,
      });
      expect(confirmRes.next.phase).toBe('AWAITING_GUARDIAN_APPROVAL');
      expect(confirmRes.effect.openGuardianDrawer).toBe(true);
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Decline path leaves balance untouched
      const declined = resolveGuardianDecision(
        confirmRes.next,
        'DECLINED',
        DEFAULT_GUARDIAN_CONFIG
      );
      expect(declined.next.phase).toBe('IDLE');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Approve path completes payment
      const approved = resolveGuardianDecision(
        confirmRes.next,
        'APPROVED',
        DEFAULT_GUARDIAN_CONFIG
      );
      expect(approved.next.phase).toBe('AUTHENTICATING_BIOMETRIC');
      const finalRes = finalizeSimulatedPayment(
        approved.next,
        'VOICE_ACCESSIBLE_FALLBACK',
        DEFAULT_GUARDIAN_CONFIG.guardianName
      );
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE - 2500);
      expect(finalRes.next.lastCompletedTx?.guardianApprovedBy).toBe('Rohan - Son');
    });

    it('prevents duplicate debit via idempotency keys', () => {
      const first = executeSimulatedPayment({
        idempotencyKey: 'dup_key_1',
        upiId: 'laxmikirana@okaxis',
        legalName: 'M/S LAXMI KIRANA STORES',
        amount: 100,
        fraudStatus: 'VERIFIED',
        authMethod: 'VOICE_ACCESSIBLE_FALLBACK',
      });
      expect(first.success).toBe(true);
      expect(loadBalance()).toBe(3400);

      const second = executeSimulatedPayment({
        idempotencyKey: 'dup_key_1',
        upiId: 'laxmikirana@okaxis',
        legalName: 'M/S LAXMI KIRANA STORES',
        amount: 100,
        fraudStatus: 'VERIFIED',
        authMethod: 'VOICE_ACCESSIBLE_FALLBACK',
      });
      expect(second.success).toBe(false);
      expect(second.duplicateBlocked).toBe(true);
      expect(loadBalance()).toBe(3400);
    });

    it('supports post-payment voice renaming and smart repeat recognition on next scan', () => {
      const now = 3_000_000;
      const qr1 = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now,
      });
      const amt = transitionWithIntent(qr1.next, 'Pay 120 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now,
      });
      const conf = transitionWithIntent(amt.next, 'Yes confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 1000,
      });
      const paid = finalizeSimulatedPayment(conf.next, 'VOICE_ACCESSIBLE_FALLBACK');
      expect(paid.next.phase).toBe('PAYMENT_SUCCEEDED_OFFER_RENAME');

      const renamed = transitionWithIntent(paid.next, 'Save this as Kirana store', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 2000,
      });
      expect(renamed.next.phase).toBe('IDLE');
      expect(getContactByUpiId('laxmikirana@okaxis')?.customNickname).toBe('Kirana store');

      // Next scan recognizes saved contact + last paid ₹120!
      const nextScan = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        now: now + 10_000,
      });
      expect(nextScan.effect.speak).toContain('Trusted saved contact: Kirana store');
      expect(nextScan.effect.speak).toContain('₹120');
    });
  });

  describe('Expense Analytics', () => {
    it('computes today, week, grocery, and highest expense summaries accurately', () => {
      const txs = loadTransactions();
      const today = analyzeExpenses(txs, 'TODAY');
      expect(today.todayTotal).toBe(60 + 245);

      const grocery = analyzeExpenses(txs, 'CATEGORY', 'Grocery');
      expect(grocery.spokenResponse).toContain('₹405');

      const highest = analyzeExpenses(txs, 'HIGHEST');
      expect(highest.highestTransaction?.amount).toBe(890);

      saveOrRenameContact({
        upiId: 'bescom@icici',
        customNickname: 'Bijli bill',
        legalName: 'BESCOM ELECTRICITY',
      });
    });
  });

  describe('Female Voice, Calm Speed, Cancel Echo Guard & Wispr Flow WAV', () => {
    it('prefers female Indian/English voices over male voices', () => {
      const mockVoices = [
        { name: 'Rishi', lang: 'en-IN', voiceURI: 'rishi', localService: true, default: true },
        { name: 'Daniel', lang: 'en-GB', voiceURI: 'daniel', localService: true, default: false },
        { name: 'Veena', lang: 'en-IN', voiceURI: 'veena', localService: true, default: false },
      ] as SpeechSynthesisVoice[];

      const chosen = selectPreferredFemaleVoice(mockVoices);
      expect(chosen?.name).toBe('Veena');
    });

    it('uses calm slower speech rates', () => {
      expect(speedToRate('slow')).toBe(0.65);
      expect(speedToRate('normal')).toBe(0.82);
      expect(speedToRate('fast')).toBe(0.98);
    });

    it('suppresses TTS speaker echo during speech while allowing urgent Cancel barge-in', () => {
      let sttCallbacks: {
        onResult: (transcript: string, isFinal: boolean) => void;
        onError: (msg: string) => void;
        onEnd: () => void;
      } | null = null;

      const mockStt: STTAdapter = {
        name: 'MockSTT',
        isSupported: () => true,
        start: (cb) => {
          sttCallbacks = cb;
        },
        stop: () => undefined,
      };

      const mockTts: TTSAdapter = {
        name: 'MockTTS',
        isSupported: () => true,
        getAvailableVoices: () => [],
        getSelectedVoiceName: () => null,
        setPreferredVoiceURI: () => undefined,
        speak: () => {
          // Do not call onEnd immediately -> simulates actively speaking
        },
        cancel: () => undefined,
      };

      const received: string[] = [];
      const engine = new VoiceEngine({ stt: mockStt, tts: mockTts });
      engine.startListening({
        onTranscript: (txt) => received.push(txt),
        onError: () => undefined,
      });

      engine.speak('Say Yes confirm within 30 seconds');
      // Self-heard speaker echo "Yes confirm" must be ignored!
      sttCallbacks!.onResult('Yes confirm', true);
      expect(received).toEqual([]);

      // Normal non-confirmation command and urgent "Cancel" barge-in must pass through!
      sttCallbacks!.onResult('Check balance', true);
      sttCallbacks!.onResult('Cancel', true);
      expect(received).toEqual(['Check balance', 'Cancel']);
    });

    it('encodes 16kHz RIFF WAVE Base64 payload for Wispr Flow API', () => {
      const samples = new Float32Array(1600);
      const b64 = encodeFloat32To16kWavBase64(samples, 16000);
      const decodedHeader = atob(b64).slice(0, 4);
      expect(decodedHeader).toBe('RIFF');
    });
  });

  describe('Hands-Free Alexa/Siri Mode: Suno Chai Wake-Word Gating', () => {
    it('blocks payment and balance commands when wake-word is missing under requireWakeWord', () => {
      const paymentNoWake = classifyIntent('pay ramesh 400 rs', 'IDLE', { requireWakeWord: true });
      expect(paymentNoWake.intent).toBe('UNKNOWN');
      expect(paymentNoWake.wakeWordMissing).toBe(true);
      expect(paymentNoWake.potentialIntent).toBe('INITIATE_PAYMENT');

      const balanceNoWake = classifyIntent('tell me the balance amount', 'IDLE', {
        requireWakeWord: true,
      });
      expect(balanceNoWake.intent).toBe('UNKNOWN');
      expect(balanceNoWake.wakeWordMissing).toBe(true);
      expect(balanceNoWake.potentialIntent).toBe('CHECK_BALANCE');

      const scanNoWake = classifyIntent('scan qr', 'IDLE', { requireWakeWord: true });
      expect(scanNoWake.intent).toBe('UNKNOWN');
      expect(scanNoWake.wakeWordMissing).toBe(true);
      expect(scanNoWake.potentialIntent).toBe('SCAN_QR');
    });

    it('triggers immediately when "Suno Chai" or "Chai" wake-words are used (like Alexa/Siri)', () => {
      const chaiPayment = classifyIntent('suno chai pay ramesh 400 rs', 'IDLE', {
        requireWakeWord: true,
      });
      expect(chaiPayment.intent).toBe('INITIATE_PAYMENT');
      expect(chaiPayment.amount).toBe(400);
      expect(chaiPayment.recipientQuery).toBe('ramesh');
      expect(chaiPayment.hadWakeWord).toBe(true);

      const shortChaiPayment = classifyIntent('chai pay ramesh 400 rs', 'IDLE', {
        requireWakeWord: true,
      });
      expect(shortChaiPayment.intent).toBe('INITIATE_PAYMENT');
      expect(shortChaiPayment.amount).toBe(400);
      expect(shortChaiPayment.recipientQuery).toBe('ramesh');
      expect(shortChaiPayment.hadWakeWord).toBe(true);

      const chaiBalance = classifyIntent('suno chai tell me the balance amount', 'IDLE', {
        requireWakeWord: true,
      });
      expect(chaiBalance.intent).toBe('CHECK_BALANCE');
      expect(chaiBalance.hadWakeWord).toBe(true);

      const chaiScan = classifyIntent('suno chai scan qr', 'IDLE', { requireWakeWord: true });
      expect(chaiScan.intent).toBe('SCAN_QR');
      expect(chaiScan.hadWakeWord).toBe(true);

      const hindiChai = classifyIntent('सुनो चाय बैलेंस बताओ', 'IDLE', { requireWakeWord: true });
      expect(hindiChai.intent).toBe('CHECK_BALANCE');
      expect(hindiChai.hadWakeWord).toBe(true);
    });

    it('silently ignores ambient talk in state machine while executing "suno chai pay ramesh 400 rs" seamlessly', () => {
      const init = createInitialSnapshot();

      // Ambient talk in the room without "Suno Chai" / "Chai" -> zero state change, silent speech!
      const ambientRes = transitionWithIntent(init, 'pay ramesh 400 rs', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(ambientRes.next.phase).toBe('IDLE');
      expect(ambientRes.effect.speak).toBe('');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Spoken with "Suno Chai" to unique contact -> enters AWAITING_CONFIRMATION!
      const chaiPayRes = transitionWithIntent(init, 'suno chai pay dudh wala bhaiya 400 rs', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(chaiPayRes.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(chaiPayRes.next.draft?.amount).toBe(400);
      expect(chaiPayRes.next.draft?.customNickname).toBe('Dudh wala bhaiya');
      expect(chaiPayRes.effect.speak).toContain('Dudh wala bhaiya');

      // Emergency cancel during active confirmation succeeds without wake-word
      const cancelRes = transitionWithIntent(chaiPayRes.next, 'Cancel', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(cancelRes.next.phase).toBe('IDLE');
      expect(cancelRes.effect.speak).toContain('cancelled');
    });
  });

  describe('Round 2 Upgrades: Speech Lock, Guardian Persistence, Apni Dukaan, QR Parsing & Analytics', () => {
    it('suppresses WebSpeech "aborted" errors and supports live language switching', () => {
      vi.useFakeTimers();
      const instances: Array<{
        lang: string;
        onerror: ((e: { error: string }) => void) | null;
        onend: (() => void) | null;
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        abort: ReturnType<typeof vi.fn>;
      }> = [];

      class FakeSpeechRecognition {
        continuous = false;
        interimResults = false;
        lang = 'en-IN';
        onresult = null;
        onerror: ((e: { error: string }) => void) | null = null;
        onend: (() => void) | null = null;
        start = vi.fn();
        stop = vi.fn();
        abort = vi.fn();
        constructor() {
          instances.push(this);
        }
      }

      (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSpeechRecognition;

      const errors: string[] = [];
      const adapter = new WebSpeechSTTAdapter();
      adapter.start({
        onResult: () => undefined,
        onError: (msg) => errors.push(msg),
        onEnd: () => undefined,
      });

      expect(instances).toHaveLength(1);
      // Browser emits "aborted" during TTS or focus transitions — must NEVER show error banner
      instances[0].onerror?.({ error: 'aborted' });
      expect(errors).toEqual([]);

      // Switching to Hindi while active restarts recognition with hi-IN
      adapter.setLanguage('hi-IN');
      vi.advanceTimersByTime(150);
      expect(instances).toHaveLength(2);
      expect(instances[1].lang).toBe('hi-IN');

      adapter.stop();
      delete (window as unknown as Record<string, unknown>).SpeechRecognition;
    });

    it('pauses STT on TTS speak, resumes 300ms after onend, and queues public receipt cleanly', () => {
      vi.useFakeTimers();
      let pauseCount = 0;
      let resumeCount = 0;
      const spokenQueue: Array<{ text: string; volume?: number; onEnd?: () => void }> = [];
      let cancelCount = 0;

      const mockStt: STTAdapter = {
        name: 'PauseAwareMockSTT',
        isSupported: () => true,
        start: () => undefined,
        pause: () => {
          pauseCount += 1;
        },
        resume: () => {
          resumeCount += 1;
        },
        stop: () => undefined,
      };

      const mockTts: TTSAdapter = {
        name: 'QueueMockTTS',
        isSupported: () => true,
        getAvailableVoices: () => [],
        getSelectedVoiceName: () => null,
        setPreferredVoiceURI: () => undefined,
        speak: (text, opts) => {
          spokenQueue.push({ text, volume: opts.volume, onEnd: opts.onEnd });
        },
        cancel: () => {
          cancelCount += 1;
        },
      };

      const engine = new VoiceEngine({ stt: mockStt, tts: mockTts });
      engine.startListening({
        onTranscript: () => undefined,
        onError: () => undefined,
      });

      const cancelsBeforeSpeak = cancelCount;
      engine.speak('Paid ₹120 to Kirana store. Your remaining demo wallet balance is ₹3380.', {
        privateSensitive: true,
      });
      engine.speakPublicReceiptIfEnabled(120);

      // STT is paused while speaking, and public receipt waits in queue without canceling main utterance
      expect(engine.isSpeakingLockActive()).toBe(true);
      expect(pauseCount).toBe(1);
      expect(cancelCount).toBe(cancelsBeforeSpeak + 1);
      expect(spokenQueue).toHaveLength(1);
      expect(spokenQueue[0].volume).toBe(0.8);

      // Finish first utterance -> triggers queued public receipt
      spokenQueue[0].onEnd?.();
      expect(spokenQueue).toHaveLength(2);
      expect(spokenQueue[1].text).toBe('Payment of ₹120 paid. Transaction completed.');
      expect(spokenQueue[1].text).not.toContain('3380');
      expect(resumeCount).toBe(0);

      // Finish second utterance -> 300ms cooldown before resuming mic
      spokenQueue[1].onEnd?.();
      expect(engine.isSpeakingLockActive()).toBe(false);
      vi.advanceTimersByTime(POST_TTS_RESUME_DELAY_MS - 1);
      expect(resumeCount).toBe(0);
      vi.advanceTimersByTime(1);
      expect(resumeCount).toBe(1);
    });

    it('redacts sensitive balances and UPI IDs in speaker mode when Private Earphone Mode is OFF', () => {
      const redactedBal = redactSensitiveDetailsForSpeaker(
        'Your ChaiPe demo wallet balance is ₹3500.'
      );
      expect(redactedBal).not.toContain('3500');
      expect(redactedBal).toContain('Private Earphone Mode');

      const redactedConfirm = redactSensitiveDetailsForSpeaker(
        'Verified merchant: M/S LAXMI KIRANA STORES, UPI ID laxmikirana@okaxis. Pay ₹120?'
      );
      expect(redactedConfirm).toContain('M/S LAXMI KIRANA STORES');
      expect(redactedConfirm).toContain('₹120');
      expect(redactedConfirm).not.toContain('laxmikirana@okaxis');
    });

    it('enforces exact Guardian Co-Sign threshold boundary and voice limit updates', () => {
      const setRes = transitionWithIntent(createInitialSnapshot(), 'Guardian limit 500', {
        guardianConfig: { ...DEFAULT_GUARDIAN_CONFIG, limit: 1000 },
        seniorGuidedMode: false,
      });
      expect(setRes.intent.intent).toBe('SET_GUARDIAN_LIMIT');
      expect(setRes.effect.onGuardianConfigChanged?.limit).toBe(500);

      const persisted = saveGuardianConfig(setRes.effect.onGuardianConfigChanged!);
      expect(loadGuardianConfig().limit).toBe(500);
      expect(requiresGuardianApproval(500, persisted)).toBe(false);
      expect(requiresGuardianApproval(501, persisted)).toBe(true);

      // Exactly ₹500 -> completes without Guardian pause
      const qr = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: persisted,
        seniorGuidedMode: false,
      });
      const amtEq = transitionWithIntent(qr.next, 'Pay 500 rupees', {
        guardianConfig: persisted,
        seniorGuidedMode: false,
      });
      const confEq = transitionWithIntent(amtEq.next, 'Confirm payment', {
        guardianConfig: persisted,
        seniorGuidedMode: false,
      });
      expect(confEq.next.phase).toBe('AUTHENTICATING_BIOMETRIC');
      expect(confEq.effect.openGuardianDrawer).toBeUndefined();
    });

    it('handles Apni Dukaan rename offer Yes/Skip, records paymentCount >= 1, and renames last contact', () => {
      const qr = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const amt = transitionWithIntent(qr.next, 'Pay 75 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const conf = transitionWithIntent(amt.next, 'Yes confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const paid = finalizeSimulatedPayment(conf.next, 'VOICE_ACCESSIBLE_FALLBACK');
      expect(paid.next.phase).toBe('PAYMENT_SUCCEEDED_OFFER_RENAME');

      // Answering "Yes" (even with requireWakeWord: true) enters AWAITING_RENAME_INPUT
      const yesRename = transitionWithIntent(paid.next, 'Yes', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(yesRename.next.phase).toBe('AWAITING_RENAME_INPUT');

      // Answering nickname saves contact with paymentCount >= 1
      const savedRes = transitionWithIntent(yesRename.next, 'Apna Kirana', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(savedRes.next.phase).toBe('IDLE');
      const contact = getContactByUpiId('laxmikirana@okaxis');
      expect(contact?.customNickname).toBe('Apna Kirana');
      expect(contact?.lastPaidAmount).toBe(75);
      expect(contact?.paymentCount).toBe(1);

      // Skipping rename offer does NOT say "Payment cancelled"
      const skipRes = transitionWithIntent(paid.next, 'Skip', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(skipRes.next.phase).toBe('IDLE');
      expect(skipRes.effect.speak).toContain('skipped saving');

      // "Rename last contact to Auto bhaiya" works cleanly
      const renameLast = transitionWithIntent(
        createInitialSnapshot(),
        'Rename last contact to Apna Auto',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(renameLast.intent.intent).toBe('RENAME_CONTACT');
      expect(getContactByUpiId('laxmikirana@okaxis')?.customNickname).toBe('Apna Auto');
    });

    it('validates UPI QR URI parsing edge cases and expense analytics calculations', () => {
      expect(parseUpiUri('').payload).toBeNull();
      expect(parseUpiUri('https://evil.test/pay').payload).toBeNull();
      expect(parseUpiUri('upi://pay?pa=badformat&pn=Test&cu=INR').payload).toBeNull();
      expect(parseUpiUri('upi://pay?pa=shop@okaxis&pn=Shop&cu=USD').payload).toBeNull();
      expect(parseUpiUri('upi://pay?pa=shop@okaxis&pn=Shop&am=-10&cu=INR').payload).toBeNull();

      const valid = parseUpiUri('upi://pay?pa=Shop@OKAXIS&pn=Test%20Shop&am=150.5&cu=INR');
      expect(valid.payload?.upiId).toBe('shop@okaxis');
      expect(valid.payload?.prefilledAmount).toBe(150.5);

      const txs = loadTransactions();
      const week = analyzeExpenses(txs, 'WEEK');
      expect(week.weekTotal).toBe(60 + 245 + 85 + 420 + 160 + 890);
      expect(week.weekCount).toBe(6);

      const summary = analyzeExpenses(txs, 'SUMMARY');
      expect(summary.spokenResponse).toContain('₹305');
      expect(summary.spokenResponse).toContain('₹1860');

      const empty = analyzeExpenses([], 'HIGHEST');
      expect(empty.highestTransaction).toBeNull();
      expect(empty.spokenResponse).toContain('no transactions');
    });
  });

  describe('Navigation, Passbook Reading & Contact Disambiguation', () => {
    it('prioritizes READ_TRANSACTIONS over OPEN_PASSBOOK and works while Passbook is already open', () => {
      const openOnly = classifyIntent('Passbook kholo');
      expect(openOnly.intent).toBe('OPEN_PASSBOOK');
      expect(openOnly.transactionCount).toBeUndefined();

      const compound = classifyIntent('Open passbook and read the last 5 transactions to me');
      expect(compound.intent).toBe('READ_TRANSACTIONS');
      expect(compound.transactionCount).toBe(5);

      const read3 = classifyIntent('Read last 3 transactions');
      expect(read3.intent).toBe('READ_TRANSACTIONS');
      expect(read3.transactionCount).toBe(3);

      const hinglishRead = classifyIntent('pichle 5 transaction padho');
      expect(hinglishRead.intent).toBe('READ_TRANSACTIONS');
      expect(hinglishRead.transactionCount).toBe(5);

      const recentPayments = classifyIntent('read recent payments');
      expect(recentPayments.intent).toBe('READ_TRANSACTIONS');
      expect(recentPayments.transactionCount).toBe(5);

      // Works seamlessly while Passbook is already open even under requireWakeWord: true
      const whileOpen = transitionWithIntent(createInitialSnapshot(), 'Read last 5 transactions', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
        isSubViewOpen: true,
      });
      expect(whileOpen.intent.intent).toBe('READ_TRANSACTIONS');
      expect(whileOpen.effect.readTransactionsCount).toBe(5);

      const stopReading = classifyIntent('Stop reading', 'IDLE', {
        requireWakeWord: true,
        isReadingTransactions: true,
      });
      expect(stopReading.intent).toBe('STOP_READING');

      const rukoReading = classifyIntent('Ruko', 'IDLE', {
        requireWakeWord: true,
        isReadingTransactions: true,
      });
      expect(rukoReading.intent).toBe('STOP_READING');

      const txs = loadTransactions();
      const speech = formatTransactionsForSpeech(txs, 5);
      expect(speech.items).toHaveLength(5);
      expect(speech.items[0]).toContain('Transaction 1: Paid ₹60 to Dudh wala bhaiya, today.');
      expect(speech.items[2]).toContain('yesterday');
    });

    it('handles universal Close / Back intents across sub-views without breaking active payment cancel', () => {
      for (const phrase of ['Close', 'Band karo', 'Go back', 'Main screen pe jao', 'Close passbook']) {
        const res = transitionWithIntent(createInitialSnapshot(), phrase, {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
          requireWakeWord: true,
          isSubViewOpen: true,
        });
        expect(res.intent.intent).toBe('CLOSE_VIEW');
        expect(res.effect.closeView).toBe(true);
      }

      // On Home (no sub-view open) during AWAITING_CONFIRMATION, "Band karo" still cancels payment safely
      const qr = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const amt = transitionWithIntent(qr.next, 'Pay 50 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const cancelRes = transitionWithIntent(amt.next, 'Band karo', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        isSubViewOpen: false,
      });
      expect(cancelRes.intent.intent).toBe('CANCEL_PAYMENT');
      expect(cancelRes.next.phase).toBe('IDLE');
    });

    it('supports single-match targeted rename and multi-match DISAMBIGUATE_CONTACT flow', () => {
      // Single match updates immediately across contacts and transactions
      const single = transitionWithIntent(
        createInitialSnapshot(),
        'Update Dudh wala to Milkman',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(single.next.phase).toBe('IDLE');
      expect(single.effect.speak).toContain('Updated M/S SRI BALAJI DAIRY to Milkman');
      expect(getContactByUpiId('balajidairy@okaxis')?.customNickname).toBe('Milkman');
      expect(loadTransactions().find((t) => t.upiId === 'balajidairy@okaxis')?.customNickname).toBe(
        'Milkman'
      );

      // Multi-match ("Change Ramesh to Priya") pauses in DISAMBIGUATE_CONTACT instead of guessing
      const multi = transitionWithIntent(createInitialSnapshot(), 'Change Ramesh to Priya', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(multi.next.phase).toBe('DISAMBIGUATE_CONTACT');
      expect(multi.next.pendingDisambiguation?.candidates).toHaveLength(2);
      expect(multi.effect.speak).toContain('found 2 contacts named Ramesh');
      expect(multi.effect.speak).toContain('4210');
      expect(multi.effect.speak).toContain('8891');

      // Ambiguous reply re-prompts without overwriting
      const ambiguousReply = transitionWithIntent(multi.next, 'Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(ambiguousReply.next.phase).toBe('DISAMBIGUATE_CONTACT');
      expect(getContactByUpiId('ramesh@okaxis')?.customNickname).toBe('Ramesh');
      expect(getContactByUpiId('rameshkumar8891@okicici')?.customNickname).toBe('Ramesh Kumar');

      // Specifying last 4 digits ("4210") resolves cleanly and updates only Ramesh Venkat
      const resolved = transitionWithIntent(multi.next, '4210', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(resolved.next.phase).toBe('IDLE');
      expect(resolved.effect.speak).toBe('Updated Ramesh Venkat to Priya.');
      expect(getContactByUpiId('ramesh@okaxis')?.customNickname).toBe('Priya');
      expect(getContactByUpiId('rameshkumar8891@okicici')?.customNickname).toBe('Ramesh Kumar');
    });

    it('handles QUERY_PERSON_EXPENSES for 0 matches, 1 match, and 2 Ramesh matches with disambiguation', () => {
      // 0 matches
      const zero = transitionWithIntent(createInitialSnapshot(), 'How much did I pay Amitabh?', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(zero.intent.intent).toBe('QUERY_PERSON_EXPENSES');
      expect(zero.next.phase).toBe('IDLE');
      expect(zero.effect.speak).toBe("You haven't made any payments to Amitabh yet.");

      // 1 unique match
      const one = transitionWithIntent(
        createInitialSnapshot(),
        'How much did I pay Dudh wala bhaiya?',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
        }
      );
      expect(one.intent.intent).toBe('QUERY_PERSON_EXPENSES');
      expect(one.next.phase).toBe('IDLE');
      expect(one.effect.speak).toBe(
        'You have paid Dudh wala bhaiya (M/S SRI BALAJI DAIRY) a total of ₹60 across 1 transaction.'
      );

      // Hinglish person query also routes to QUERY_PERSON_EXPENSES
      const hinglishQuery = classifyIntent('Ramesh ko kitne paise diye');
      expect(hinglishQuery.intent).toBe('QUERY_PERSON_EXPENSES');
      expect(hinglishQuery.personQuery).toBe('Ramesh');

      // 2 "Ramesh" matches -> DISAMBIGUATE_QUERY_CONTACT instead of dumping full ledger
      const multi = transitionWithIntent(createInitialSnapshot(), 'How much did I pay Ramesh?', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(multi.intent.intent).toBe('QUERY_PERSON_EXPENSES');
      expect(multi.next.phase).toBe('DISAMBIGUATE_QUERY_CONTACT');
      expect(multi.next.pendingQueryDisambiguation?.candidates).toHaveLength(2);
      expect(multi.effect.speak).toContain('I found 2 people named Ramesh');
      expect(multi.effect.speak).toContain('4210');
      expect(multi.effect.speak).toContain('8891');
      expect(multi.effect.speak).not.toContain('₹1860');

      // Clarifying with "4210" returns ONLY Ramesh Venkat's total
      const clarified = transitionWithIntent(multi.next, '4210', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(clarified.next.phase).toBe('IDLE');
      expect(clarified.effect.speak).toBe(
        'You have paid Ramesh Venkat a total of ₹400 across 1 transaction.'
      );
    });
  });

  describe('Utterance Silence Buffer, Compound Wake-Word Normalization & QR Scanner Stability', () => {
    it('UtteranceBuffer accumulates paused speech chunks and resets 3.5s silence timer mid-sentence', () => {
      vi.useFakeTimers();
      try {
        const flushed: string[] = [];
        const states: boolean[] = [];
        const buffer = new UtteranceBuffer({
          silenceMs: UTTERANCE_SILENCE_BUFFER_MS,
          onFlush: (combined) => flushed.push(combined),
          onStateChange: (s) => states.push(s.active),
        });

        expect(UTTERANCE_SILENCE_BUFFER_MS).toBe(3500);

        buffer.pushChunk('Suno Chai', true);
        expect(buffer.isBuffering()).toBe(true);

        // User pauses 2s mid-sentence -> must NOT flush yet
        vi.advanceTimersByTime(2000);
        expect(flushed).toHaveLength(0);

        // User resumes speaking -> resets 3.5s silence timer
        buffer.pushChunk('pay 500 rupees', false);
        vi.advanceTimersByTime(2500);
        expect(flushed).toHaveLength(0);

        buffer.pushChunk('pay 500 rupees to Ramesh', true);
        vi.advanceTimersByTime(3400);
        expect(flushed).toHaveLength(0);

        // Full 3.5s silence after final chunk -> flushes complete combined utterance
        vi.advanceTimersByTime(150);
        expect(flushed).toEqual(['Suno Chai pay 500 rupees to Ramesh']);
        expect(buffer.isBuffering()).toBe(false);
        expect(states[states.length - 1]).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    });

    it('strips "Ki Suno Chai, can you..." polite wrappers cleanly before intent parsing', () => {
      expect(stripWakeWordsAndPoliteFillers('Ki Suno Chai, can you pay ₹500 to Ramesh?')).toBe(
        'pay ₹500 to Ramesh'
      );

      const res = classifyIntent('Ki Suno Chai, can you pay ₹500 to Ramesh?', 'SCANNING_QR', {
        requireWakeWord: true,
        isSubViewOpen: true,
      });
      expect(res.intent).toBe('INITIATE_PAYMENT');
      expect(res.hadWakeWord).toBe(true);
      expect(res.amount).toBe(500);
      expect(res.recipientQuery).toBe('Ramesh');
    });

    it('ignores ambient noise in SCANNING_QR (no false cancel) and transitions cleanly from QR Scanner to payment disambiguation', () => {
      const qrSnapshot = {
        ...createInitialSnapshot(),
        phase: 'SCANNING_QR' as const,
      };

      // Ambient/empty noise must NOT trigger CANCEL_PAYMENT
      for (const noise of ['', ' ', 'um', 'hmm', 'a']) {
        const res = classifyIntent(noise, 'SCANNING_QR', {
          requireWakeWord: true,
          isSubViewOpen: true,
        });
        expect(res.intent).not.toBe('CANCEL_PAYMENT');
        expect(isExplicitCancelBargeIn(noise)).toBe(false);
      }
      expect(isExplicitCancelBargeIn('cancel')).toBe(true);
      expect(isExplicitCancelBargeIn('band karo')).toBe(true);

      // Compound payment command spoken while QR Scanner is open -> closes QR drawer, triggers Ramesh disambiguation
      const payFromQr = transitionWithIntent(
        qrSnapshot,
        'Ki Suno Chai, can you pay ₹500 to Ramesh?',
        {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
          requireWakeWord: true,
          isSubViewOpen: true,
        }
      );
      expect(payFromQr.effect.closeQrDrawer).toBe(true);
      expect(payFromQr.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(payFromQr.next.pendingPaymentDisambiguation?.amount).toBe(500);
      expect(payFromQr.next.pendingPaymentDisambiguation?.candidates).toHaveLength(2);

      // Disambiguating with "4210" moves to AWAITING_CONFIRMATION for Ramesh (4210) ₹500
      const confirmedCandidate = transitionWithIntent(payFromQr.next, '4210', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(confirmedCandidate.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(confirmedCandidate.next.draft?.amount).toBe(500);
      expect(confirmedCandidate.next.draft?.upiId).toBe('ramesh@okaxis');
    });
  });

  describe('AI Conversational NLU Router, Multi-Turn Disambiguation & Guardrails', () => {
    it('routes structured requests to gemini-3.5-flash-lite with JSON responseSchema when API key is provided', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: 'INITIATE_PAYMENT',
                      resolvedContactId: 'balajidairy@okaxis',
                      disambiguationCandidates: [],
                      amount: 150,
                      newNickname: null,
                      newLimit: null,
                      transactionCount: null,
                      spokenResponse: 'Preparing ₹150 payment to Dudh wala bhaiya.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      try {
        const ctx = buildAiNluRequestContext(
          createInitialSnapshot(),
          'Can you transfer 150 bucks to Dudh wala?',
          { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
        );
        const routing = await routeWithAiNlu(ctx, { apiKey: 'test-gemini-key' });

        expect(routing.source).toBe('gemini');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        const [url, init] = fetchMock.mock.calls[0];
        expect(String(url)).toContain(
          'gemini-3.5-flash-lite:generateContent?key=test-gemini-key'
        );
        const body = JSON.parse(String(init.body));
        expect(body.generationConfig.responseMimeType).toBe('application/json');
        expect(body.generationConfig.responseSchema).toEqual(GEMINI_NLU_RESPONSE_SCHEMA);

        expect(routing.result.intent).toBe('INITIATE_PAYMENT');
        expect(routing.result.resolvedContactId).toBe('balajidairy@okaxis');
        expect(routing.result.amount).toBe(150);
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    });

    it('resolves multi-turn payment disambiguation ("Pay 400 to Ramesh" -> "Ramesh Kumar" / "second one" -> debit ₹400) retaining pendingAmount', async () => {
      // Turn 1: "Pay 400 to Ramesh"
      const ctx1 = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const nlu1 = await routeWithAiNlu(ctx1, { apiKey: '' });
      expect(nlu1.source).toBe('local_fallback');
      expect(nlu1.result.intent).toBe('INITIATE_PAYMENT');
      expect(nlu1.result.amount).toBe(400);
      expect(nlu1.result.disambiguationCandidates).toHaveLength(2);

      const step1 = transitionWithAiNlu(createInitialSnapshot(), 'Pay 400 to Ramesh', nlu1.result, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(step1.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(step1.next.pendingPaymentDisambiguation?.amount).toBe(400);

      // Verify serialized context passed to AI on Turn 2
      const ctx2 = buildAiNluRequestContext(step1.next, 'Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      expect(ctx2.currentConversationState).toBe('AWAITING_CONTACT_DISAMBIGUATION');
      expect(ctx2.pendingContext.pendingAmount).toBe(400);
      expect(ctx2.pendingContext.candidateContacts).toHaveLength(2);

      // Ordinal "second one" also resolves cleanly via local fallback
      const ordinalCtx = buildAiNluRequestContext(step1.next, 'second one', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const ordinalRes = routeWithLocalFuzzyFallback(ordinalCtx);
      expect(ordinalRes.intent).toBe('RESOLVE_DISAMBIGUATION');
      expect(ordinalRes.resolvedContactId).toBe('rameshkumar8891@okicici');
      expect(ordinalRes.amount).toBe(400);

      // Turn 2: Reply "Ramesh Kumar" -> locks onto Ramesh Kumar for ₹400 in AWAITING_CONFIRMATION
      const nlu2 = await routeWithAiNlu(ctx2, { apiKey: '' });
      expect(nlu2.result.intent).toBe('RESOLVE_DISAMBIGUATION');
      expect(nlu2.result.resolvedContactId).toBe('rameshkumar8891@okicici');

      const step2 = transitionWithAiNlu(step1.next, 'Ramesh Kumar', nlu2.result, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(step2.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(step2.next.draft?.upiId).toBe('rameshkumar8891@okicici');
      expect(step2.next.draft?.amount).toBe(400);

      // Turn 3: Reply "Yes, confirm" -> transitions to biometric & completes ₹400 debit
      const ctx3 = buildAiNluRequestContext(step2.next, 'Yes, confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      expect(ctx3.currentConversationState).toBe('AWAITING_PAYMENT_CONFIRMATION');
      const nlu3 = await routeWithAiNlu(ctx3, { apiKey: '' });
      expect(nlu3.result.intent).toBe('CONFIRM_PAYMENT');

      const step3 = transitionWithAiNlu(step2.next, 'Yes, confirm', nlu3.result, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(step3.next.phase).toBe('AUTHENTICATING_BIOMETRIC');

      const finalized = finalizeSimulatedPayment(step3.next, 'WEBAUTHN_SIMULATED');
      expect(finalized.next.lastCompletedTx?.amount).toBe(400);
      expect(finalized.next.lastCompletedTx?.upiId).toBe('rameshkumar8891@okicici');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE - 400);
    });

    it('handles varied Hinglish/English phrasings and enforces deterministic code guardrails', async () => {
      // Natural Hinglish transfer
      const transferCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Can you transfer 150 bucks to Dudh wala?',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const transferNlu = routeWithLocalFuzzyFallback(transferCtx);
      expect(transferNlu.intent).toBe('INITIATE_PAYMENT');
      expect(transferNlu.resolvedContactId).toBe('balajidairy@okaxis');
      expect(transferNlu.amount).toBe(150);

      // Natural Hinglish balance check
      const balCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Kitne paise bache hain mere paas?',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const balNlu = routeWithLocalFuzzyFallback(balCtx);
      expect(balNlu.intent).toBe('CHECK_BALANCE');
      const balState = transitionWithAiNlu(
        createInitialSnapshot(),
        'Kitne paise bache hain mere paas?',
        balNlu,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(balState.effect.speak).toContain(`₹${INITIAL_DEMO_BALANCE}`);

      // Future-tense casual statement -> CASUAL_CHATTER & zero balance deduction
      const casualCtx = buildAiNluRequestContext(createInitialSnapshot(), 'Kal 500 dunga', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const casualNlu = routeWithLocalFuzzyFallback(casualCtx);
      expect(casualNlu.intent).toBe('CASUAL_CHATTER');

      // Deterministic guardrail: even if AI erroneously emitted CONFIRM_PAYMENT in IDLE, code rejects it!
      const badAiConfirm = transitionWithAiNlu(
        createInitialSnapshot(),
        'Yes',
        {
          intent: 'CONFIRM_PAYMENT',
          resolvedContactId: null,
          disambiguationCandidates: [],
          amount: 500,
          newNickname: null,
          newLimit: null,
          transactionCount: null,
          spokenResponse: 'Done',
        },
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(badAiConfirm.next.phase).toBe('IDLE');
      expect(badAiConfirm.effect.requireBiometricAuth).toBeUndefined();
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);
    });
  });

  describe('Phonetic Contact Resolver, Compound Wake-Words, Blocking & Gemini Error Surfacing', () => {
    it('resolves phonetic, partial, and typo contact queries ("Doodh wala", "Sharma", "Rames") accurately', () => {
      const contacts = loadContacts();

      // Phonetic Hinglish ("Doodh wala" -> "Dudh wala bhaiya")
      const dudhMatch = resolveContactMatches('Can you pay 120 to Doodh wala?', contacts);
      expect(dudhMatch.matches).toHaveLength(1);
      expect(dudhMatch.matches[0].upiId).toBe('balajidairy@okaxis');

      // Legal name token match ("Sharma" -> "M/S SHARMA PROVISION STORES")
      const sharmaMatch = resolveContactMatches('Sharma', contacts);
      expect(sharmaMatch.matches).toHaveLength(1);
      expect(sharmaMatch.matches[0].legalName).toBe('M/S SHARMA PROVISION STORES');

      // Typo ASR query ("Rames") -> Levenshtein >= 0.72 matches both Ramesh Venkat & Ramesh Kumar
      const typoRames = resolveContactMatches('Rames', contacts);
      expect(typoRames.matchType).toBe('ambiguous');
      expect(typoRames.matches).toHaveLength(2);

      // Phonetic v/w and Levenshtein similarity >= 0.72 checks
      expect(phoneticNormalize('Vikas')).toBe(phoneticNormalize('Wikas'));
      expect(levenshteinSimilarity('Priyaa', 'Priya')).toBeGreaterThanOrEqual(0.72);
    });

    it('routes compound wake-word ("Suno Chai, can you block Ramesh Kumar?") straight to BLOCK_CONTACT without stopping at ACTIVATE_WAKE_WORD', async () => {
      // Must NOT misclassify as standalone ACTIVATE_WAKE_WORD ("Yes, Chai is listening")
      const pre = classifyIntent('Suno Chai, can you block Ramesh Kumar?', 'IDLE', {
        requireWakeWord: true,
      });
      expect(pre.intent).not.toBe('ACTIVATE_WAKE_WORD');
      expect(pre.hadWakeWord).toBe(true);
      expect(pre.wakeWordMissing).toBe(false);

      const ctx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Suno Chai, can you block Ramesh Kumar?',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const routing = await routeWithAiNlu(ctx, { apiKey: '' });
      expect(routing.result.intent).toBe('BLOCK_CONTACT');
      expect(routing.result.resolvedContactId).toBe('rameshkumar8891@okicici');

      const blockRes = transitionWithAiNlu(
        createInitialSnapshot(),
        'Suno Chai, can you block Ramesh Kumar?',
        routing.result,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(blockRes.effect.speak).toContain('blocked');
      expect(blockRes.effect.onContactsChanged).toBe(true);
      expect(getContactByUpiId('rameshkumar8891@okicici')?.blocked).toBe(true);

      // Payment attempt to blocked contact must be rejected deterministically with security alert
      const payBlockedCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Pay 100 to Ramesh Kumar',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const payBlockedNlu = routeWithLocalFuzzyFallback(payBlockedCtx);
      const payBlockedState = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 100 to Ramesh Kumar',
        payBlockedNlu,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(payBlockedState.next.phase).toBe('IDLE');
      expect(payBlockedState.effect.speak).toContain('Security alert');
      expect(payBlockedState.effect.speak).toContain('blocked');

      // Unblock restores payment capability cleanly
      const unblockCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Unblock Ramesh Kumar',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const unblockNlu = routeWithLocalFuzzyFallback(unblockCtx);
      expect(unblockNlu.intent).toBe('UNBLOCK_CONTACT');
      const unblockState = transitionWithAiNlu(
        createInitialSnapshot(),
        'Unblock Ramesh Kumar',
        unblockNlu,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(unblockState.effect.speak).toContain('unblocked');
      expect(getContactByUpiId('rameshkumar8891@okicici')?.blocked).toBe(false);
    });

    it('surfaces exact HTTP status and API error message on gemini-3.5-flash-lite failures and supports GENERAL_HELP', async () => {
      const errorFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        statusText: 'Forbidden',
        json: async () => ({
          error: {
            message: 'API key not valid. Please pass a valid API key.',
          },
        }),
      });
      vi.stubGlobal('fetch', errorFetch);

      try {
        vi.stubEnv('VITE_GEMINI_API_KEY', '');
        const emptyRes = await testGeminiConnection('');
        expect(emptyRes.ok).toBe(false);
        expect(emptyRes.message).toBe(NO_GEMINI_KEY_MESSAGE);

        const testRes = await testGeminiConnection('bad-key');
        expect(testRes.ok).toBe(false);
        expect(testRes.status).toBe(403);
        expect(testRes.message).toContain('AI Error: 403 API key not valid.');

        const helpCtx = buildAiNluRequestContext(createInitialSnapshot(), 'What can you do?', {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        });
        const routing = await routeWithAiNlu(helpCtx, { apiKey: 'bad-key' });
        expect(routing.source).toBe('local_fallback');
        expect(routing.httpStatus).toBe(403);
        expect(routing.error).toContain('AI Error: 403');
        expect(routing.result.intent).toBe('GENERAL_HELP');
        expect(routing.result.spokenResponse.length).toBeGreaterThan(20);
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }
    });

    it('trusts Gemini resolvedContactId & DISAMBIGUATE_CONTACT directly with full savedContacts in systemPrompt (Dudhwala Bhaiya / Dudhwala / Pay 400 to Ramesh)', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: 'RENAME_CONTACT',
                      resolvedContactId: 'balajidairy@okaxis',
                      disambiguationCandidates: [],
                      pendingAction: null,
                      amount: null,
                      newNickname: 'Nandini',
                      newLimit: null,
                      transactionCount: null,
                      spokenResponse: 'Renamed Dudh wala bhaiya to Nandini.',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      try {
        const ctx = buildAiNluRequestContext(
          createInitialSnapshot(),
          'Can you rename Dudhwala Bhaiya to Nandini?',
          { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
        );
        const routing = await routeWithAiNlu(ctx, { apiKey: 'live-key' });
        expect(routing.source).toBe('gemini');

        // Verify systemInstruction contains full savedContacts array directly
        const reqBody = JSON.parse(String(fetchMock.mock.calls[0][1].body));
        const sysPrompt = String(reqBody.systemInstruction.parts[0].text);
        expect(sysPrompt).toContain('balajidairy@okaxis');
        expect(sysPrompt).toContain('Dudh wala bhaiya');

        // Apply directly trusting resolvedContactId === contact.upiId (no secondary regex!)
        const renameState = transitionWithAiNlu(
          createInitialSnapshot(),
          'Can you rename Dudhwala Bhaiya to Nandini?',
          routing.result,
          { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
        );
        expect(renameState.effect.speak).toContain('Nandini');
        expect(getContactByUpiId('balajidairy@okaxis')?.customNickname).toBe('Nandini');
      } finally {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
      }

      // Restore demo contact and verify offline space-folded fallback for "Rename Dudhwala to Nandini"
      resetContactsToDemo();
      const offlineRenameCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Rename Dudhwala to Nandini',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const offlineNlu = routeWithLocalFuzzyFallback(offlineRenameCtx);
      expect(offlineNlu.intent).toBe('RENAME_CONTACT');
      expect(offlineNlu.resolvedContactId).toBe('balajidairy@okaxis');
      expect(offlineNlu.newNickname).toBe('Nandini');

      const offlineState = transitionWithAiNlu(
        createInitialSnapshot(),
        'Rename Dudhwala to Nandini',
        offlineNlu,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(offlineState.effect.speak).toContain('Nandini');
      expect(getContactByUpiId('balajidairy@okaxis')?.customNickname).toBe('Nandini');

      // Verify DISAMBIGUATE_CONTACT direct AI schema path for "Pay 400 to Ramesh"
      const aiDisambiguate = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 400 to Ramesh',
        {
          intent: 'DISAMBIGUATE_CONTACT',
          resolvedContactId: null,
          disambiguationCandidates: ['ramesh@okaxis', 'rameshkumar8891@okicici'],
          pendingAction: 'PAYMENT',
          amount: 400,
          newNickname: null,
          newLimit: null,
          transactionCount: null,
          spokenResponse: 'Which Ramesh would you like to pay ₹400 to?',
        },
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(aiDisambiguate.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(aiDisambiguate.next.pendingPaymentDisambiguation?.amount).toBe(400);
      expect(aiDisambiguate.next.pendingPaymentDisambiguation?.candidates).toHaveLength(2);
    });

    it('pauses STT before TTS speak, suppresses lastSpokenText self-echoes, and resumes 300ms after onend/onerror', () => {
      vi.useFakeTimers();
      try {
        const order: string[] = [];
        let sttOnResult: ((transcript: string, isFinal: boolean) => void) | null = null;
        let ttsOnEnd: (() => void) | undefined;

        const mockStt: STTAdapter = {
          name: 'OrderedMockSTT',
          isSupported: () => true,
          start: ({ onResult }) => {
            sttOnResult = onResult;
          },
          stop: () => undefined,
          pause: () => order.push('stt.pause'),
          resume: () => order.push('stt.resume'),
        };

        const mockTts: TTSAdapter = {
          name: 'OrderedMockTTS',
          isSupported: () => true,
          getAvailableVoices: () => [],
          getSelectedVoiceName: () => null,
          setPreferredVoiceURI: () => undefined,
          speak: (_text, opts) => {
            order.push('tts.speak');
            ttsOnEnd = opts.onEnd;
          },
          cancel: () => order.push('tts.cancel'),
        };

        const heard: string[] = [];
        const engine = new VoiceEngine({ stt: mockStt, tts: mockTts });
        engine.startListening({
          onTranscript: (txt) => heard.push(txt),
          onError: () => undefined,
        });

        engine.speak('Your ChaiPe demo wallet balance is ₹3500.');
        expect(order.indexOf('stt.pause')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('stt.pause')).toBeLessThan(order.indexOf('tts.speak'));

        // Fragments of lastSpokenText arriving during playback must be suppressed
        (sttOnResult as ((transcript: string, isFinal: boolean) => void) | null)?.(
          'demo wallet balance',
          true
        );
        expect(heard).toEqual([]);

        // Complete utterance (e.g. via onerror/onend) -> must NOT resume before 300ms
        ttsOnEnd?.();
        vi.advanceTimersByTime(250);
        expect(order).not.toContain('stt.resume');

        vi.advanceTimersByTime(60);
        expect(order).toContain('stt.resume');
      } finally {
        vi.useRealTimers();
      }
    });
  });

  describe('Financial, Conversational & Privacy Edge-Case Guardrails', () => {
    it('blocks zero, negative, and insufficient comma-formatted amounts and asks amount for bare "Pay Priya"', () => {
      const zeroCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Pay 0 rupees to Ramesh Kumar',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const zeroRes = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 0 rupees to Ramesh Kumar',
        routeWithLocalFuzzyFallback(zeroCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(zeroRes.next.phase).toBe('IDLE');
      expect(zeroRes.next.draft).toBeNull();
      expect(zeroRes.effect.openQrDrawer).toBeUndefined();
      expect(zeroRes.effect.speak).toContain('greater than ₹0');

      const negCtx = buildAiNluRequestContext(createInitialSnapshot(), 'Pay minus 500 to Priya', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const negRes = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay minus 500 to Priya',
        routeWithLocalFuzzyFallback(negCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(negRes.next.phase).toBe('IDLE');
      expect(negRes.next.draft).toBeNull();
      expect(negRes.effect.openQrDrawer).toBeUndefined();
      expect(negRes.effect.speak).toContain('cannot be negative');

      const missingCtx = buildAiNluRequestContext(createInitialSnapshot(), 'Pay Priya', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const missingRes = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay Priya',
        routeWithLocalFuzzyFallback(missingCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(missingRes.next.phase).toBe('IDLE');
      expect(missingRes.effect.openQrDrawer).toBeUndefined();
      expect(missingRes.effect.speak).toBe('How much would you like to pay Priya?');

      const overBalCtx = buildAiNluRequestContext(
        createInitialSnapshot(),
        'Pay 50,000 to Priya',
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG }
      );
      const overBalNlu = routeWithLocalFuzzyFallback(overBalCtx);
      expect(overBalNlu.amount).toBe(50000);
      const overBalRes = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 50,000 to Priya',
        overBalNlu,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(overBalRes.next.phase).toBe('IDLE');
      expect(overBalRes.effect.openQrDrawer).toBeUndefined();
      expect(overBalRes.effect.speak).toContain('Insufficient demo balance');
      expect(overBalRes.effect.speak).toContain('₹50000');
    });

    it('prevents trailing "Yes, confirm" in PAYMENT_SUCCEEDED_OFFER_RENAME from renaming contact and aborts draft on mid-flow balance escape', () => {
      const qr = handleQrScanned(createInitialSnapshot(), DEMO_QR_PRESETS[0].payload, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const amt = transitionWithIntent(qr.next, 'Pay 100 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const conf = transitionWithIntent(amt.next, 'Yes confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      const paid = finalizeSimulatedPayment(conf.next, 'VOICE_ACCESSIBLE_FALLBACK');
      expect(paid.next.phase).toBe('PAYMENT_SUCCEEDED_OFFER_RENAME');

      const secondConfirmCtx = buildAiNluRequestContext(paid.next, 'Yes, confirm', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const secondConfirmRes = transitionWithAiNlu(
        paid.next,
        'Yes, confirm',
        routeWithLocalFuzzyFallback(secondConfirmCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(secondConfirmRes.intent.intent).toBe('CONFIRM_PAYMENT');
      expect(getContactByUpiId('laxmikirana@okaxis')).toBeUndefined();
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE - 100);

      // Mid-flow context switch from AWAITING_CONFIRMATION cleanly aborts pending draft
      const payDraft = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 100 to Ramesh Kumar',
        routeWithLocalFuzzyFallback(
          buildAiNluRequestContext(createInitialSnapshot(), 'Pay 100 to Ramesh Kumar', {
            guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          })
        ),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(payDraft.next.phase).toBe('AWAITING_CONFIRMATION');

      const balEscape = transitionWithAiNlu(
        payDraft.next,
        'Actually, what is my balance?',
        routeWithLocalFuzzyFallback(
          buildAiNluRequestContext(payDraft.next, 'Actually, what is my balance?', {
            guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          })
        ),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(balEscape.next.phase).toBe('IDLE');
      expect(balEscape.next.draft).toBeNull();
      expect(balEscape.effect.speak).toContain(`₹${INITIAL_DEMO_BALANCE - 100}`);
    });

    it('handles "Close the scanner" via NLU, redacts prefixed balances on speaker, and keeps mic open for Stop reading barge-in', () => {
      const qrOpen = { ...createInitialSnapshot(), phase: 'SCANNING_QR' as const };
      const closeScannerCtx = buildAiNluRequestContext(qrOpen, 'Close the scanner', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const closeScannerRes = transitionWithAiNlu(
        qrOpen,
        'Close the scanner',
        routeWithLocalFuzzyFallback(closeScannerCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false, isSubViewOpen: true }
      );
      expect(closeScannerRes.intent.intent).toBe('CLOSE_VIEW');
      expect(closeScannerRes.effect.closeView).toBe(true);
      expect(closeScannerRes.effect.closeTarget).toBe('qr');

      const prefixedRedacted = redactSensitiveDetailsForSpeaker(
        'Cancelled pending payment. Your ChaiPe demo wallet balance is ₹3500.'
      );
      expect(prefixedRedacted).not.toContain('3500');
      expect(prefixedRedacted).toContain('Private Earphone Mode');

      let pauseCount = 0;
      let cancelCount = 0;
      let sttOnResult: ((transcript: string, isFinal: boolean) => void) | null = null;
      const heard: string[] = [];

      const mockStt: STTAdapter = {
        name: 'BargeInMockSTT',
        isSupported: () => true,
        start: ({ onResult }) => {
          sttOnResult = onResult;
        },
        pause: () => {
          pauseCount += 1;
        },
        stop: () => undefined,
      };
      const mockTts: TTSAdapter = {
        name: 'BargeInMockTTS',
        isSupported: () => true,
        getAvailableVoices: () => [],
        getSelectedVoiceName: () => null,
        setPreferredVoiceURI: () => undefined,
        speak: () => undefined,
        cancel: () => {
          cancelCount += 1;
        },
      };

      const engine = new VoiceEngine({ stt: mockStt, tts: mockTts });
      engine.startListening({
        onTranscript: (txt) => heard.push(txt),
        onError: () => undefined,
      });
      engine.speakSequence(
        [{ text: 'Transaction 1: Paid ₹60' }, { text: 'Transaction 2: Paid ₹245' }],
        { allowVoiceBargeIn: true }
      );
      expect(pauseCount).toBe(0);
      expect(isStopReadingBargeIn('Stop reading')).toBe(true);
      (sttOnResult as ((transcript: string, isFinal: boolean) => void) | null)?.(
        'Stop reading',
        true
      );
      expect(heard).toEqual(['Stop reading']);
      engine.stopSpeech();
      expect(cancelCount).toBeGreaterThanOrEqual(2);
    });
  });

  describe('Demo Polish: TTS Deduplication, Amountless Payment Flow, No Passkey Popup, Voice Camera & STT Config', () => {
    it('deduplicates repeated VoiceEngine.speak() calls with lastSpokenKey while allowing forceSpeak Repeat', () => {
      vi.useFakeTimers();
      try {
        const spoken: string[] = [];
        let cancelCalls = 0;

        const mockTts: TTSAdapter = {
          name: 'DedupeMockTTS',
          isSupported: () => true,
          getAvailableVoices: () => [],
          getSelectedVoiceName: () => null,
          setPreferredVoiceURI: () => undefined,
          speak: (text, opts) => {
            spoken.push(text);
            opts.onEnd?.();
          },
          cancel: () => {
            cancelCalls += 1;
          },
        };

        const engine = new VoiceEngine({ tts: mockTts });
        engine.speak('Paid ₹300 to Ramesh Kumar.', { speakKey: 'tx_1_done' });
        engine.speak('Paid ₹300 to Ramesh Kumar.', { speakKey: 'tx_1_done' });
        expect(spoken).toEqual(['Paid ₹300 to Ramesh Kumar.']);
        expect(cancelCalls).toBe(1);

        // Repeat with forceSpeak: true always speaks again
        engine.repeatLast();
        expect(spoken).toEqual(['Paid ₹300 to Ramesh Kumar.', 'Paid ₹300 to Ramesh Kumar.']);
      } finally {
        vi.useRealTimers();
      }
    });

    it('resolves amountless "Pay Ramesh Kumar" and "Pay Ramesh" via AWAITING_PAYMENT_AMOUNT without looping', async () => {
      // Single match: "Pay Ramesh Kumar" -> AWAITING_PAYMENT_AMOUNT -> "paanch sau" -> AWAITING_CONFIRMATION
      const ctxSingle = buildAiNluRequestContext(createInitialSnapshot(), 'Pay Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const nluSingle = routeWithLocalFuzzyFallback(ctxSingle);
      const stepSingle1 = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay Ramesh Kumar',
        nluSingle,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(stepSingle1.next.phase).toBe('AWAITING_PAYMENT_AMOUNT');
      expect(stepSingle1.next.pendingRecipient?.upiId).toBe('rameshkumar8891@okicici');
      expect(stepSingle1.effect.speak).toBe('How much would you like to pay Ramesh Kumar?');

      const ctxAmt = buildAiNluRequestContext(stepSingle1.next, 'paanch sau', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      expect(ctxAmt.currentConversationState).toBe('AWAITING_PAYMENT_AMOUNT');
      const nluAmt = routeWithLocalFuzzyFallback(ctxAmt);
      expect(nluAmt.amount).toBe(500);
      const stepSingle2 = transitionWithAiNlu(stepSingle1.next, 'paanch sau', nluAmt, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(stepSingle2.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(stepSingle2.next.draft?.amount).toBe(500);
      expect(stepSingle2.next.draft?.upiId).toBe('rameshkumar8891@okicici');

      // Multi-match: "Pay Ramesh" -> DISAMBIGUATE_PAYMENT_CONTACT -> "Ramesh Kumar" -> AWAITING_PAYMENT_AMOUNT -> "300" -> AWAITING_CONFIRMATION
      const ctxMulti = buildAiNluRequestContext(createInitialSnapshot(), 'Pay Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const stepMulti1 = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay Ramesh',
        routeWithLocalFuzzyFallback(ctxMulti),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(stepMulti1.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(stepMulti1.next.pendingPaymentDisambiguation?.amount).toBeNull();

      const ctxChoose = buildAiNluRequestContext(stepMulti1.next, 'Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const stepMulti2 = transitionWithAiNlu(
        stepMulti1.next,
        'Ramesh Kumar',
        routeWithLocalFuzzyFallback(ctxChoose),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(stepMulti2.next.phase).toBe('AWAITING_PAYMENT_AMOUNT');
      expect(stepMulti2.next.pendingRecipient?.upiId).toBe('rameshkumar8891@okicici');
      expect(stepMulti2.effect.speak).toBe('How much would you like to pay Ramesh Kumar?');

      const ctxReply300 = buildAiNluRequestContext(stepMulti2.next, '300 rupees', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const stepMulti3 = transitionWithAiNlu(
        stepMulti2.next,
        '300 rupees',
        routeWithLocalFuzzyFallback(ctxReply300),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(stepMulti3.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(stepMulti3.next.draft?.amount).toBe(300);
    });

    it('completes user-presence check in-app without invoking navigator.credentials passkey dialogs', async () => {
      const createSpy = vi.fn();
      const getSpy = vi.fn();
      vi.stubGlobal('navigator', {
        ...navigator,
        credentials: { create: createSpy, get: getSpy },
      });
      try {
        const res = await verifyUserPresenceWithPasskey(false);
        expect(res.verified).toBe(true);
        expect(res.note).toContain('Verified Voice + Device Biometric Check');
        expect(createSpy).not.toHaveBeenCalled();
        expect(getSpy).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('configures SpeechRecognition with continuous=false, interimResults=true, lang=en-IN and auto-restarts on end', () => {
      vi.useFakeTimers();
      const instances: Array<{
        continuous: boolean;
        interimResults: boolean;
        lang: string;
        onend: (() => void) | null;
        start: ReturnType<typeof vi.fn>;
        stop: ReturnType<typeof vi.fn>;
        abort: ReturnType<typeof vi.fn>;
      }> = [];

      class FakeSpeechRec {
        continuous = true;
        interimResults = false;
        lang = '';
        maxAlternatives = 1;
        onresult = null;
        onerror = null;
        onend: (() => void) | null = null;
        start = vi.fn();
        stop = vi.fn();
        abort = vi.fn();
        constructor() {
          instances.push(this);
        }
      }

      (window as unknown as Record<string, unknown>).SpeechRecognition = FakeSpeechRec;
      try {
        const adapter = new WebSpeechSTTAdapter();
        adapter.start({
          onResult: () => undefined,
          onError: () => undefined,
          onEnd: () => undefined,
        });
        expect(instances).toHaveLength(1);
        expect(instances[0].continuous).toBe(false);
        expect(instances[0].interimResults).toBe(true);
        expect(instances[0].lang).toBe('en-IN');

        // Auto-restarts cleanly after an utterance ends
        instances[0].onend?.();
        vi.advanceTimersByTime(150);
        expect(instances).toHaveLength(2);
        expect(instances[1].continuous).toBe(false);
        adapter.stop();
      } finally {
        delete (window as unknown as Record<string, unknown>).SpeechRecognition;
        vi.useRealTimers();
      }
    });

    it('maps "open camera", "close camera", and "close scanner" voice commands accurately', () => {
      const qrOpen = { ...createInitialSnapshot(), phase: 'SCANNING_QR' as const };

      for (const cmd of ['open camera', 'start camera', 'camera on', 'scan live']) {
        const res = transitionWithIntent(qrOpen, cmd, {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          seniorGuidedMode: false,
          requireWakeWord: true,
          isSubViewOpen: true,
        });
        expect(res.effect.startCamera).toBe(true);
        expect(res.effect.openQrDrawer).toBe(true);
      }

      const stopCam = transitionWithIntent(qrOpen, 'close camera', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
        isSubViewOpen: true,
      });
      expect(stopCam.effect.stopCamera).toBe(true);
      expect(stopCam.effect.closeView).toBeUndefined();

      const closeScanner = transitionWithIntent(qrOpen, 'close scanner', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
        isSubViewOpen: true,
      });
      expect(closeScanner.effect.closeView).toBe(true);
      expect(closeScanner.effect.closeTarget).toBe('qr');
    });
  });

  describe('Multi-Turn Memory: AWAITING_PAYMENT_RECIPIENT & Rolling 6-Turn Gemini Context', () => {
    it('preserves ₹440 across missing recipient "Sunaina" -> "Okay, pay to Ramesh" -> "Ramesh Kumar"', () => {
      // Turn 1: "Pay 440 rupees to Sunaina" -> AWAITING_PAYMENT_RECIPIENT (pendingRequestedAmount = 440)
      const ctx1 = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 440 rupees to Sunaina', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const step1 = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 440 rupees to Sunaina',
        routeWithLocalFuzzyFallback(ctx1),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(step1.next.phase).toBe('AWAITING_PAYMENT_RECIPIENT');
      expect(step1.next.pendingRequestedAmount).toBe(440);
      expect(step1.next.lastMissingRecipient).toBe('Sunaina');
      expect(step1.effect.openQrDrawer).toBeUndefined();
      expect(step1.effect.speak).toBe(
        "I couldn't find Sunaina in your contacts. Who would you like to pay ₹440 to instead?"
      );

      // Turn 2: "Okay, pay to Ramesh" -> DISAMBIGUATE_PAYMENT_CONTACT with amount = 440
      const ctx2 = buildAiNluRequestContext(step1.next, 'Okay, pay to Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      expect(ctx2.currentConversationState).toBe('AWAITING_PAYMENT_RECIPIENT');
      expect(ctx2.pendingContext.pendingAmount).toBe(440);
      const nlu2 = routeWithLocalFuzzyFallback(ctx2);
      expect(nlu2.amount).toBe(440);
      expect(nlu2.disambiguationCandidates).toHaveLength(2);

      const step2 = transitionWithAiNlu(step1.next, 'Okay, pay to Ramesh', nlu2, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(step2.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(step2.next.pendingPaymentDisambiguation?.amount).toBe(440);
      expect(step2.effect.speak).toBe('Which Ramesh: Ramesh Venkat or Ramesh Kumar?');

      // Turn 3: "Ramesh Kumar" -> AWAITING_CONFIRMATION for ₹440 to Ramesh Kumar
      const ctx3 = buildAiNluRequestContext(step2.next, 'Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const step3 = transitionWithAiNlu(
        step2.next,
        'Ramesh Kumar',
        routeWithLocalFuzzyFallback(ctx3),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(step3.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(step3.next.draft?.amount).toBe(440);
      expect(step3.next.draft?.upiId).toBe('rameshkumar8891@okicici');
      expect(step3.effect.speak).toContain('₹440');
      expect(step3.effect.speak).toContain('Ramesh Kumar');

      // Mid-flow recipient switch in AWAITING_CONFIRMATION preserves ₹440
      const switchCtx = buildAiNluRequestContext(step3.next, 'send it to Dudh wala instead', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const switchStep = transitionWithAiNlu(
        step3.next,
        'send it to Dudh wala instead',
        routeWithLocalFuzzyFallback(switchCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(switchStep.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(switchStep.next.draft?.amount).toBe(440);
      expect(switchStep.next.draft?.upiId).toBe('balajidairy@okaxis');
    });

    it('sends rolling last 6 conversation turns and structured pendingContext to Gemini NLU', async () => {
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      intent: 'DISAMBIGUATE_CONTACT',
                      resolvedContactId: null,
                      disambiguationCandidates: ['ramesh@okaxis', 'rameshkumar8891@okicici'],
                      pendingAction: 'PAYMENT',
                      amount: 440,
                      newNickname: null,
                      newLimit: null,
                      transactionCount: null,
                      spokenResponse: 'Which Ramesh would you like to pay ₹440 to?',
                    }),
                  },
                ],
              },
            },
          ],
        }),
      });
      vi.stubGlobal('fetch', fetchMock);

      try {
        const snapshot = {
          ...createInitialSnapshot(),
          phase: 'AWAITING_PAYMENT_RECIPIENT' as const,
          pendingRequestedAmount: 440,
          lastMissingRecipient: 'Sunaina',
        };
        const history = Array.from({ length: 8 }, (_, idx) => ({
          role: (idx % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
          text: `Turn ${idx + 1}`,
        }));

        const ctx = buildAiNluRequestContext(snapshot, 'Okay, pay to Ramesh', {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
          conversationHistory: history,
        });
        expect(ctx.conversationHistory).toHaveLength(6);
        expect(ctx.conversationHistory?.[0].text).toBe('Turn 3');
        expect(ctx.pendingContext.state).toBe('AWAITING_PAYMENT_RECIPIENT');
        expect(ctx.pendingContext.pendingAmount).toBe(440);

        await routeWithAiNlu(ctx, { apiKey: 'test-key' });
        const body = JSON.parse(String(fetchMock.mock.calls[0][1].body));
        const userPayload = JSON.parse(String(body.contents[0].parts[0].text));
        expect(userPayload.conversationHistory).toHaveLength(6);
        expect(userPayload.pendingContext.state).toBe('AWAITING_PAYMENT_RECIPIENT');
        expect(userPayload.pendingContext.pendingAmount).toBe(440);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });

  describe('TTS/STT Lifecycle, Speaker Self-Echo Immunity & Explicit Passbook Stop', () => {
    it('never cancels TTS on onspeechstart or interim transcripts during speak() or speakSequence(), allowing only explicit final Stop reading in Passbook', () => {
      let pauseCount = 0;
      let resumeCount = 0;
      let cancelCount = 0;
      let sttOnResult: ((transcript: string, isFinal: boolean, confidence?: number) => void) | null =
        null;
      let sttOnSpeechStart: (() => void) | undefined;
      let ttsOnStart: (() => void) | undefined;
      let ttsOnEnd: (() => void) | undefined;

      const mockStt: STTAdapter = {
        name: 'LifecycleLiveSTT',
        isSupported: () => true,
        start: ({ onResult, onSpeechStart }) => {
          sttOnResult = onResult;
          sttOnSpeechStart = onSpeechStart;
        },
        pause: () => {
          pauseCount += 1;
        },
        resume: () => {
          resumeCount += 1;
        },
        stop: () => undefined,
      };
      const mockTts: TTSAdapter = {
        name: 'LifecycleLiveTTS',
        isSupported: () => true,
        getAvailableVoices: () => [],
        getSelectedVoiceName: () => null,
        setPreferredVoiceURI: () => undefined,
        speak: (_text, opts) => {
          ttsOnStart = opts.onStart;
          ttsOnEnd = opts.onEnd;
        },
        cancel: () => {
          cancelCount += 1;
        },
      };

      const heard: string[] = [];
      let bargeIns = 0;
      const engine = new VoiceEngine({ stt: mockStt, tts: mockTts, enableBargeIn: false });
      engine.startListening({
        onTranscript: (txt) => heard.push(txt),
        onBargeIn: () => {
          bargeIns += 1;
        },
        onError: () => undefined,
      });

      const emitResult = sttOnResult as
        | ((transcript: string, isFinal: boolean, confidence?: number) => void)
        | null;
      const emitSpeechStart = sttOnSpeechStart as (() => void) | undefined;

      // 1. Normal speak() always pauses STT and is completely immune to onspeechstart and interim transcripts
      engine.speak('Which Ramesh: Ramesh Venkat or Ramesh Kumar?');
      expect(pauseCount).toBe(1);
      expect(engine.isSpeakingLockActive()).toBe(true);
      (ttsOnStart as (() => void) | undefined)?.();

      const cancelsBeforeNoise = cancelCount;
      emitSpeechStart?.();
      emitResult?.('Which Ramesh', false, 0.9);
      emitResult?.('Ramesh', false, 0.95);
      expect(cancelCount).toBe(cancelsBeforeNoise);
      expect(bargeIns).toBe(0);
      expect(heard).toEqual([]);
      expect(engine.isSpeakingLockActive()).toBe(true);

      // Utterance ends cleanly
      (ttsOnEnd as (() => void) | undefined)?.();
      expect(engine.isSpeakingLockActive()).toBe(false);

      // 2. Passbook speakSequence({ allowVoiceBargeIn: true }) still refuses onspeechstart / non-stop interim text,
      //    stopping ONLY on explicit final "Stop reading" / "Stop" command
      engine.speakSequence(
        [{ text: 'Passbook transaction 1: Paid ₹60' }, { text: 'Transaction 2: Paid ₹245' }],
        { allowVoiceBargeIn: true }
      );
      expect(engine.isSpeakingLockActive()).toBe(true);
      const cancelsDuringPassbook = cancelCount;
      emitSpeechStart?.();
      emitResult?.('Passbook', false, 0.92);
      emitResult?.('Stop', false, 0.7);
      expect(cancelCount).toBe(cancelsDuringPassbook);
      expect(bargeIns).toBe(0);

      emitResult?.('Stop reading', true, 0.95);
      expect(cancelCount).toBeGreaterThan(cancelsDuringPassbook);
      expect(bargeIns).toBe(1);
      expect(engine.isSpeakingLockActive()).toBe(false);
      expect(heard).toEqual(['Stop reading']);
      expect(resumeCount).toBeGreaterThanOrEqual(0);
    });

    it('enforces two-step confirmation after disambiguation ("Yes, it is Ramesh Kumar"), debits ₹3500->₹3100, and outputs Paid/DEBIT copy', () => {
      // Turn 1: "Pay 400 to Ramesh" -> short disambiguation prompt, balance untouched
      const ctx1 = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const step1 = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 400 to Ramesh',
        routeWithLocalFuzzyFallback(ctx1),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(step1.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(step1.effect.speak).toBe('Which Ramesh: Ramesh Venkat or Ramesh Kumar?');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Turn 2: "Yes, it is Ramesh Kumar" -> strictly enters AWAITING_CONFIRMATION without debiting
      const ctx2 = buildAiNluRequestContext(step1.next, 'Yes, it is Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const step2 = transitionWithAiNlu(
        step1.next,
        'Yes, it is Ramesh Kumar',
        routeWithLocalFuzzyFallback(ctx2),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(step2.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(step2.next.pendingRecipient?.upiId).toBe('rameshkumar8891@okicici');
      expect(step2.next.pendingRequestedAmount).toBe(400);
      expect(step2.effect.speak).toBe(
        'Okay, I found Ramesh Kumar. Do you confirm that I should pay ₹400 to him?'
      );
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Even if Gemini erroneously emitted CONFIRM_PAYMENT during DISAMBIGUATE_PAYMENT_CONTACT, gate holds
      const guardedGemini = transitionWithAiNlu(
        step1.next,
        'Yes, it is Ramesh Kumar',
        {
          intent: 'CONFIRM_PAYMENT',
          resolvedContactId: 'rameshkumar8891@okicici',
          disambiguationCandidates: [],
          amount: 400,
          newNickname: null,
          newLimit: null,
          transactionCount: null,
          spokenResponse: 'Done',
        },
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(guardedGemini.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);

      // Turn 3: Explicit confirmation ("Confirm" / "Pay") triggers biometric & debits ₹3500 -> ₹3100
      const ctx3 = buildAiNluRequestContext(step2.next, 'Pay', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const nlu3 = routeWithLocalFuzzyFallback(ctx3);
      expect(nlu3.intent).toBe('CONFIRM_PAYMENT');
      const step3 = transitionWithAiNlu(step2.next, 'Pay', nlu3, {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
      });
      expect(step3.next.phase).toBe('AUTHENTICATING_BIOMETRIC');

      const finalized = finalizeSimulatedPayment(step3.next, 'VOICE_ACCESSIBLE_FALLBACK');
      expect(loadBalance()).toBe(3100);
      expect(finalized.next.lastCompletedTx?.type).toBe('DEBIT');
      expect(finalized.effect.speak).toBe(
        'Paid ₹400 to Ramesh Kumar. Your updated balance is ₹3100.'
      );
      expect(finalized.effect.speak.toLowerCase()).not.toContain('received');
    });
  });

  describe('Session Wake-Word Lock (isSessionAwake)', () => {
    it('blocks ambient speech until wake word is heard, then unlocks subsequent commands until sleep/stop', () => {
      expect(SESSION_INACTIVITY_TIMEOUT_MS).toBe(30_000);

      // 1. Ambient speech while asleep -> blocked
      const blocked = evaluateWakeSessionGate({
        text: 'Pay 150 to Dudhwala',
        isVoice: true,
        requireWakeWord: true,
        isSessionAwake: false,
        isIdle: true,
        isSubViewOpen: false,
        hasWakeWord: containsChaiWakeWord('Pay 150 to Dudhwala'),
      });
      expect(blocked.allowed).toBe(false);
      expect(blocked.nextSessionAwake).toBe(false);

      // 2. Wake word "Suno Chai" -> unlocks session & responds "Yes, I'm listening."
      const wake = evaluateWakeSessionGate({
        text: 'Suno Chai',
        isVoice: true,
        requireWakeWord: true,
        isSessionAwake: false,
        isIdle: true,
        isSubViewOpen: false,
        hasWakeWord: containsChaiWakeWord('Suno Chai'),
      });
      expect(wake.allowed).toBe(true);
      expect(wake.nextSessionAwake).toBe(true);
      const wakeRes = transitionWithIntent(createInitialSnapshot(), 'Suno Chai', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        seniorGuidedMode: false,
        requireWakeWord: true,
      });
      expect(wakeRes.effect.speak).toBe("Yes, I'm listening.");

      // 3. Subsequent commands WITHOUT wake word execute directly while session is awake
      const followUpPay = evaluateWakeSessionGate({
        text: 'Pay 150 to Dudhwala',
        isVoice: true,
        requireWakeWord: true,
        isSessionAwake: true,
        isIdle: true,
        isSubViewOpen: false,
        hasWakeWord: containsChaiWakeWord('Pay 150 to Dudhwala'),
      });
      expect(followUpPay.allowed).toBe(true);
      expect(followUpPay.nextSessionAwake).toBe(true);

      const followUpBal = evaluateWakeSessionGate({
        text: 'Check my balance',
        isVoice: true,
        requireWakeWord: true,
        isSessionAwake: true,
        isIdle: true,
        isSubViewOpen: false,
        hasWakeWord: containsChaiWakeWord('Check my balance'),
      });
      expect(followUpBal.allowed).toBe(true);
      expect(followUpBal.nextSessionAwake).toBe(true);

      // 4. Explicit sleep/stop phrases reset isSessionAwake = false and route to STOP_LISTENING
      for (const sleepPhrase of ['Go to sleep', 'Stop listening', 'Bye Chai']) {
        expect(isSessionSleepPhrase(sleepPhrase)).toBe(true);
        const sleepGate = evaluateWakeSessionGate({
          text: sleepPhrase,
          isVoice: true,
          requireWakeWord: true,
          isSessionAwake: true,
          isIdle: true,
          isSubViewOpen: false,
          hasWakeWord: containsChaiWakeWord(sleepPhrase),
        });
        expect(sleepGate.allowed).toBe(true);
        expect(sleepGate.nextSessionAwake).toBe(false);
        expect(classifyIntent(sleepPhrase).intent).toBe('STOP_LISTENING');
      }
    });
  });

  describe('Critical Speech Gating, Full-Name Bypass & Strict Confirmation Invariant', () => {
    it('pauses SpeechRecognition on speak/utterance.onstart and auto-restarts inside utterance.onend and utterance.onerror', () => {
      vi.useFakeTimers();
      try {
        const utterances: Array<{
          onstart: (() => void) | null;
          onend: (() => void) | null;
          onerror: (() => void) | null;
        }> = [];
        const speechSynthesisMock = {
          speaking: false,
          pending: false,
          getVoices: () => [],
          cancel: vi.fn(),
          speak: vi.fn((utt) => {
            speechSynthesisMock.speaking = true;
            utterances.push(utt);
          }),
        };
        class FakeUtterance {
          text: string;
          lang = '';
          rate = 1;
          pitch = 1;
          volume = 1;
          voice = null;
          onstart: (() => void) | null = null;
          onend: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(text: string) {
            this.text = text;
          }
        }
        vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance);
        Object.defineProperty(window, 'speechSynthesis', {
          value: speechSynthesisMock,
          configurable: true,
        });

        let pauseCount = 0;
        let resumeCount = 0;
        let sttOnSpeechStart: (() => void) | undefined;
        let sttOnResult: ((transcript: string, isFinal: boolean, confidence?: number) => void) | null =
          null;

        const mockStt: STTAdapter = {
          name: 'MockSTT',
          isSupported: () => true,
          start: (callbacks) => {
            sttOnSpeechStart = callbacks.onSpeechStart;
            sttOnResult = callbacks.onResult;
          },
          stop: () => undefined,
          pause: () => {
            pauseCount += 1;
          },
          resume: () => {
            resumeCount += 1;
          },
        };

        const heard: string[] = [];
        const engine = new VoiceEngine({
          stt: mockStt,
          tts: new WebSpeechTTSAdapter(),
          enableBargeIn: false,
        });
        engine.startListening({
          onTranscript: (txt) => heard.push(txt),
          onError: () => undefined,
        });

        // 1. Critical utterance: paused before/onstart, no interruption, resumes on onend
        engine.speak('Okay, I found Ramesh Kumar. Do you confirm that I should pay ₹400 to him?', {
          critical: true,
        });
        expect(pauseCount).toBe(1);
        expect(utterances).toHaveLength(1);
        utterances[0].onstart?.();
        (sttOnSpeechStart as (() => void) | undefined)?.();
        (sttOnResult as ((transcript: string, isFinal: boolean) => void) | null)?.('Confirm', false);
        expect(speechSynthesisMock.cancel).not.toHaveBeenCalled();
        expect(heard).toEqual([]);
        expect(resumeCount).toBe(0);

        speechSynthesisMock.speaking = false;
        utterances[0].onend?.();
        vi.advanceTimersByTime(POST_TTS_RESUME_DELAY_MS);
        expect(resumeCount).toBe(1);

        // 2. Non-critical utterance: ALSO pauses SpeechRecognition and restarts on utterance.onerror
        engine.speak('Which Ramesh: Ramesh Venkat or Ramesh Kumar?', { critical: false });
        expect(pauseCount).toBe(2);
        expect(utterances).toHaveLength(2);
        utterances[1].onstart?.();
        (sttOnSpeechStart as (() => void) | undefined)?.();
        (sttOnResult as ((transcript: string, isFinal: boolean) => void) | null)?.(
          'Ramesh Venkat',
          false
        );
        expect(speechSynthesisMock.cancel).not.toHaveBeenCalled();
        expect(engine.isSpeakingLockActive()).toBe(true);

        speechSynthesisMock.speaking = false;
        utterances[1].onerror?.();
        vi.advanceTimersByTime(POST_TTS_RESUME_DELAY_MS);
        expect(resumeCount).toBe(2);
        expect(engine.isSpeakingLockActive()).toBe(false);
      } finally {
        vi.unstubAllGlobals();
        vi.useRealTimers();
      }
    });

    it('bypasses disambiguation for exact full names even when NLU suggests candidates, and resolves emphatic disambiguation replies', () => {
      const initialTxCount = loadTransactions().length;
      // 1. Exact full name "Pay 400 to Ramesh Kumar" skips DISAMBIGUATE_PAYMENT_CONTACT even if LLM emitted DISAMBIGUATE_CONTACT
      const baseNlu = routeWithLocalFuzzyFallback(
        buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh Kumar', {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        })
      );
      const forcedAmbiguousAi = {
        ...baseNlu,
        intent: 'DISAMBIGUATE_CONTACT' as const,
        resolvedContactId: null,
        disambiguationCandidates: ['ramesh@okaxis', 'rameshkumar8891@okicici'],
        pendingAction: 'PAYMENT' as const,
        amount: 400,
      };
      const directResult = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 400 to Ramesh Kumar',
        forcedAmbiguousAi,
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(directResult.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(directResult.next.draft?.upiId).toBe('rameshkumar8891@okicici');
      expect(directResult.next.draft?.amount).toBe(400);
      expect(directResult.effect.criticalSpeech).toBe(true);

      // 2. Ambiguous "Pay 400 to Ramesh" enters DISAMBIGUATE_PAYMENT_CONTACT (interruptible: not criticalSpeech)
      const ambCtx = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const ambStep = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 400 to Ramesh',
        routeWithLocalFuzzyFallback(ambCtx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(ambStep.next.phase).toBe('DISAMBIGUATE_PAYMENT_CONTACT');
      expect(ambStep.effect.criticalSpeech).toBeUndefined();

      // 3. Emphatic clarification "I already told you Ramesh Kumar" transitions strictly to AWAITING_CONFIRMATION (no immediate debit)
      const emphaticCtx = buildAiNluRequestContext(ambStep.next, 'I already told you Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const emphaticBase = routeWithLocalFuzzyFallback(emphaticCtx);
      const emphaticRes = transitionWithAiNlu(
        ambStep.next,
        'I already told you Ramesh Kumar',
        { ...emphaticBase, intent: 'RESOLVE_DISAMBIGUATION', resolvedContactId: null },
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      );
      expect(emphaticRes.next.phase).toBe('AWAITING_CONFIRMATION');
      expect(emphaticRes.next.draft?.upiId).toBe('rameshkumar8891@okicici');
      expect(emphaticRes.next.draft?.amount).toBe(400);
      expect(emphaticRes.effect.criticalSpeech).toBe(true);
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);
      expect(loadTransactions()).toHaveLength(initialTxCount);
    });

    it('blocks finalizeSimulatedPayment whenever snapshot.phase !== AUTHENTICATING_BIOMETRIC', () => {
      const initialTxCount = loadTransactions().length;
      const ctx = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh Kumar', {
        guardianConfig: DEFAULT_GUARDIAN_CONFIG,
      });
      const awaitingConfirm = transitionWithAiNlu(
        createInitialSnapshot(),
        'Pay 400 to Ramesh Kumar',
        routeWithLocalFuzzyFallback(ctx),
        { guardianConfig: DEFAULT_GUARDIAN_CONFIG, seniorGuidedMode: false }
      ).next;
      expect(awaitingConfirm.phase).toBe('AWAITING_CONFIRMATION');

      const blocked = finalizeSimulatedPayment(awaitingConfirm, 'WEBAUTHN_SIMULATED');
      expect(blocked.effect.speak).toContain('explicit user confirmation');
      expect(blocked.effect.criticalSpeech).toBe(true);
      expect(loadBalance()).toBe(INITIAL_DEMO_BALANCE);
      expect(loadTransactions()).toHaveLength(initialTxCount);
    });
  });

  describe('Zero-Key Startup & Placeholder Hygiene', () => {
    it('treats unset and placeholder Gemini API keys as empty and routes cleanly via local_fallback', async () => {
      try {
        vi.stubEnv('VITE_GEMINI_API_KEY', 'your_gemini_api_key_here');
        expect(getEnvGeminiApiKey()).toBe('');
        expect(resolveGeminiApiKey()).toBe('');

        const conn = await testGeminiConnection();
        expect(conn.ok).toBe(false);
        expect(conn.message).toBe('Key not set — Running in Zero-Key Local NLP Backup Mode');
        expect(NO_GEMINI_KEY_MESSAGE).toBe('Key not set — Running in Zero-Key Local NLP Backup Mode');

        const ctx = buildAiNluRequestContext(createInitialSnapshot(), 'Pay 400 to Ramesh Kumar', {
          guardianConfig: DEFAULT_GUARDIAN_CONFIG,
        });
        const routing = await routeWithAiNlu(ctx);
        expect(routing.source).toBe('local_fallback');
        expect(routing.result.intent).toBe('INITIATE_PAYMENT');
        expect(routing.result.resolvedContactId).toBe('rameshkumar8891@okicici');
        expect(routing.result.amount).toBe(400);
      } finally {
        vi.unstubAllEnvs();
      }
    });
  });
});

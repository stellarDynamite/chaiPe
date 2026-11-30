import {
  AiNluContactSummary,
  AiNluIntent,
  AiNluRequestContext,
  AiNluResponse,
  IntentType,
} from '../types';
import { resolveContactMatches } from './contactResolver';
import {
  classifyIntent,
  detectInvalidPaymentAmount,
  extractRecipientFromPayment,
  isStartCameraCommand,
  isStopCameraCommand,
  normalizeDigitsAndPunctuation,
  parseSpokenIndianNumber,
  stripNumericCommas,
  stripWakeWordsAndPoliteFillers,
} from './intentClassifier';

const GEMINI_STORAGE_KEY = 'chaip_gemini_api_key';
export const GEMINI_MODEL_ID = 'gemini-3.5-flash-lite';
const GEMINI_ENDPOINT_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
export const NO_GEMINI_KEY_MESSAGE =
  'Key not set — Running in Zero-Key Local NLP Backup Mode';

export const GEMINI_NLU_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    intent: {
      type: 'STRING',
      enum: [
        'INITIATE_PAYMENT',
        'DISAMBIGUATE_CONTACT',
        'RESOLVE_DISAMBIGUATION',
        'CONFIRM_PAYMENT',
        'CANCEL_PAYMENT',
        'SCAN_QR',
        'CHECK_BALANCE',
        'READ_TRANSACTIONS',
        'QUERY_EXPENSES',
        'RENAME_CONTACT',
        'BLOCK_CONTACT',
        'UNBLOCK_CONTACT',
        'SET_GUARDIAN_LIMIT',
        'CLOSE_VIEW',
        'STOP_READING',
        'GENERAL_HELP',
        'CASUAL_CHATTER',
        'UNKNOWN',
      ],
    },
    resolvedContactId: { type: 'STRING', nullable: true },
    disambiguationCandidates: {
      type: 'ARRAY',
      items: { type: 'STRING' },
    },
    pendingAction: {
      type: 'STRING',
      enum: ['PAYMENT', 'RENAME', 'BLOCK', 'UNBLOCK', 'QUERY'],
      nullable: true,
    },
    amount: { type: 'NUMBER', nullable: true },
    newNickname: { type: 'STRING', nullable: true },
    newLimit: { type: 'NUMBER', nullable: true },
    transactionCount: { type: 'NUMBER', nullable: true },
    spokenResponse: { type: 'STRING' },
  },
  required: [
    'intent',
    'resolvedContactId',
    'disambiguationCandidates',
    'pendingAction',
    'amount',
    'newNickname',
    'newLimit',
    'transactionCount',
    'spokenResponse',
  ],
} as const;

const VALID_AI_INTENTS = new Set<AiNluIntent>([
  'INITIATE_PAYMENT',
  'DISAMBIGUATE_CONTACT',
  'RESOLVE_DISAMBIGUATION',
  'CONFIRM_PAYMENT',
  'CANCEL_PAYMENT',
  'SCAN_QR',
  'CHECK_BALANCE',
  'READ_TRANSACTIONS',
  'QUERY_EXPENSES',
  'RENAME_CONTACT',
  'BLOCK_CONTACT',
  'UNBLOCK_CONTACT',
  'SET_GUARDIAN_LIMIT',
  'CLOSE_VIEW',
  'STOP_READING',
  'GENERAL_HELP',
  'CASUAL_CHATTER',
  'UNKNOWN',
]);

export function getEnvGeminiApiKey(): string {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    const raw = env?.VITE_GEMINI_API_KEY?.trim() ?? '';
    if (
      !raw ||
      raw === 'your_gemini_api_key_here' ||
      raw === 'your_google_ai_studio_api_key_here' ||
      raw === 'YOUR_AIzaSy_API_KEY_HERE' ||
      /^your_.*api_key/i.test(raw)
    ) {
      return '';
    }
    return raw;
  } catch {
    return '';
  }
}

export function resolveGeminiApiKey(overrideKey?: string): string {
  if (overrideKey !== undefined) {
    return overrideKey.trim();
  }
  try {
    const stored = localStorage.getItem(GEMINI_STORAGE_KEY)?.trim() ?? '';
    if (stored) return stored;
  } catch {
    // Ignore storage error in restricted mode
  }
  return getEnvGeminiApiKey();
}

export function loadSavedGeminiApiKey(): string {
  try {
    return localStorage.getItem(GEMINI_STORAGE_KEY)?.trim() ?? '';
  } catch {
    return '';
  }
}

export function saveGeminiApiKey(key: string): string {
  const cleaned = key.trim();
  try {
    if (cleaned) {
      localStorage.setItem(GEMINI_STORAGE_KEY, cleaned);
    } else {
      localStorage.removeItem(GEMINI_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota error
  }
  return cleaned;
}

export function clearGeminiApiKey(): void {
  try {
    localStorage.removeItem(GEMINI_STORAGE_KEY);
  } catch {
    // Ignore storage error
  }
}

export interface AiNluRoutingResult {
  result: AiNluResponse;
  source: 'gemini' | 'local_fallback';
  httpStatus?: number;
  error?: string;
}

function coerceNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(val);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function coerceNullableString(val: unknown): string | null {
  if (typeof val !== 'string') return null;
  const t = val.trim();
  return t.length > 0 && t.toLowerCase() !== 'null' ? t : null;
}

export function normalizeAiNluResponse(raw: unknown): AiNluResponse {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const rawIntent = typeof obj.intent === 'string' ? obj.intent.trim() : 'UNKNOWN';
  const intent: AiNluIntent = VALID_AI_INTENTS.has(rawIntent as AiNluIntent)
    ? (rawIntent as AiNluIntent)
    : 'UNKNOWN';

  const candidates = Array.isArray(obj.disambiguationCandidates)
    ? obj.disambiguationCandidates
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim())
    : [];

  const validPendingActions = new Set(['PAYMENT', 'RENAME', 'BLOCK', 'UNBLOCK', 'QUERY']);
  const rawPendingAction = coerceNullableString(obj.pendingAction)?.toUpperCase() ?? null;
  const pendingAction =
    rawPendingAction && validPendingActions.has(rawPendingAction)
      ? (rawPendingAction as AiNluResponse['pendingAction'])
      : null;

  return {
    intent,
    resolvedContactId: coerceNullableString(obj.resolvedContactId),
    disambiguationCandidates: candidates,
    pendingAction,
    amount: coerceNullableNumber(obj.amount),
    newNickname: coerceNullableString(obj.newNickname),
    newLimit: coerceNullableNumber(obj.newLimit),
    transactionCount: coerceNullableNumber(obj.transactionCount),
    spokenResponse:
      typeof obj.spokenResponse === 'string' && obj.spokenResponse.trim().length > 0
        ? obj.spokenResponse.trim()
        : '',
  };
}

function findFuzzyContactsInUtterance(
  contacts: AiNluContactSummary[],
  utterance: string
): AiNluContactSummary[] {
  return resolveContactMatches(utterance, contacts).matches;
}

function extractNaturalAmount(text: string): number | null {
  const normalized = stripNumericCommas(normalizeDigitsAndPunctuation(text));
  if (detectInvalidPaymentAmount(normalized)) {
    return null;
  }
  const m = normalized.match(
    /(?:₹|rs\.?|inr|rupees?|rupaye|bucks?)\s*(\d+(?:\.\d{1,2})?)|(\d+(?:\.\d{1,2})?)\s*(?:₹|rs\.?|inr|rupees?|rupaye|bucks?|only)\b/i
  );
  if (m) {
    const val = Number(m[1] ?? m[2]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  // Bare number alongside payment verbs ("transfer 400 to Ramesh", "send 150 Dudh wala")
  const verbNum = normalized.match(
    /(?:pay|send|transfer|bhejo|de\s+do|dijiye|karo|paise)\s+(?:to\s+)?(\d+(?:\.\d{1,2})?)\b/i
  );
  if (verbNum) {
    const val = Number(verbNum[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  const trailingNum = normalized.match(/\b(\d{1,8}(?:\.\d{1,2})?)\b/);
  if (trailingNum) {
    const val = Number(trailingNum[1]);
    return Number.isFinite(val) && val > 0 ? val : null;
  }
  const spokenWordVal = parseSpokenIndianNumber(normalized);
  return spokenWordVal ?? null;
}

function resolveOrdinalCandidate(
  text: string,
  candidates: AiNluContactSummary[]
): AiNluContactSummary | null {
  if (candidates.length === 0) return null;
  const lower = text.toLowerCase();
  if (
    candidates.length >= 2 &&
    /\b(?:second|2nd|second\s+one|dusra|doosra|option\s*2)\b/i.test(lower)
  ) {
    return candidates[1];
  }
  if (candidates.length >= 3 && /\b(?:third|3rd|third\s+one|teesra|option\s*3)\b/i.test(lower)) {
    return candidates[2];
  }
  if (/\b(?:first|1st|first\s+one|pahla|pehle|option\s*1)\b/i.test(lower)) {
    return candidates[0];
  }
  if (/\b(?:last|aakhri)\b/i.test(lower)) {
    return candidates[candidates.length - 1];
  }
  return null;
}

function mapLegacyIntentToAiIntent(legacyIntent: IntentType): AiNluIntent {
  switch (legacyIntent) {
    case 'INITIATE_PAYMENT':
    case 'RESOLVE_DISAMBIGUATION':
    case 'CONFIRM_PAYMENT':
    case 'CANCEL_PAYMENT':
    case 'SCAN_QR':
    case 'CHECK_BALANCE':
    case 'READ_TRANSACTIONS':
    case 'RENAME_CONTACT':
    case 'BLOCK_CONTACT':
    case 'UNBLOCK_CONTACT':
    case 'SET_GUARDIAN_LIMIT':
    case 'CLOSE_VIEW':
    case 'STOP_READING':
    case 'GENERAL_HELP':
    case 'CASUAL_CHATTER':
    case 'UNKNOWN':
      return legacyIntent;
    case 'HELP':
      return 'GENERAL_HELP';
    case 'VIEW_EXPENSES':
    case 'QUERY_PERSON_EXPENSES':
      return 'QUERY_EXPENSES';
    case 'SMALL_TALK':
      return 'CASUAL_CHATTER';
    case 'OPEN_PASSBOOK':
      return 'READ_TRANSACTIONS';
    default:
      return 'UNKNOWN';
  }
}

export function routeWithLocalFuzzyFallback(context: AiNluRequestContext): AiNluResponse {
  const cleaned = stripWakeWordsAndPoliteFillers(
    normalizeDigitsAndPunctuation(context.userUtterance)
  );
  const lower = cleaned.toLowerCase();

  // 1b. Stop reading aloud
  if (
    /(?:stop\s+reading|reading\s+band\s+karo|padhna\s+band\s+karo|पढ़ना\s+बंद\s+करो)/i.test(
      lower
    ) ||
    (context.currentConversationState === 'PASSBOOK_OPEN' &&
      /^(?:stop|ruko|bas|bas\s+karo)$/i.test(lower))
  ) {
    return {
      intent: 'STOP_READING',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Stopped reading transactions.',
    };
  }

  // 1c. Stop live camera or close active modal / view
  if (isStopCameraCommand(lower)) {
    return {
      intent: 'CLOSE_VIEW',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Live camera stopped.',
    };
  }

  if (
    /^(?:close(?:\s+(?:the\s+|my\s+)?(?:this|window|screen|drawer|modal|view|passbook|history|qr\s*scanner|scanner|qr|guardian(?:\s+simulator)?|contacts|apni\s+dukaan|settings))?|go\s+back|back\s+to\s+home|main\s+screen\s+pe\s+jao|wapas\s+jao)$/i.test(
      lower
    ) ||
    /(?:close\s+(?:the\s+|my\s+)?(?:passbook|history|qr\s*scanner|scanner|qr|guardian(?:\s+simulator)?|contacts|settings)|(?:passbook|scanner|guardian|contacts|settings)\s+band\s+karo)/i.test(
      lower
    )
  ) {
    return {
      intent: 'CLOSE_VIEW',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: '',
    };
  }

  // 1. Urgent Cancel check first
  if (
    /^(?:cancel|cancelled|nahi|mat\s+bhejo|band\s+karo|stop\s+payment|stop|abort|ruko)\b/i.test(
      lower
    ) ||
    /\b(?:cancel\s+(?:this|the\s+payment|payment|it)|stop\s+payment|mat\s+bhejo)\b/i.test(lower)
  ) {
    return {
      intent: 'CANCEL_PAYMENT',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Cancelled. No payment was made.',
    };
  }

  // 2. Casual / future-tense chatter guardrail (e.g., "Kal 500 dunga")
  if (
    /\b(?:kal|tomorrow|next\s+week|parso|baad\s+mein|later|soch\s+raha|soch\s+rahi|will\s+pay\s+tomorrow|might\s+(?:pay|send|transfer)|could\s+(?:pay|send|transfer)|planning\s+to\s+(?:pay|send)|dunga|doonga|dungi|bhejunga|bhejungi)\b/i.test(
      lower
    ) &&
    !/\b(?:abhi|now|right\s+now|turant|immediately)\b/i.test(lower)
  ) {
    return {
      intent: 'CASUAL_CHATTER',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        'I did not start a payment since that sounded like a future plan. Let me know when you would like to pay now.',
    };
  }

  // 3. Active Contact Disambiguation Turn -> preserve pendingAmount!
  if (
    context.currentConversationState === 'AWAITING_CONTACT_DISAMBIGUATION' &&
    context.pendingContext.candidateContacts.length > 0
  ) {
    const candidates = context.pendingContext.candidateContacts;
    const ordinalMatch = resolveOrdinalCandidate(lower, candidates);
    if (ordinalMatch) {
      return {
        intent: 'RESOLVE_DISAMBIGUATION',
        resolvedContactId: ordinalMatch.id,
        disambiguationCandidates: [],
        amount: context.pendingContext.pendingAmount ?? null,
        newNickname: context.pendingContext.newNickname ?? null,
        newLimit: null,
        transactionCount: null,
        spokenResponse: `Got it, selecting ${ordinalMatch.legalName}.`,
      };
    }

    const fuzzy = findFuzzyContactsInUtterance(candidates, cleaned);
    if (fuzzy.length === 1) {
      return {
        intent: 'RESOLVE_DISAMBIGUATION',
        resolvedContactId: fuzzy[0].id,
        disambiguationCandidates: [],
        amount: context.pendingContext.pendingAmount ?? null,
        newNickname: context.pendingContext.newNickname ?? null,
        newLimit: null,
        transactionCount: null,
        spokenResponse: `Selected ${fuzzy[0].legalName}.`,
      };
    }

    return {
      intent: 'RESOLVE_DISAMBIGUATION',
      resolvedContactId: null,
      disambiguationCandidates: candidates.map((c) => c.id),
      amount: context.pendingContext.pendingAmount ?? null,
      newNickname: context.pendingContext.newNickname ?? null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        'I still see multiple matches. Please say the full name, first/second option, or the last 4 digits.',
    };
  }

  // 3b. Active AWAITING_PAYMENT_AMOUNT Turn -> extract amount for saved pendingRecipient
  if (
    context.currentConversationState === 'AWAITING_PAYMENT_AMOUNT' &&
    context.pendingContext.pendingRecipient
  ) {
    const invalidAmountReason = detectInvalidPaymentAmount(cleaned);
    if (invalidAmountReason) {
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: context.pendingContext.pendingRecipient.id,
        disambiguationCandidates: [],
        amount: null,
        invalidAmountReason,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse:
          invalidAmountReason === 'NEGATIVE'
            ? 'Amount cannot be negative. Please tell me a valid amount above ₹0.'
            : 'Please tell me an amount greater than ₹0.',
      };
    }

    const amount = extractNaturalAmount(cleaned);
    if (amount) {
      const targetName =
        context.pendingContext.pendingRecipient.nickname ||
        context.pendingContext.pendingRecipient.legalName;
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: context.pendingContext.pendingRecipient.id,
        disambiguationCandidates: [],
        amount,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse: `Preparing ₹${amount} to ${targetName}.`,
      };
    }
  }

  // 3c. Active AWAITING_PAYMENT_RECIPIENT Turn -> preserve pendingAmount and resolve new recipient
  if (context.currentConversationState === 'AWAITING_PAYMENT_RECIPIENT') {
    const invalidAmountReason = detectInvalidPaymentAmount(cleaned);
    if (invalidAmountReason) {
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: null,
        disambiguationCandidates: [],
        amount: context.pendingContext.pendingAmount ?? null,
        invalidAmountReason,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse:
          invalidAmountReason === 'NEGATIVE'
            ? 'Amount cannot be negative. Please say a valid positive amount.'
            : 'Amount must be greater than ₹0.',
      };
    }

    const inheritedAmount =
      extractNaturalAmount(cleaned) ?? context.pendingContext.pendingAmount ?? null;
    const matchedContacts = findFuzzyContactsInUtterance(context.savedContacts, cleaned);
    const extracted = extractRecipientFromPayment(cleaned);
    const fallbackRecipient = cleaned
      .replace(/^(?:okay|ok|alright|sure|well|then|so)[,\s]+/i, '')
      .replace(/^(?:please\s+)?(?:pay|send|transfer)(?:\s+it)?(?:\s+to)?\s+/i, '')
      .replace(/\b(?:instead|rather)\b/gi, '')
      .trim();
    const recipientName = extracted ?? (fallbackRecipient.length >= 2 ? fallbackRecipient : null);

    if (matchedContacts.length > 0 || recipientName) {
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: matchedContacts.length === 1 ? matchedContacts[0].id : null,
        disambiguationCandidates:
          matchedContacts.length > 1 ? matchedContacts.map((c) => c.id) : [],
        pendingAction: matchedContacts.length > 1 ? 'PAYMENT' : null,
        amount: inheritedAmount,
        recipientName,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse:
          matchedContacts.length > 1
            ? `Found ${matchedContacts.length} matching contacts for ₹${inheritedAmount ?? ''}.`
            : matchedContacts.length === 1
              ? `Preparing ₹${inheritedAmount ?? ''} to ${matchedContacts[0].nickname || matchedContacts[0].legalName}.`
              : `I couldn't find ${recipientName} in your contacts. Who would you like to pay ₹${inheritedAmount ?? ''} to instead?`,
      };
    }
  }

  // 4. Active Payment Confirmation Turn
  if (
    context.currentConversationState === 'AWAITING_PAYMENT_CONFIRMATION' &&
    /\b(?:confirm|yes|haan|han|ok|okay|proceed|bhej\s+do|kar\s+do|pay(?:\s+now)?|approve)\b/i.test(
      lower
    ) &&
    !/\b(?:no|nahi|cancel|change|update|instead)\b/i.test(lower)
  ) {
    return {
      intent: 'CONFIRM_PAYMENT',
      resolvedContactId: context.pendingContext.activeDraft?.upiId ?? null,
      disambiguationCandidates: [],
      amount: context.pendingContext.activeDraft?.amount ?? null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Confirming your payment now.',
    };
  }

  // 4b. Post-payment rename offer: never confuse a trailing "Yes, confirm" with a nickname
  if (
    context.currentConversationState === 'PAYMENT_SUCCEEDED_OFFER_RENAME' &&
    /^(?:yes[,\s]+confirm|confirm|confirm\s+payment|pay\s+confirm|yes[,\s]+pay)$/i.test(lower)
  ) {
    return {
      intent: 'CONFIRM_PAYMENT',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'There is no payment waiting for confirmation right now.',
    };
  }

  // 5. Natural Balance Checks ("Kitne paise bache hain mere paas?", "how much money is left")
  if (
    /\b(?:balance|kitne\s+paise\s+(?:bache|hai|hain)|kitna\s+paisa\s+bacha|mere\s+paas\s+kitne|how\s+much\s+(?:money|balance)\s+(?:do\s+i\s+have|is\s+left|left)|check\s+wallet)\b/i.test(
      lower
    )
  ) {
    return {
      intent: 'CHECK_BALANCE',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: `Checking your balance. You currently have ₹${context.walletAndLedgerSummary.balance}.`,
    };
  }

  // 6. Transaction Reading / Passbook
  const txCountMatch = lower.match(/\b(?:last|recent|pichle)\s+(\d+)\b/i);
  if (
    /\b(?:read\s+(?:the\s+)?(?:last\s+\d+\s+)?transactions?|recent\s+payments|transaction\s+padho|open\s+passbook|passbook)\b/i.test(
      lower
    )
  ) {
    return {
      intent: 'READ_TRANSACTIONS',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: txCountMatch ? Number(txCountMatch[1]) : 5,
      spokenResponse: 'Opening your Passbook transactions.',
    };
  }

  // 7. Guardian Limit
  if (/\b(?:guardian|limit|threshold|co-?sign|se\s+upar)\b/i.test(lower)) {
    const limitNum = extractNaturalAmount(cleaned);
    if (limitNum) {
      return {
        intent: 'SET_GUARDIAN_LIMIT',
        resolvedContactId: null,
        disambiguationCandidates: [],
        amount: null,
        newNickname: null,
        newLimit: limitNum,
        transactionCount: null,
        spokenResponse: `Updating your Guardian limit to ₹${limitNum}.`,
      };
    }
  }

  // 7b. Block / Unblock Saved Contacts ("Block Ramesh Kumar", "Unblock Auto bhaiya")
  if (/\b(?:unblock|un-?block|allow\s+payments?\s+to|enable\s+payments?\s+to)\b/i.test(lower)) {
    const matched = findFuzzyContactsInUtterance(context.savedContacts, cleaned);
    return {
      intent: 'UNBLOCK_CONTACT',
      resolvedContactId: matched.length === 1 ? matched[0].id : null,
      disambiguationCandidates: matched.length > 1 ? matched.map((c) => c.id) : [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        matched.length === 1
          ? `Unblocking ${matched[0].legalName}.`
          : matched.length > 1
            ? `Found ${matched.length} matching contacts to unblock.`
            : 'Which contact would you like to unblock?',
    };
  }

  if (
    /\b(?:block|disable\s+payments?\s+to|ban)\b/i.test(lower) &&
    !/\b(?:limit|qr)\b/i.test(lower)
  ) {
    const matched = findFuzzyContactsInUtterance(context.savedContacts, cleaned);
    return {
      intent: 'BLOCK_CONTACT',
      resolvedContactId: matched.length === 1 ? matched[0].id : null,
      disambiguationCandidates: matched.length > 1 ? matched.map((c) => c.id) : [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        matched.length === 1
          ? `Blocking ${matched[0].legalName}.`
          : matched.length > 1
            ? `Found ${matched.length} matching contacts to block.`
            : 'Which saved contact would you like to block?',
    };
  }

  // 7c. General conversational help
  if (
    /\b(?:what\s+can\s+you\s+do|help\s+me|how\s+(?:do\s+i|does\s+this)\s+use|kya\s+kar\s+sakte|kaise\s+use\s+karu|features?|help)\b/i.test(
      lower
    )
  ) {
    return {
      intent: 'GENERAL_HELP',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        'I can help you pay saved contacts, scan QR codes, check your balance, or read your passbook. Just let me know what you need.',
    };
  }

  // 7d. Rename Contact offline fallback ("Can you rename Dudhwala Bhaiya to Nandini?", "Rename Dudhwala to Nandini")
  const renameMatch = cleaned.match(
    /(?:rename|change(?:\s+name\s+of)?|update(?:\s+name\s+of)?)\s+(.+?)\s+(?:to|as)\s+(.+)$/i
  );
  if (renameMatch) {
    const targetPhrase = renameMatch[1].trim();
    const newNick = renameMatch[2].replace(/[?!.]+$/g, '').trim();
    const matched = findFuzzyContactsInUtterance(context.savedContacts, targetPhrase);
    if (matched.length > 1) {
      return {
        intent: 'DISAMBIGUATE_CONTACT',
        resolvedContactId: null,
        disambiguationCandidates: matched.map((c) => c.id),
        pendingAction: 'RENAME',
        amount: null,
        newNickname: newNick,
        newLimit: null,
        transactionCount: null,
        spokenResponse: `I found ${matched.length} matching contacts. Which one should I rename to ${newNick}?`,
      };
    }
    return {
      intent: 'RENAME_CONTACT',
      resolvedContactId: matched.length === 1 ? matched[0].id : null,
      disambiguationCandidates: [],
      pendingAction: null,
      amount: null,
      newNickname: newNick,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        matched.length === 1
          ? `Renaming ${matched[0].legalName} to ${newNick}.`
          : `Which contact would you like to rename to ${newNick}?`,
    };
  }

  // 8. Person or Summary Expense Queries ("How much did I pay Ramesh?")
  if (
    /\b(?:how\s+much\s+did\s+i\s+pay|payments?\s+to|kitne\s+paise\s+diye|kharcha|kharch|expenses?|spent)\b/i.test(
      lower
    )
  ) {
    const matchedContacts = findFuzzyContactsInUtterance(context.savedContacts, cleaned);
    return {
      intent: 'QUERY_EXPENSES',
      resolvedContactId: matchedContacts.length === 1 ? matchedContacts[0].id : null,
      disambiguationCandidates:
        matchedContacts.length > 1 ? matchedContacts.map((c) => c.id) : [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        matchedContacts.length > 1
          ? 'I found more than one matching contact for that expense lookup.'
          : 'Looking up those expense details for you.',
    };
  }

  // 9. Natural Payment Phrasings ("Can you transfer 150 bucks to Dudh wala?", "Pay 400 to Ramesh")
  const hasPaySignal =
    /\b(?:pay|send|transfer|give|bhejo|bhej|de\s+do|dijiye|karna|karo|bucks?|rupees?|rs\.?|₹)\b/i.test(
      lower
    ) || context.currentConversationState === 'QR_SCANNED_AWAITING_AMOUNT';

  if (hasPaySignal) {
    const invalidAmountReason = detectInvalidPaymentAmount(cleaned);
    if (invalidAmountReason) {
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: null,
        disambiguationCandidates: [],
        amount: null,
        invalidAmountReason,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse:
          invalidAmountReason === 'NEGATIVE'
            ? 'Payment amount cannot be negative. Please say a valid positive amount greater than ₹0.'
            : 'Payment amount must be greater than ₹0. Please say a valid positive amount.',
      };
    }

    const parsedAmount = extractNaturalAmount(cleaned);
    const matchedContacts = findFuzzyContactsInUtterance(context.savedContacts, cleaned);
    const recipientName = extractRecipientFromPayment(cleaned) ?? null;
    const amount =
      parsedAmount ??
      (matchedContacts.length > 0 || recipientName
        ? context.pendingContext.pendingAmount ?? null
        : null);

    if (amount || matchedContacts.length > 0 || recipientName) {
      return {
        intent: 'INITIATE_PAYMENT',
        resolvedContactId: matchedContacts.length === 1 ? matchedContacts[0].id : null,
        disambiguationCandidates:
          matchedContacts.length > 1 ? matchedContacts.map((c) => c.id) : [],
        amount,
        recipientName,
        newNickname: null,
        newLimit: null,
        transactionCount: null,
        spokenResponse:
          matchedContacts.length > 1
            ? `Found ${matchedContacts.length} matching contacts.`
            : amount && matchedContacts.length === 0 && recipientName
              ? `I couldn't find ${recipientName} in your contacts. Who would you like to pay ₹${amount} to instead?`
              : amount
                ? `Preparing payment of ₹${amount}.`
                : recipientName
                  ? `How much would you like to pay ${recipientName}?`
                  : 'Opening payment flow.',
      };
    }
  }

  // 10. Scan QR / Live Camera
  if (isStartCameraCommand(lower)) {
    return {
      intent: 'SCAN_QR',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Starting live camera.',
    };
  }

  if (/\b(?:scan|qr|camera)\b/i.test(lower)) {
    return {
      intent: 'SCAN_QR',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse: 'Opening QR Scanner.',
    };
  }

  // 11. Delegate to legacy bilingual/Hindi classifier for Devanagari & remaining edge phrases
  const phaseMap =
    context.currentConversationState === 'AWAITING_PAYMENT_CONFIRMATION'
      ? 'AWAITING_CONFIRMATION'
      : context.currentConversationState === 'AWAITING_CONTACT_DISAMBIGUATION'
        ? 'DISAMBIGUATE_PAYMENT_CONTACT'
        : context.currentConversationState === 'PASSBOOK_OPEN'
          ? 'IDLE'
          : context.currentConversationState;

  const legacy = classifyIntent(context.userUtterance, phaseMap, {
    requireWakeWord: false,
    isSubViewOpen: context.currentConversationState !== 'IDLE',
  });

  if (legacy.accidentalPaymentBlocked) {
    return {
      intent: 'CASUAL_CHATTER',
      resolvedContactId: null,
      disambiguationCandidates: [],
      amount: null,
      newNickname: null,
      newLimit: null,
      transactionCount: null,
      spokenResponse:
        legacy.accidentalReason ??
        'Safety guard active: no payment started from casual speech.',
    };
  }

  const matchedForLegacy =
    legacy.recipientQuery || legacy.personQuery || legacy.targetContactQuery
      ? findFuzzyContactsInUtterance(
          context.savedContacts,
          legacy.recipientQuery ?? legacy.personQuery ?? legacy.targetContactQuery ?? ''
        )
      : [];

  return {
    intent: mapLegacyIntentToAiIntent(legacy.intent),
    resolvedContactId: matchedForLegacy.length === 1 ? matchedForLegacy[0].id : null,
    disambiguationCandidates:
      matchedForLegacy.length > 1 ? matchedForLegacy.map((c) => c.id) : [],
    amount: legacy.amount ?? null,
    invalidAmountReason: legacy.invalidAmountReason ?? null,
    recipientName: legacy.recipientQuery ?? null,
    newNickname: legacy.nickname ?? null,
    newLimit: legacy.guardianLimit ?? null,
    transactionCount: legacy.transactionCount ?? null,
    spokenResponse: legacy.conversationalReply ?? '',
  };
}

function buildGeminiSystemInstruction(context: AiNluRequestContext): string {
  return [
    'You are Chai, the bilingual (English, Hinglish, Hindi) conversational NLU router for ChaiPe, a voice-first UPI payment assistant.',
    'Analyze userUtterance alongside currentConversationState, pendingContext, walletAndLedgerSummary, and the savedContacts list below, and return ONLY strict JSON matching the responseSchema.',
    '',
    'Tone & Persona:',
    '- Speak like a calm, respectful, trustworthy Indian banking co-pilot.',
    '- Use clear, polite, concise English or natural Hinglish (1–2 short sentences max).',
    '- Never use jokes, slang, emojis, exclamation overload, dramatic filler, or robotic repetition.',
    '',
    `savedContacts = ${JSON.stringify(context.savedContacts)}`,
    '',
    'Rules:',
    '1. Match ANY spoken variation, joined or split words ("Dudhwala Bhaiya", "Dudhwala" -> "Dudh wala bhaiya"), phonetic Hinglish spellings ("Doodh wala" -> "Dudh wala bhaiya", "Sharma" -> "M/S SHARMA PROVISION STORES", "Vikas" <-> "Wikas"), or partial names directly to the exact matching contact "id" in resolvedContactId.',
    '2. NEVER emit DISAMBIGUATE_CONTACT if userUtterance uniquely matches one specific contact (by full name, exact alias, or exact handle — for example "Pay 400 to Ramesh Kumar" uniquely matches "Ramesh Kumar", NOT "Ramesh Venkat"). In that case return intent="INITIATE_PAYMENT" with resolvedContactId set directly to that exact contact "id". ONLY return intent="DISAMBIGUATE_CONTACT" with resolvedContactId=null and disambiguationCandidates populated when the spoken name is genuinely ambiguous across multiple contacts (e.g. "Pay 400 to Ramesh"), keeping spokenResponse ultra-short (e.g. "Which Ramesh: Ramesh Venkat or Ramesh Kumar?").',
    '3. If currentConversationState is "AWAITING_CONTACT_DISAMBIGUATION", resolve the user reply (including emphatic replies like "Ramesh Kumar", "Yes, it is Ramesh Kumar", "I already told you Ramesh Kumar", "second one", or 4-digit phone suffix) against pendingContext.candidateContacts, return intent="RESOLVE_DISAMBIGUATION", set resolvedContactId to that contact "id", and preserve pendingContext.pendingAmount in amount. NEVER confirm or execute a payment during disambiguation — always transition to confirmation first.',
    '4. If currentConversationState is "AWAITING_PAYMENT_AMOUNT", extract the numeric payment amount from userUtterance (supporting digits like "500" or "500 rupees" AND Hindi/Hinglish words like "paanch sau" -> 500, "teen sau" -> 300), return intent="INITIATE_PAYMENT", set resolvedContactId to pendingContext.pendingRecipient.id, and put the numeric value in amount.',
    '5. If pendingContext.pendingAmount is already set (including in "AWAITING_PAYMENT_RECIPIENT" or recipient-switch turns like "okay pay to Ramesh", "Ramesh", or "send it to Priya instead"), ALWAYS inherit pendingContext.pendingAmount in amount unless the user explicitly gives a new amount. Resolve the named contact against savedContacts (or return DISAMBIGUATE_CONTACT if multiple match); if the named contact is not in savedContacts, return intent="INITIATE_PAYMENT", resolvedContactId=null, recipientName=<spoken name>, and amount=pendingContext.pendingAmount.',
    '6. Use conversationHistory (last 6 turns) to resolve pronouns and follow-ups ("send it to...", "same amount", "instead").',
    '7. For RENAME_CONTACT (e.g. "Can you rename Dudhwala Bhaiya to Nandini?", "Rename Dudhwala to Nandini"), set resolvedContactId to the exact contact "id" and put ONLY the new nickname ("Nandini") in newNickname.',
    '8. If user mentions a future/hypothetical statement without paying right now ("Kal 500 dunga", "I will pay tomorrow") or small talk, return intent="CASUAL_CHATTER".',
    '9. For open-ended questions ("What can you do?", "Help me"), return intent="GENERAL_HELP" with a calm, helpful 1-2 sentence spokenResponse.',
    '10. Never invent contact IDs that do not exist in savedContacts.',
    '11. Always provide a clear, non-empty spokenResponse and NEVER repeat, quote, or echo the user utterance ("You said...", "I heard...") in spokenResponse.',
  ].join('\n');
}

async function extractGeminiHttpError(res: Response): Promise<{ status: number; message: string }> {
  const status = res.status;
  let detail = res.statusText || 'Request rejected';
  try {
    const errBody = (await res.json()) as {
      error?: { message?: string; status?: string };
    };
    if (errBody?.error?.message) {
      detail = errBody.error.message;
    }
  } catch {
    // Keep statusText if body isn't JSON
  }
  return { status, message: detail };
}

export async function testGeminiConnection(overrideKey?: string): Promise<{
  ok: boolean;
  status?: number;
  message: string;
}> {
  const apiKey = resolveGeminiApiKey(overrideKey);
  if (!apiKey) {
    return {
      ok: false,
      message: NO_GEMINI_KEY_MESSAGE,
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId = controller ? setTimeout(() => controller.abort(), 8000) : null;

  try {
    const endpoint = `${GEMINI_ENDPOINT_BASE}/${GEMINI_MODEL_ID}:generateContent?key=${encodeURIComponent(
      apiKey
    )}`;
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'Respond with JSON: {"ok": true}' }] }],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      }),
      signal: controller?.signal,
    });

    if (!res.ok) {
      const err = await extractGeminiHttpError(res);
      return {
        ok: false,
        status: err.status,
        message: `AI Error: ${err.status} ${err.message}`,
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    if (!data?.candidates?.length) {
      return {
        ok: false,
        status: res.status,
        message: `AI Error: ${res.status} Empty model response`,
      };
    }

    return {
      ok: true,
      status: res.status,
      message: 'AI: Gemini Active',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Network error';
    return {
      ok: false,
      message: `AI Error: Network ${msg}`,
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

export async function routeWithAiNlu(
  context: AiNluRequestContext,
  options: { apiKey?: string; timeoutMs?: number } = {}
): Promise<AiNluRoutingResult> {
  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (!apiKey) {
    return {
      result: routeWithLocalFuzzyFallback(context),
      source: 'local_fallback',
    };
  }

  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutMs = options.timeoutMs ?? 8000;
  const timeoutId = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;

  try {
    const endpoint = `${GEMINI_ENDPOINT_BASE}/${GEMINI_MODEL_ID}:generateContent?key=${encodeURIComponent(
      apiKey
    )}`;

    const payload = {
      systemInstruction: {
        parts: [{ text: buildGeminiSystemInstruction(context) }],
      },
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: JSON.stringify({
                userUtterance: context.userUtterance,
                currentConversationState: context.currentConversationState,
                conversationHistory: (context.conversationHistory ?? []).slice(-6),
                pendingContext: context.pendingContext,
                savedContacts: context.savedContacts,
                walletAndLedgerSummary: context.walletAndLedgerSummary,
              }),
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0.1,
        responseMimeType: 'application/json',
        responseSchema: GEMINI_NLU_RESPONSE_SCHEMA,
      },
    };

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller?.signal,
    });

    if (!res.ok) {
      const err = await extractGeminiHttpError(res);
      return {
        result: routeWithLocalFuzzyFallback(context),
        source: 'local_fallback',
        httpStatus: err.status,
        error: `AI Error: ${err.status} ${err.message}`,
      };
    }

    const data = (await res.json()) as {
      candidates?: Array<{
        content?: { parts?: Array<{ text?: string }> };
      }>;
    };
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
    if (!rawText) {
      return {
        result: routeWithLocalFuzzyFallback(context),
        source: 'local_fallback',
        httpStatus: res.status,
        error: `AI Error: ${res.status} Empty model response`,
      };
    }

    const parsed = JSON.parse(rawText);
    return {
      result: normalizeAiNluResponse(parsed),
      source: 'gemini',
      httpStatus: res.status,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Gemini request failed';
    return {
      result: routeWithLocalFuzzyFallback(context),
      source: 'local_fallback',
      error: `AI Error: Network ${message}`,
    };
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

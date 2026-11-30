import { ExpenseQueryKind, IntentResult, TransactionPhase } from '../types';

const DEVANAGARI_DIGITS = '०१२३४५६७८९';

export function normalizeDigitsAndPunctuation(input: string): string {
  return input
    .replace(/[०-९]/g, (d) => String(DEVANAGARI_DIGITS.indexOf(d)))
    .replace(/[।|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeConversationalText(input: string): string {
  return normalizeDigitsAndPunctuation(input)
    .replace(/\bu\b/gi, 'you')
    .replace(/\bur\b/gi, 'your')
    .replace(/\br\b/gi, 'are')
    .replace(/\b(?:plz|pls)\b/gi, 'please')
    .replace(/\b(?:acc|acct)\b/gi, 'account')
    .replace(/\bbal\b/gi, 'balance')
    .replace(/\bamt\b/gi, 'amount')
    .replace(/\btxns?\b/gi, 'transactions')
    .replace(/\s+/g, ' ')
    .trim();
}

const FUTURE_OR_CASUAL_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern:
      /(?:^|\s)(kal|parso|tomorrow|next\s+week|baad\s+mein|later|agale\s+mahine|कल|परसों|बाद\s+में|अगले\s+हफ्ते|अगले\s+महीने)(?=\s|$|[,.?!])/i,
    reason: 'Detected a future time reference (e.g. "kal" / "कल" / "tomorrow").',
  },
  {
    pattern:
      /(?:^|\s)(dunga|doonga|dungi|de\s+dunga|bhejunga|bhejoonga|denge|bhejenge|will\s+pay|will\s+send|going\s+to\s+pay|दूंगा|दूँगा|दूंगी|दे\s+दूंगा|भेजूंगा|भेजूँगा|देंगे|भेजेंगे)(?=\s|$|[,.?!])/i,
    reason: 'Detected future-tense phrasing rather than an immediate payment command.',
  },
  {
    pattern:
      /(?:^|\s)(dene\s+hain|dena\s+hai|dene\s+the|lene\s+hain|udhar|bakaya|owe|borrowed|देने\s+हैं|देना\s+है|देने\s+थे|लेने\s+हैं|उधार|बकाया)(?=\s|$|[,.?!])/i,
    reason: 'Detected casual mention of money owed rather than an explicit payment instruction.',
  },
  {
    pattern: /(?:^|\s)(agar|if\s+i\s+pay|maybe|shayad|soch\s+raha|might\s+(?:pay|send|transfer)|could\s+(?:pay|send|transfer)|planning\s+to\s+(?:pay|send)|अगर|शायद)(?=\s|$|[,.?!])/i,
    reason: 'Detected hypothetical phrasing rather than an explicit payment instruction.',
  },
];

const IMMEDIATE_PAYMENT_VERBS =
  /(?:pay|send|transfer|bhejo|bhej\s+do|bhej\s+de|pay\s+karo|kar\s+do|de\s+do|abhi\s+bhejo|abhi\s+pay|भेजो|भेज\s+दो|भेज\s+दे|पे\s+करो|पेमेंट\s+करो|ट्रांसफर\s+करो|दे\s+दो|अभी\s+भेजो)/i;

const FILLER_WORDS_RE =
  /\b(?:please|right\s+now|immediately|quickly|now|bro|bhai|yaar|dost|for\s+me|thanks|thank\s+you|just|kindly|जी|प्लीज)\b/gi;

function extractGreetingAndSmallTalk(text: string): {
  greetingPrefix?: string;
  smallTalkReply?: string;
  strippedText: string;
} {
  let working = text.trim();
  let greetingPrefix: string | undefined;
  let smallTalkReply: string | undefined;

  const wellbeingLeadRe =
    /^(?:(?:hey|hi|hello|yo|namaste|namaskar|namaskaar|good\s+(?:morning|afternoon|evening)|नमस्ते|हेलो|हाय)(?:\s+(?:there|bro|bhai|yaar|dost|friend|sir|ma'am|madam|chai|buddy|mate))*\b[,\s.!?]*)?(?:how\s+are\s+you(?:\s+doing)?(?:\s+today)?|how\s+is\s+it\s+going|how's\s+it\s+going|how\s+you\s+doing(?:\s+today)?|how\s+do\s+you\s+do|what's\s+up|whats\s+up|wassup|kaise\s+ho|kaise\s+hain|kya\s+haal(?:\s+hai)?|sab\s+theek(?:\s+hai)?|कैसे\s+हो|कैसे\s+हैं|क्या\s+हाल(?:\s+है)?)\b[,\s.!?]*/i;

  if (wellbeingLeadRe.test(working)) {
    greetingPrefix = "I'm doing well, thanks for asking.";
    working = working.replace(wellbeingLeadRe, '').trim();
    smallTalkReply =
      "I'm doing well, thanks for asking. I'm Chai, here to help you check your balance, scan a QR code, or send a payment.";
  } else {
    const simpleGreetingRe =
      /^(?:hey|hi|hello|yo|namaste|namaskar|namaskaar|good\s+(?:morning|afternoon|evening)|नमस्ते|नमस्कार|हेलो|हाय)(?:\s+(?:there|bro|bhai|yaar|dost|friend|sir|ma'am|madam|chai|buddy|mate))*\b[,\s.!?]*/i;
    const match = working.match(simpleGreetingRe);
    if (match) {
      const isNamaste = /namaste|namaskar|नमस्ते|नमस्कार/i.test(match[0]);
      greetingPrefix = isNamaste ? 'Namaste.' : 'Hello.';
      working = working.replace(simpleGreetingRe, '').trim();
      smallTalkReply = `${greetingPrefix} I'm Chai. How can I help you today?`;
    }
  }

  const thanksLeadRe =
    /^(?:thank\s+you|thanks|thx|shukriya|dhanyawad|धन्यवाद|शुक्रिया)(?:\s+(?:so\s+much|very\s+much|a\s+lot|bro|bhai|yaar|dost|chai|friend))*\b[,\s.!?]*/i;
  if (thanksLeadRe.test(working)) {
    working = working.replace(thanksLeadRe, '').trim();
    greetingPrefix = greetingPrefix ? `${greetingPrefix} You're welcome.` : "You're welcome.";
    smallTalkReply =
      "You're welcome. Let me know whenever you need to check your balance, scan a QR code, or make a payment.";
  }

  // Strip trailing/standalone filler conjunctions after greeting/thanks removal (e.g. "and can you...")
  working = working.replace(/^(?:and|so|now|aur|toh|अच्छा|और)\s+/i, '').trim();

  if (
    /^(?:who\s+are\s+you|what\s+are\s+you|what(?:'s|\s+is)\s+your\s+name|tum\s+kaun\s+ho|aap\s+kaun\s+ho|तुम\s+कौन\s+हो|आप\s+कौन\s+हैं)[?!.\s]*$/i.test(
      working || text
    )
  ) {
    smallTalkReply =
      "I'm Chai, your voice-first accessible payment assistant for ChaiPe. I can check your balance, scan QR codes, track your expenses, and protect payments with Family Guardian co-sign.";
    working = '';
  }

  return {
    greetingPrefix,
    smallTalkReply,
    strippedText: working,
  };
}

export function stripNumericCommas(text: string): string {
  return text.replace(/(\d),(?=\d)/g, '$1');
}

export function detectInvalidPaymentAmount(text: string): 'NEGATIVE' | 'ZERO' | undefined {
  const normalized = stripNumericCommas(normalizeDigitsAndPunctuation(text));
  if (
    /(?:^|\s)(?:minus|negative)\s+(?:₹|rs\.?|rupees?|rupaye|inr|bucks?)?\s*\d+(?:\.\d{1,2})?/i.test(
      normalized
    ) ||
    /(?:^|\s)-(?:\s)*(?:₹|rs\.?|rupees?|rupaye|inr|bucks?)?\s*\d+(?:\.\d{1,2})?/i.test(
      normalized
    ) ||
    /(?:₹|rs\.?|rupees?|rupaye|inr|bucks?)\s*(?:minus|-)\s*\d+(?:\.\d{1,2})?/i.test(normalized)
  ) {
    return 'NEGATIVE';
  }
  if (
    /(?:₹|rs\.?|rupees?|rupaye|inr|bucks?)\s*0+(?:\.0+)?\b/i.test(normalized) ||
    /\b0+(?:\.0+)?\s*(?:₹|rs\.?|rupees?|rupaye|inr|bucks?|only)\b/i.test(normalized) ||
    /(?:pay|send|transfer|bhejo|de\s+do|dijiye|karo)\s+(?:to\s+)?0+(?:\.0+)?(?=\s|$|[,.?!])/i.test(
      normalized
    ) ||
    /^\s*0+(?:\.0+)?\s*$/i.test(normalized)
  ) {
    return 'ZERO';
  }
  return undefined;
}

const SPOKEN_UNIT_MAP: Record<string, number> = {
  one: 1, ek: 1, एक: 1,
  two: 2, do: 2, दो: 2,
  three: 3, teen: 3, तीन: 3,
  four: 4, char: 4, chaar: 4, चार: 4,
  five: 5, paanch: 5, panch: 5, पांच: 5, पाँच: 5,
  six: 6, che: 6, chhah: 6, छह: 6,
  seven: 7, saat: 7, सात: 7,
  eight: 8, aath: 8, आठ: 8,
  nine: 9, nau: 9, नौ: 9,
  ten: 10, das: 10, दस: 10,
  fifteen: 15, pandrah: 15,
  twenty: 20, bees: 20, बीस: 20,
  twentyfive: 25, pachchis: 25,
  thirty: 30, tees: 30, तीस: 30,
  forty: 40, chalis: 40, chaalis: 40, चालीस: 40,
  fifty: 50, pachaas: 50, pachas: 50, पचास: 50,
  sixty: 60, saath: 60, sath: 60, साठ: 60,
  seventy: 70, sattar: 70, सत्तर: 70,
  eighty: 80, assi: 80, अस्सी: 80,
  ninety: 90, nabbe: 90, नब्बे: 90,
};

const SPOKEN_MULTIPLIER_MAP: Record<string, number> = {
  hundred: 100, sau: 100, so: 100, सौ: 100,
  thousand: 1000, hazaar: 1000, hajar: 1000, हजार: 1000, हज़ार: 1000,
};

export function parseSpokenIndianNumber(text: string): number | undefined {
  const tokens = normalizeDigitsAndPunctuation(text)
    .toLowerCase()
    .replace(/[₹,.?!]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length === 0) return undefined;

  let total = 0;
  let current = 0;
  let sawNumberWord = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === 'and' || tok === 'aur' || tok === 'rupees' || tok === 'rupaye' || tok === 'rs' || tok === 'only') {
      continue;
    }
    const twoWord = i + 1 < tokens.length ? `${tok}${tokens[i + 1]}` : '';
    if (twoWord && SPOKEN_UNIT_MAP[twoWord] !== undefined) {
      current += SPOKEN_UNIT_MAP[twoWord];
      sawNumberWord = true;
      i += 1;
      continue;
    }
    if (SPOKEN_UNIT_MAP[tok] !== undefined) {
      current += SPOKEN_UNIT_MAP[tok];
      sawNumberWord = true;
      continue;
    }
    if (SPOKEN_MULTIPLIER_MAP[tok] !== undefined) {
      const mult = SPOKEN_MULTIPLIER_MAP[tok];
      const base = current > 0 ? current : 1;
      if (mult === 1000) {
        total += base * mult;
        current = 0;
      } else {
        current = base * mult;
      }
      sawNumberWord = true;
      continue;
    }
    if (/^\d+$/.test(tok)) {
      current += Number(tok);
      sawNumberWord = true;
      continue;
    }
    // Reset only if we already accumulated something? Keep scanning surrounding words ("pay paanch sau rupees")
    if (sawNumberWord && current > 0 && multPendingCheck(tokens, i)) {
      continue;
    }
  }

  const value = total + current;
  return sawNumberWord && Number.isFinite(value) && value > 0 && value <= 10_000_000
    ? Math.round(value * 100) / 100
    : undefined;
}

function multPendingCheck(tokens: string[], idx: number): boolean {
  const next = tokens[idx + 1];
  return Boolean(next && SPOKEN_MULTIPLIER_MAP[next] !== undefined);
}

function extractAmount(text: string): number | undefined {
  const normalized = stripNumericCommas(normalizeDigitsAndPunctuation(text));
  if (detectInvalidPaymentAmount(normalized)) {
    return undefined;
  }
  const patterns = [
    /(?:₹|rs\.?|rupees?|rupaye|inr|रुपये|रुपए|रु\.?)\s*(\d+(?:\.\d{1,2})?)/i,
    /(\d+(?:\.\d{1,2})?)\s*(?:₹|rs\.?|rupees?|rupaye|inr|रुपये|रुपए|रु\.?)/i,
    /\b(\d+(?:\.\d{1,2})?)\b/,
  ];
  for (const re of patterns) {
    const m = normalized.match(re);
    if (m && m[1]) {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0 && val <= 10_000_000) {
        return Math.round(val * 100) / 100;
      }
    }
  }
  return parseSpokenIndianNumber(normalized);
}

function cleanNickname(raw: string): string {
  return raw
    .replace(/["'“”?!.]/g, '')
    .replace(
      /(?:naam\s+se\s+save\s+karo|save\s+karo|kar\s+do|नाम\s+से\s+सेव\s+करो|सेव\s+करो)/gi,
      ''
    )
    .replace(FILLER_WORDS_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractNickname(text: string): string | undefined {
  const patterns = [
    /(?:save\s+(?:this|it|this\s+shop|this\s+contact|this\s+merchant)\s+as|save\s+as|rename\s+(?:last\s+contact|this|it)\s+to|rename\s+to|call\s+(?:this|it)(?:\s+(?:contact|shop))?|naam\s+rakho|नाम\s+रखो)\s+(.+)$/i,
    /(?:isse|ise|isey|is\s+contact\s+ko|इसे|इसको)\s+(.+?)\s+(?:naam\s+se\s+save\s+karo|save\s+karo|naam\s+do|नाम\s+से\s+सेव\s+करो|सेव\s+करो)$/i,
    /(?:save)\s+(.+?)\s+(?:as\s+nickname)$/i,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const cleaned = cleanNickname(m[1]);
      if (cleaned.length >= 2) return cleaned;
    }
  }
  return undefined;
}

function extractTargetedRename(text: string): {
  targetContactQuery: string;
  nickname: string;
} | null {
  const patterns = [
    /(?:change|rename|update|edit)\s+(?:contact\s+|merchant\s+)?(?!this\b|it\b|last\s+contact\b|this\s+contact\b|this\s+shop\b|this\s+merchant\b)(.+?)(?:'s\s+name|\s+name)?\s+(?:to|as|into)\s+(.+)$/i,
    /^(.+?)\s+(?:ka\s+naam|ko)\s+(.+?)\s+(?:rakho|rakh\s+do|naam\s+se\s+save\s+karo|kar\s+do|रखो|सेव\s+करो)$/i,
  ];

  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1] && m[2]) {
      const target = m[1]
        .replace(/^(?:contact|merchant|shop|the|my)\s+/i, '')
        .replace(/(?:'s|\s+name)$/i, '')
        .replace(/["'“”?!.]/g, '')
        .trim();
      const nickname = cleanNickname(m[2]);
      const looksLikeSettingOrAmount =
        /\b(?:limit|threshold|cap|guardian|speed|voice|language|mode|settings?)\b/i.test(target) ||
        /^\d+(?:\.\d+)?(?:\s*(?:rs|rupees?|rupaye|inr))?$/i.test(nickname);
      if (!looksLikeSettingOrAmount && target.length >= 2 && nickname.length >= 2) {
        return { targetContactQuery: target, nickname };
      }
    }
  }
  return null;
}

function detectCloseTarget(
  text: string
): 'passbook' | 'qr' | 'guardian' | 'contacts' | 'settings' | 'any' {
  if (/passbook|history|ledger|पासबुक|हिस्ट्री/i.test(text)) return 'passbook';
  if (/scanner|\bqr\b|camera|स्कैनर|क्यूआर/i.test(text)) return 'qr';
  if (/guardian|simulator|गार्डियन/i.test(text)) return 'guardian';
  if (/contacts|apni\s+dukaan|dukaan|कॉन्टैक्ट/i.test(text)) return 'contacts';
  if (/settings|सेटिंग/i.test(text)) return 'settings';
  return 'any';
}

function extractTransactionReadCount(text: string): number {
  const normalized = normalizeDigitsAndPunctuation(text);
  const m = normalized.match(/\b(\d{1,2})\b/);
  if (m && m[1]) {
    const num = Number(m[1]);
    if (Number.isFinite(num) && num >= 1 && num <= 20) {
      return num;
    }
  }
  return 5;
}

function cleanRecipientCandidate(raw: string): string {
  return raw
    .replace(
      /\b(\d+(?:\.\d{1,2})?|₹|rs\.?|rupees?|rupaye|inr|abhi|now|please|plz|right\s+now|immediately|quickly|bro|bhai|yaar|dost|for\s+me|thanks|thank\s+you|instead|rather|ok|okay|alright|sure|रुपये|रुपए|रु|भेजो|दो)\b/gi,
      ''
    )
    .replace(/[,.?!]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractRecipientFromPayment(text: string): string | undefined {
  const toMatch = text.match(/(?:\bto\b|\bko\b|को)\s+([^\d₹,.]{2,50})$/i);
  if (toMatch && toMatch[1]) {
    const candidate = cleanRecipientCandidate(toMatch[1]);
    if (candidate.length >= 2) return candidate;
  }

  const koBeforeMatch = text.match(/^([^\d₹,.]{2,40}?)\s+(?:\bko\b|को)\s+/i);
  if (koBeforeMatch && koBeforeMatch[1]) {
    const candidate = cleanRecipientCandidate(
      koBeforeMatch[1].replace(/\b(abhi|mujhe|can\s+you|could\s+you|अभी|मुझे)\b/gi, '')
    );
    if (candidate.length >= 2) return candidate;
  }

  // e.g. "pay dudh wala bhaiya 60 rupees"
  const verbRecipientAmountMatch = text.match(
    /(?:pay|send|transfer|bhejo|भेजो)\s+([a-zA-Z\u0900-\u097F\s]{2,40}?)\s+(?:₹|rs\.?|rupees?|rupaye|inr)?\s*-?\d+/i
  );
  if (verbRecipientAmountMatch && verbRecipientAmountMatch[1]) {
    const candidate = cleanRecipientCandidate(verbRecipientAmountMatch[1]);
    if (
      candidate.length >= 2 &&
      !/^(?:around|about|only|just|minus|negative)$/i.test(candidate)
    ) {
      return candidate;
    }
  }

  // e.g. "Pay Priya" (no amount and no "to")
  const bareVerbRecipientMatch = text.match(
    /(?:pay|send|transfer|bhejo|भेजो)\s+(?:to\s+)?([a-zA-Z\u0900-\u097F\s]{2,40})$/i
  );
  if (bareVerbRecipientMatch && bareVerbRecipientMatch[1]) {
    const candidate = cleanRecipientCandidate(bareVerbRecipientMatch[1]);
    if (
      candidate.length >= 2 &&
      !/^(?:me|it|this|that|now|qr|code|qr\s+code|money|cash|payment|confirm|later|tomorrow|someone)$/i.test(
        candidate
      )
    ) {
      return candidate;
    }
  }

  return undefined;
}

function detectExpenseQuery(text: string): {
  kind: ExpenseQueryKind;
  category?: string;
} {
  const lower = text.toLowerCase();
  if (/(?:\baaj\b|\btoday\b|this\s+morning|आज)/i.test(lower)) {
    return { kind: 'TODAY' };
  }
  if (/(?:\bhafta\b|\bhafte\b|\bweek\b|\bweekly\b|7\s*days|हफ्ते|हफ्ता|सप्ताह)/i.test(lower)) {
    return { kind: 'WEEK' };
  }
  if (
    /(?:sabse\s+bada|sabse\s+zyada|sabse\s+mehenga|highest|biggest|largest|most\s+expensive|\bmax\b|maximum|सबसे\s+बड़ा|सबसे\s+ज्यादा)/i.test(
      lower
    )
  ) {
    return { kind: 'HIGHEST' };
  }
  const categoryMap: Array<{ regex: RegExp; category: string }> = [
    { regex: /(?:grocer(?:y|ies)|kirana|sabzi|ration|किराना|सब्जी|राशन)/i, category: 'Grocery' },
    { regex: /(?:dairy|milk|dudh|doodh|दूध|डेयरी)/i, category: 'Dairy & Milk' },
    { regex: /(?:auto|cab|transport|travel|rickshaw|ऑटो|रिक्शा)/i, category: 'Transport' },
    {
      regex: /(?:medical|medicines?|pharmacy|health|dawai|दवाई|मेडिकल)/i,
      category: 'Health & Pharmacy',
    },
    { regex: /(?:bills?|electricity|utilities|bijli|bescom|बिजली|बिल)/i, category: 'Utilities' },
  ];
  for (const entry of categoryMap) {
    if (entry.regex.test(lower)) {
      return { kind: 'CATEGORY', category: entry.category };
    }
  }
  return { kind: 'SUMMARY' };
}

function isBalanceQuery(text: string, hasImmediatePaymentWithAmount: boolean): boolean {
  if (hasImmediatePaymentWithAmount) return false;

  // Direct English / Hinglish / Hindi balance triggers
  if (
    /(?:check\s+balance|my\s+balance|wallet\s+balance|account\s+balance|current\s+balance|available\s+balance|mera\s+balance|kitne\s+paise|kitna\s+paisa|kitna\s+balance|balance\s+bata|khata\s+check|^balance$|बैलेंस|कितने\s+पैसे|कितना\s+पैसा|खाता\s+चेक)/i.test(
      text
    )
  ) {
    return true;
  }

  // Conversational English / Hinglish / Hindi phrasing with words between verb and target
  if (
    /(?:check|show|tell|see|get|find|know|what(?:'s|\s+is)|how\s+much|go\s+to\s+(?:my\s+)?(?:account|wallet)).*\b(?:balance|funds)\b/i.test(
      text
    ) ||
    /\b(?:balance)\b.*(?:check|tell|show|right\s+now|currently|please|account|wallet)/i.test(
      text
    ) ||
    /(?:how\s+much\s+(?:money|cash|amount)|what(?:'s|\s+is)\s+left).*\b(?:account|wallet|have|left|remaining|available)\b/i.test(
      text
    ) ||
    /(?:what(?:'s|\s+is)\s+(?:in\s+)?my\s+(?:account|wallet)|(?:check|show)\s+(?:my\s+)?(?:account|wallet)(?:\s+balance)?)/i.test(
      text
    ) ||
    /(?:mere|mera|apne|khate|account|wallet).*(?:kitna|kitne)\s+(?:paisa|paise|rupaye|balance|amount|bacha|bache)/i.test(
      text
    ) ||
    /(?:kitna|kitne)\s+(?:paisa|paise|rupaye|rupaya)\s+(?:hai|hain|bacha|bache|padha|rakha)/i.test(
      text
    )
  ) {
    return true;
  }

  return false;
}

export function isStartCameraCommand(text: string): boolean {
  const lower = text.toLowerCase().trim();
  return (
    /(?:open\s+(?:the\s+|my\s+)?(?:live\s+)?camera|start\s+(?:the\s+|my\s+)?(?:live\s+)?camera|turn\s+on\s+(?:the\s+)?camera|camera\s+on|scan\s+live|live\s+camera|camera\s+(?:kholo|chalu\s+karo)|कैमरा\s+(?:खोलो|चालू\s+करो))/i.test(
      lower
    )
  );
}

export function isStopCameraCommand(text: string): boolean {
  const lower = text.toLowerCase().trim();
  return (
    /(?:close\s+(?:the\s+)?(?:live\s+)?camera|stop\s+(?:the\s+)?(?:live\s+)?camera|turn\s+off\s+(?:the\s+)?camera|camera\s+off|camera\s+band\s+karo|कैमरा\s+बंद\s+करो)/i.test(
      lower
    )
  );
}

function isScanQrQuery(text: string): boolean {
  return (
    isStartCameraCommand(text) ||
    /(?:scan\s+(?:a\s+|the\s+|this\s+)?(?:qr|code|shop|merchant)|scan\s+qr|scan\s+code|qr\s+scan|qr\s+kholo|open\s+scanner|^scan$|स्कैन|क्यूआर|कोड\s+स्कैन)/i.test(
      text
    ) ||
    /(?:open|start|launch|turn\s+on|use|kholo|chalu\s+karo).*\b(?:qr|scanner|camera)\b/i.test(
      text
    ) ||
    /\b(?:qr|scanner|camera)\b.*(?:scan|open|kholo|dikhao|chalu)/i.test(text)
  );
}

const GENERIC_EXPENSE_TARGET_RE =
  /^(?:grocer(?:y|ies)|kirana|sabzi|ration|dairy|milk|dudh|doodh|auto|cab|transport|travel|rickshaw|medical|medicines?|pharmacy|health|dawai|bills?|electricity|utilities|bijli|today|aaj|yesterday|week|weekly|month|monthly|total|all|everything|anyone|someone|somebody|anything|money|cash|my\s+account|my\s+wallet|किराना|सब्जी|दूध|डेयरी|दवाई|बिजली|बिल|आज)$/i;

function extractPersonExpenseQuery(text: string): string | undefined {
  const cleanedInput = text.replace(/[?!.]+$/g, '').trim();
  const patterns = [
    /(?:how\s+much|what)\s+(?:did\s+i|have\s+i|i)\s+(?:pay|paid|send|sent|give|given|transfer(?:red)?)(?:\s+(?:to|for))?\s+([a-zA-Z\u0900-\u097F\s.]{2,50})$/i,
    /(?:how\s+much|what)\s+(?:did\s+i|have\s+i|i)\s+(?:spend|spent)\s+(?:on|for|at|with)\s+([a-zA-Z\u0900-\u097F\s.]{2,50})$/i,
    /(?:total\s+(?:paid|sent|payments?|amount)|payments?\s+(?:made\s+)?(?:to|for)|paid\s+to|sent\s+to)\s+([a-zA-Z\u0900-\u097F\s.]{2,50})$/i,
    /(?:did\s+i\s+pay|have\s+i\s+paid)\s+([a-zA-Z\u0900-\u097F\s.]{2,50})$/i,
    /^([a-zA-Z\u0900-\u097F\s.]{2,40}?)\s+(?:ko|को)\s+(?:kitne|kitna|कितने|कितना)?\s*(?:paise|paisa|rupaye|rupaya|amount|पैसे|रुपये)?\s*(?:diye|diya|bheje|bheja|pay\s+kiye|paid|kharch\s+kiye|दिए|दिया|भेजे|भेजा)/i,
    /(?:kitne|kitna|कितने|कितना)\s+(?:paise|rupaye|पैसे|रुपये)\s+([a-zA-Z\u0900-\u097F\s.]{2,40}?)\s+(?:ko|को)\s+(?:diye|diya|bheje|bheja|दिए|दिया|भेजे|भेजा)/i,
  ];

  for (const re of patterns) {
    const m = cleanedInput.match(re);
    if (m && m[1]) {
      const candidate = m[1]
        .replace(
          /\b(?:so\s+far|till\s+now|in\s+total|overall|abhi\s+tak|this\s+week|today|recently|please|bhai|bro)\b/gi,
          ''
        )
        .replace(/^(?:to|for|at)\s+/i, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (candidate.length >= 2 && !GENERIC_EXPENSE_TARGET_RE.test(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function isExpenseQuery(text: string): boolean {
  return (
    /(?:kharcha|kharch|expense|expenses|spending|spent|hisab|hisaab|ledger|history|transactions|recent\s+payments|past\s+payments|aaj\s+kitna|is\s+hafte|sabse\s+bada|sabse\s+zyada|sabse\s+mehenga|खर्चा|खर्च|आज\s+कितना|इस\s+हफ्ते|सबसे\s+बड़ा|हिसाब)/i.test(
      text
    ) ||
    /(?:how\s+much|what)\s+(?:did\s+i|have\s+i|i)\s+(?:spend|spent|pay|paid)/i.test(text) ||
    /(?:where\s+did\s+my\s+money\s+go|kitna\s+(?:kharch|gaya|udaya))/i.test(text)
  );
}

const SUNO_CHAI_WAKE_RE =
  /(?:^|\s)(?:(?:ki\s+)?suno\s+(?:chai|chay|chaie)|(?:hey|hi|ok|okay)\s+(?:chai|chay|chaie)|सुनो\s*(?:चाय|चाइ))(?=\s|$|[,.?!])/i;
const STANDALONE_CHAI_WAKE_RE =
  /(?:^|\s)(?:(?:chai|chay|chaie)(?!pe\b)(?!\s+(?:tapri|wala|stall|shop|dukaan))|pepo|चाय(?!\s*पे))(?=\s|$|[,.?!])/i;

const LEADING_POLITE_FILLER_RE =
  /^(?:[,:\-\s]+|(?:ki|can\s+you|could\s+you|would\s+you|will\s+you|please|plz|kindly|just|जी|प्लीज)(?=\s|$|[,.?!]))+/i;

export function stripLeadingPoliteFillers(text: string): string {
  let out = text.trim();
  let prev = '';
  while (out !== prev) {
    prev = out;
    out = out.replace(LEADING_POLITE_FILLER_RE, '').trim();
  }
  return out;
}

export function containsChaiWakeWord(text: string): boolean {
  const normalized = normalizeDigitsAndPunctuation(text);
  return SUNO_CHAI_WAKE_RE.test(normalized) || STANDALONE_CHAI_WAKE_RE.test(normalized);
}

export function stripWakeWord(text: string): {
  hadWakeWord: boolean;
  remainder: string;
  beforeWakeWord: string;
} {
  const trimmed = normalizeDigitsAndPunctuation(text);
  const match =
    SUNO_CHAI_WAKE_RE.exec(trimmed) || STANDALONE_CHAI_WAKE_RE.exec(trimmed);
  if (match && match.index !== undefined) {
    const before = trimmed
      .slice(0, match.index)
      .replace(/[,:\-\s]+$/g, '')
      .trim();
    const after = stripLeadingPoliteFillers(
      trimmed
        .slice(match.index + match[0].length)
        .replace(/^[,:\-\s]+/g, '')
        .trim()
    );
    return {
      hadWakeWord: true,
      remainder: after,
      beforeWakeWord: before,
    };
  }
  return { hadWakeWord: false, remainder: stripLeadingPoliteFillers(trimmed), beforeWakeWord: '' };
}

export function stripWakeWordsAndPoliteFillers(text: string): string {
  const { hadWakeWord, remainder, beforeWakeWord } = stripWakeWord(text);
  if (hadWakeWord) {
    const cleaned = remainder || beforeWakeWord;
    return stripLeadingPoliteFillers(cleaned).replace(/[?!.]+$/g, '').trim();
  }
  return stripLeadingPoliteFillers(normalizeDigitsAndPunctuation(text))
    .replace(/[?!.]+$/g, '')
    .trim();
}

const ACTIONABLE_BEFORE_WAKE_INTENTS = new Set([
  'SCAN_QR',
  'CHECK_BALANCE',
  'VIEW_EXPENSES',
  'QUERY_PERSON_EXPENSES',
  'OPEN_PASSBOOK',
  'READ_TRANSACTIONS',
  'STOP_READING',
  'CLOSE_VIEW',
  'INITIATE_PAYMENT',
  'CONFIRM_PAYMENT',
  'CANCEL_PAYMENT',
  'RENAME_CONTACT',
  'SET_GUARDIAN_LIMIT',
  'REPEAT_LAST',
  'STOP_LISTENING',
  'HELP',
]);

function classifyNormalizedCommand(
  baseText: string,
  rawText: string,
  currentPhase: TransactionPhase,
  options?: ClassifyIntentOptions
): IntentResult {
  const preStripped = stripLeadingPoliteFillers(normalizeConversationalText(baseText));
  const effectiveBase = preStripped || normalizeConversationalText(baseText);
  const normalizedFull = effectiveBase.toLowerCase();

  const { greetingPrefix, smallTalkReply, strippedText } = extractGreetingAndSmallTalk(effectiveBase);
  const commandText = stripLeadingPoliteFillers(strippedText || effectiveBase);
  const normalized = commandText.toLowerCase().trim();

  // Ignore empty or punctuation-only noisy recognition output
  if (normalized.replace(/[^a-z0-9\u0900-\u097F]/gi, '').length < 2) {
    return {
      intent: 'UNKNOWN',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      confidence: 0,
    };
  }

  // 1. Stop listening / go to sleep / bye Chai
  if (
    /(?:stop\s+listening|stop\s+(?:the\s+)?mic(?:rophone)?|turn\s+off\s+(?:the\s+)?mic(?:rophone)?|mic\s+band\s+karo|band\s+karo\s+mic|go\s+to\s+sleep|sleep\s+mode|go\s+dormant|chup\s+ho\s+jao|so\s+jao|माइक\s+बंद|सुनना\s+बंद|चुप\s+हो\s+जाओ|सो\s+जाओ)/i.test(
      normalized
    ) ||
    /^(?:(?:good\s*)?bye|sleep)[.!?\s]*$/i.test(normalized)
  ) {
    return {
      intent: 'STOP_LISTENING',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      confidence: 0.97,
    };
  }

  // 1b. Stop reading Passbook transactions aloud
  if (
    /(?:stop\s+reading|reading\s+band\s+karo|padhna\s+band\s+karo|पढ़ना\s+बंद\s+करो)/i.test(
      normalized
    ) ||
    (options?.isReadingTransactions &&
      /^(?:stop|ruko|bas|bas\s+karo|रुको|बस)$/i.test(normalized))
  ) {
    return {
      intent: 'STOP_READING',
      rawText,
      normalizedText: normalizedFull,
      confidence: 0.97,
    };
  }

  // 1c. Universal Close / Stop Camera / Back to Home
  if (isStopCameraCommand(normalized)) {
    return {
      intent: 'CLOSE_VIEW',
      rawText,
      normalizedText: normalizedFull,
      closeTarget: 'qr',
      cameraAction: 'stop',
      greetingPrefix,
      confidence: 0.96,
    };
  }

  if (
    /^(?:close(?:\s+(?:the\s+|my\s+)?(?:this|window|screen|drawer|modal|view|passbook|history|qr\s*scanner|scanner|qr|guardian(?:\s+simulator)?|contacts|apni\s+dukaan|settings))?|go\s+back|back\s+to\s+home|main\s+screen\s+pe\s+jao|home\s+screen(?:\s+pe\s+jao)?|home\s+pe\s+jao|wapas\s+jao|वापस\s+जाओ|मेन\s+स्क्रीन\s+पर\s+जाओ)$/i.test(
      normalized
    ) ||
    /(?:close\s+(?:the\s+|my\s+)?(?:passbook|history|qr\s*scanner|scanner|qr|guardian(?:\s+simulator)?|contacts|settings)|(?:passbook|scanner|guardian|contacts|settings)\s+band\s+karo|पासबुक\s+बंद\s+करो)/i.test(
      normalized
    ) ||
    ((options?.isSubViewOpen || currentPhase === 'IDLE') &&
      /^(?:band\s+karo|बंद\s+करो)$/i.test(normalized))
  ) {
    return {
      intent: 'CLOSE_VIEW',
      rawText,
      normalizedText: normalizedFull,
      closeTarget: detectCloseTarget(normalized),
      greetingPrefix,
      confidence: 0.96,
    };
  }

  // 2. Repeat last
  if (
    /(?:\brepeat\b|repeat\s+last|phir\s+se\s+bolo|dobara\s+bolo|say\s+that\s+again|what\s+did\s+you\s+say|kya\s+bola|दोहराओ|फिर\s+से\s+बोलो|दोबारा\s+बोलो|रिपीट|क्या\s+बोला)/i.test(
      normalized
    )
  ) {
    return {
      intent: 'REPEAT_LAST',
      rawText,
      normalizedText: normalizedFull,
      confidence: 0.96,
    };
  }

  // 3. Cancel payment (strictly on explicit cancellation phrases — never on noise)
  if (
    /(?:\bcancel\b|\bcancelled\b|\bcanceled\b|\babort\b|stop\s+payment|mat\s+bhejo|nahi\s+bhejna|cancel\s+karo|cancel\s+kar|\bruko\b|don't\s+pay|dont\s+pay|mat\s+karo|\bband\s+karo\b|कैंसल|रद्द|रुको|मत\s+भेजो|मत\s+करो|नहीं\s+भेजना|बंद\s+करो)/i.test(
      normalized
    ) ||
    (currentPhase !== 'IDLE' &&
      /^(?:nahi|नहीं)$/i.test(normalized))
  ) {
    return {
      intent: 'CANCEL_PAYMENT',
      rawText,
      normalizedText: normalizedFull,
      confidence: 0.98,
    };
  }

  // 3b. Active DISAMBIGUATE_* replies (user specifying full name or last 4 digits)
  if (currentPhase === 'DISAMBIGUATE_CONTACT' && normalized.length >= 1) {
    return {
      intent: 'RENAME_CONTACT',
      rawText,
      normalizedText: normalizedFull,
      targetContactQuery: commandText,
      greetingPrefix,
      confidence: 0.92,
    };
  }

  if (currentPhase === 'DISAMBIGUATE_QUERY_CONTACT' && normalized.length >= 1) {
    return {
      intent: 'QUERY_PERSON_EXPENSES',
      rawText,
      normalizedText: normalizedFull,
      personQuery: commandText,
      greetingPrefix,
      confidence: 0.92,
    };
  }

  if (currentPhase === 'DISAMBIGUATE_PAYMENT_CONTACT' && normalized.length >= 1) {
    return {
      intent: 'INITIATE_PAYMENT',
      rawText,
      normalizedText: normalizedFull,
      recipientQuery: commandText,
      greetingPrefix,
      confidence: 0.92,
    };
  }

  // 4. Rename contact (this/last contact OR targeted "<oldName> to <newName>")
  if (
    /(?:save\s+(?:this|it|this\s+shop|this\s+contact|this\s+merchant)\s+as|rename\s+(?:last\s+contact|this|it)\s+to|rename\s+to|call\s+(?:this|it)(?:\s+(?:contact|shop))?|naam\s+se\s+save\s+karo|naam\s+rakho|save\s+as|नाम\s+से\s+सेव|नाम\s+रखो|सेव\s+करो)/i.test(
      normalized
    )
  ) {
    const nickname = extractNickname(commandText);
    return {
      intent: 'RENAME_CONTACT',
      rawText,
      normalizedText: normalizedFull,
      nickname,
      greetingPrefix,
      confidence: nickname ? 0.94 : 0.72,
    };
  }

  const targetedRename = extractTargetedRename(commandText);
  if (targetedRename) {
    return {
      intent: 'RENAME_CONTACT',
      rawText,
      normalizedText: normalizedFull,
      targetContactQuery: targetedRename.targetContactQuery,
      nickname: targetedRename.nickname,
      greetingPrefix,
      confidence: 0.93,
    };
  }

  // If state machine explicitly offered post-payment rename or asked user for a nickname
  if (currentPhase === 'PAYMENT_SUCCEEDED_OFFER_RENAME') {
    if (/^(?:no|skip|nahi|later|chhodo|rehne\s+do|नहीं|छोड़ो|रहने\s+दो)$/i.test(normalized)) {
      return {
        intent: 'CANCEL_PAYMENT',
        rawText,
        normalizedText: normalizedFull,
        confidence: 0.9,
      };
    }
    if (/^(?:yes|yeah|yep|haan|hanji|sure|ok|okay|हाँ|हां|हाँजी)$/i.test(normalized)) {
      return {
        intent: 'RENAME_CONTACT',
        rawText,
        normalizedText: normalizedFull,
        greetingPrefix,
        confidence: 0.92,
      };
    }
  }

  if (currentPhase === 'AWAITING_RENAME_INPUT' && normalized.length >= 2) {
    if (/^(?:no|skip|nahi|later|chhodo|rehne\s+do|नहीं|छोड़ो|रहने\s+दो)$/i.test(normalized)) {
      return {
        intent: 'CANCEL_PAYMENT',
        rawText,
        normalizedText: normalizedFull,
        confidence: 0.9,
      };
    }
    if (
      /^(?:yes\s+confirm|confirm|confirm\s+payment|pay\s+confirm|yes\s+pay|yes|ok|okay|haan|hanji)$/i.test(
        normalized
      )
    ) {
      return {
        intent: 'CONFIRM_PAYMENT',
        rawText,
        normalizedText: normalizedFull,
        confidence: 0.9,
      };
    }
    return {
      intent: 'RENAME_CONTACT',
      rawText,
      normalizedText: normalizedFull,
      nickname: cleanNickname(commandText),
      greetingPrefix,
      confidence: 0.92,
    };
  }

  // 5. Set guardian limit
  if (
    /(?:(?:guardian|family|approval|co-?sign|safety|spending|self[- ]approval)\s+.*\b(?:limit|threshold|cap)\b|\b(?:set|change|update|make|keep|increase|decrease)\b.*\b(?:limit|threshold|cap)\b|\b(?:limit|threshold)\b.*(?:to|at|\d+)|गार्डियन\s+लिमिट|लिमिट|सीमा)/i.test(
      normalized
    )
  ) {
    const limit = extractAmount(normalized);
    return {
      intent: 'SET_GUARDIAN_LIMIT',
      rawText,
      normalizedText: normalizedFull,
      guardianLimit: limit,
      greetingPrefix,
      confidence: limit ? 0.95 : 0.75,
    };
  }

  const amount = extractAmount(normalized);
  const hasImmediateVerb = IMMEDIATE_PAYMENT_VERBS.test(normalized);
  const hasImmediatePaymentWithAmount = hasImmediateVerb && amount !== undefined;

  // 6. Scan QR / Start Live Camera
  if (isScanQrQuery(normalized)) {
    return {
      intent: 'SCAN_QR',
      rawText,
      normalizedText: normalizedFull,
      cameraAction: isStartCameraCommand(normalized) ? 'start' : undefined,
      greetingPrefix,
      confidence: 0.96,
    };
  }

  // 7. Person / merchant-specific expense queries (BEFORE CHECK_BALANCE & generic VIEW_EXPENSES)
  const personExpenseQuery = extractPersonExpenseQuery(commandText);
  if (personExpenseQuery) {
    return {
      intent: 'QUERY_PERSON_EXPENSES',
      rawText,
      normalizedText: normalizedFull,
      personQuery: personExpenseQuery,
      greetingPrefix,
      confidence: 0.95,
    };
  }

  // 7a. Check balance
  if (isBalanceQuery(normalized, hasImmediatePaymentWithAmount)) {
    return {
      intent: 'CHECK_BALANCE',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      confidence: 0.96,
    };
  }

  // 7b. Read last N transactions aloud (HIGHER priority than OPEN_PASSBOOK)
  if (
    /(?:read(?:\s+out|\s+aloud)?(?:\s+the)?(?:\s+last|\s+recent)?\s*(?:\d+\s+)?(?:transactions?|payments?|entries|passbook|history)|(?:last|recent|pichle|pichhle|aakhri)\s+(?:\d+\s+)?(?:transactions?|payments?|entries|len-?den)(?:\s+(?:padho|parho|batao|sunao|read))?|(?:padho|parho|sunao)\s+(?:last|recent|pichle|pichhle)?\s*(?:\d+\s+)?(?:transactions?|payments?)|पिछले\s+\d*\s*(?:लेनदेन|ट्रांजेक्शन)\s*(?:पढ़ो|बताओ|सुनाओ))/i.test(
      normalized
    ) ||
    (/(?:open\s+(?:the\s+)?(?:passbook|history|ledger)|passbook\s+(?:kholo|dikhao|open)|पासबुक\s+(?:खोलो|दिखाओ))/i.test(
      normalized
    ) &&
      /(?:read|padho|parho|batao|sunao|पढ़ो|बताओ|सुनाओ)/i.test(normalized))
  ) {
    return {
      intent: 'READ_TRANSACTIONS',
      rawText,
      normalizedText: normalizedFull,
      transactionCount: extractTransactionReadCount(normalized),
      greetingPrefix,
      confidence: 0.97,
    };
  }

  // 7c. Open Passbook & History
  if (
    /(?:open\s+(?:the\s+)?(?:passbook|history|ledger)|passbook\s+(?:kholo|dikhao|open)|show\s+(?:the\s+)?(?:passbook|history)|go\s+to\s+(?:the\s+)?(?:passbook|history)|पासबुक\s+(?:खोलो|दिखाओ)|हिस्ट्री\s+दिखाओ)/i.test(
      normalized
    )
  ) {
    return {
      intent: 'OPEN_PASSBOOK',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      confidence: 0.96,
    };
  }

  // 8. View expenses (generic ledger / category / period)
  if (isExpenseQuery(normalized)) {
    const parsedQuery = detectExpenseQuery(normalized);
    return {
      intent: 'VIEW_EXPENSES',
      rawText,
      normalizedText: normalizedFull,
      expenseQueryKind: parsedQuery.kind,
      expenseCategory: parsedQuery.category,
      greetingPrefix,
      confidence: 0.93,
    };
  }

  // 9. Accidental Payment Guard: check FULL text BEFORE initiating payment!
  for (const guard of FUTURE_OR_CASUAL_PATTERNS) {
    if (guard.pattern.test(normalizedFull)) {
      return {
        intent: 'UNKNOWN',
        rawText,
        normalizedText: normalizedFull,
        accidentalPaymentBlocked: true,
        accidentalReason: guard.reason,
        confidence: 0.95,
      };
    }
  }

  // 10. Confirm payment (state machine also strictly rejects out-of-state confirmation!)
  if (
    /^(?:yes|yeah|yep|haan|ha|hanji|ji\s+haan|ji|confirm|confirm\s+payment|yes\s+confirm|theek\s+hai|sahi\s+hai|kar\s+do|pay\s+confirm|approve|हाँ|हां|हाँजी|जी\s+हाँ|ठीक\s+है|सही\s+है|कन्फर्म|कर\s+दो)$/i.test(
      normalized
    ) ||
    /(?:confirm\s+payment|haan\s+bhejo|haan\s+kar\s+do|yes\s+pay|yes\s+confirm|हाँ\s+भेजो|हां\s+भेजो|कन्फर्म\s+करो)/i.test(
      normalized
    ) ||
    (currentPhase === 'AWAITING_CONFIRMATION' &&
      /^(?:pay|pay\s+now|yes\s+please|go\s+ahead|okay\s+confirm|ok\s+confirm|please\s+confirm|ok\s+do\s+it|haan\s+bhai\s+kar\s+do)$/i.test(
        normalized
      ))
  ) {
    return {
      intent: 'CONFIRM_PAYMENT',
      rawText,
      normalizedText: normalizedFull,
      confidence: 0.95,
    };
  }

  // 11. Initiate payment (strict: requires immediate payment verb OR awaiting amount after QR scan)
  const invalidAmountReason = detectInvalidPaymentAmount(normalized);
  if (hasImmediateVerb) {
    return {
      intent: 'INITIATE_PAYMENT',
      rawText,
      normalizedText: normalizedFull,
      amount,
      invalidAmountReason,
      recipientQuery: extractRecipientFromPayment(commandText),
      greetingPrefix,
      confidence: 0.92,
    };
  }

  // If user is specifically answering "Who would you like to pay ₹X to instead?"
  if (currentPhase === 'AWAITING_PAYMENT_RECIPIENT') {
    const candidate = cleanRecipientCandidate(
      extractRecipientFromPayment(commandText) ?? commandText
    );
    if (candidate.length >= 2) {
      return {
        intent: 'INITIATE_PAYMENT',
        rawText,
        normalizedText: normalizedFull,
        amount,
        invalidAmountReason,
        recipientQuery: candidate,
        greetingPrefix,
        confidence: 0.91,
      };
    }
  }

  // If user is specifically answering "How much would you like to pay?" after scanning QR or choosing recipient
  if (
    (currentPhase === 'QR_SCANNED_AWAITING_AMOUNT' || currentPhase === 'AWAITING_PAYMENT_AMOUNT') &&
    (amount !== undefined || invalidAmountReason !== undefined)
  ) {
    return {
      intent: 'INITIATE_PAYMENT',
      rawText,
      normalizedText: normalizedFull,
      amount,
      invalidAmountReason,
      greetingPrefix,
      confidence: 0.9,
    };
  }

  // 12. Help
  if (
    /(?:\bhelp\b|madad|kya\s+kar\s+sakte|what\s+can\s+(?:you\s+do|i\s+say)|commands|guide|मदद|सहायता)/i.test(
      normalized
    )
  ) {
    return {
      intent: 'HELP',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      confidence: 0.9,
    };
  }

  // 13. Small talk / standalone greetings / gratitude
  if (smallTalkReply && !strippedText) {
    return {
      intent: 'SMALL_TALK',
      rawText,
      normalizedText: normalizedFull,
      greetingPrefix,
      conversationalReply: smallTalkReply,
      confidence: 0.91,
    };
  }

  return {
    intent: 'UNKNOWN',
    rawText,
    normalizedText: normalizedFull,
    greetingPrefix,
    confidence: 0.3,
  };
}

export interface ClassifyIntentOptions {
  requireWakeWord?: boolean;
  isSubViewOpen?: boolean;
  isReadingTransactions?: boolean;
}

export function classifyIntent(
  rawText: string,
  currentPhase: TransactionPhase = 'IDLE',
  options?: ClassifyIntentOptions
): IntentResult {
  const { hadWakeWord, remainder, beforeWakeWord } = stripWakeWord(rawText);
  const normalizedAll = normalizeConversationalText(rawText).toLowerCase();

  if (!hadWakeWord) {
    const rawClassified = classifyNormalizedCommand(
      normalizeDigitsAndPunctuation(rawText),
      rawText,
      currentPhase,
      options
    );

    if (options?.requireWakeWord) {
      // Allow immediate interruption when reading transactions or exiting a sub-view
      if (options.isReadingTransactions && rawClassified.intent === 'STOP_READING') {
        return rawClassified;
      }
      if (options.isSubViewOpen && rawClassified.intent === 'CLOSE_VIEW') {
        return rawClassified;
      }
      // Allow reading, querying, paying named contacts, and navigating seamlessly while sub-views / QR Scanner are open
      if (
        options.isSubViewOpen &&
        (rawClassified.intent === 'READ_TRANSACTIONS' ||
          rawClassified.intent === 'OPEN_PASSBOOK' ||
          rawClassified.intent === 'QUERY_PERSON_EXPENSES' ||
          rawClassified.intent === 'VIEW_EXPENSES' ||
          rawClassified.intent === 'STOP_READING' ||
          rawClassified.intent === 'SCAN_QR' ||
          rawClassified.intent === 'INITIATE_PAYMENT')
      ) {
        return rawClassified;
      }
      // Emergency cancel barge-in: always allow user to cancel an active transaction safely
      if (currentPhase !== 'IDLE' && rawClassified.intent === 'CANCEL_PAYMENT') {
        return rawClassified;
      }
      // Answering active prompts:
      if (currentPhase === 'AWAITING_CONFIRMATION' && rawClassified.intent === 'CONFIRM_PAYMENT') {
        return rawClassified;
      }
      if (
        (currentPhase === 'QR_SCANNED_AWAITING_AMOUNT' ||
          currentPhase === 'AWAITING_PAYMENT_AMOUNT') &&
        (rawClassified.amount !== undefined || rawClassified.invalidAmountReason !== undefined)
      ) {
        return rawClassified;
      }
      if (
        currentPhase === 'AWAITING_PAYMENT_RECIPIENT' &&
        (rawClassified.intent === 'INITIATE_PAYMENT' ||
          rawClassified.intent === 'SCAN_QR' ||
          rawClassified.intent === 'CANCEL_PAYMENT')
      ) {
        return rawClassified;
      }
      if (
        (currentPhase === 'PAYMENT_SUCCEEDED_OFFER_RENAME' ||
          currentPhase === 'AWAITING_RENAME_INPUT') &&
        (rawClassified.intent === 'RENAME_CONTACT' ||
          rawClassified.intent === 'CANCEL_PAYMENT' ||
          rawClassified.nickname)
      ) {
        return rawClassified;
      }
      if (
        currentPhase === 'DISAMBIGUATE_CONTACT' ||
        currentPhase === 'DISAMBIGUATE_QUERY_CONTACT' ||
        currentPhase === 'DISAMBIGUATE_PAYMENT_CONTACT'
      ) {
        return rawClassified;
      }

      // Voice commands without "Suno Chai" / "Chai" are blocked in IDLE (Alexa/Siri style)
      return {
        intent: 'UNKNOWN',
        rawText,
        normalizedText: normalizedAll,
        hadWakeWord: false,
        wakeWordMissing: true,
        potentialIntent: rawClassified.intent !== 'UNKNOWN' ? rawClassified.intent : undefined,
        confidence: 0.1,
      };
    }

    return rawClassified;
  }

  const afterIsFillerOnly = /^(?:please|plz|bro|bhai|yaar|dost|ji|now|जी|प्लीज)[.!?\s]*$/i.test(
    remainder
  );

  // If user said something meaningful after "Suno Chai" (e.g. "Suno Chai, can you block Ramesh Kumar?")
  // Never fall through to ACTIVATE_WAKE_WORD ("Yes, Chai is listening") when a trailing command is present;
  // allow UNKNOWN to propagate straight to the AI NLU router!
  if (
    remainder &&
    !afterIsFillerOnly &&
    remainder.replace(/[^a-z0-9\u0900-\u097F]/gi, '').length >= 2
  ) {
    const afterRes = classifyNormalizedCommand(remainder, rawText, currentPhase, options);
    return {
      ...afterRes,
      hadWakeWord: true,
      wakeWordMissing: false,
      activateMic: !afterRes.accidentalPaymentBlocked && afterRes.intent !== 'STOP_LISTENING',
    };
  }

  // If user said "XXX Chai" where XXX precedes wake word (e.g. "check balance chai")
  if (beforeWakeWord) {
    const beforeRes = classifyNormalizedCommand(beforeWakeWord, rawText, currentPhase, options);
    if (beforeRes.accidentalPaymentBlocked) {
      return { ...beforeRes, hadWakeWord: true, activateMic: false };
    }
    if (ACTIONABLE_BEFORE_WAKE_INTENTS.has(beforeRes.intent)) {
      return {
        ...beforeRes,
        hadWakeWord: true,
        activateMic: beforeRes.intent !== 'STOP_LISTENING',
      };
    }
  }

  // Any "... Suno Chai" / "... Chai" wake phrase turns mic ON!
  return {
    intent: 'ACTIVATE_WAKE_WORD',
    rawText,
    normalizedText: normalizedAll,
    hadWakeWord: true,
    activateMic: true,
    confidence: 0.99,
  };
}

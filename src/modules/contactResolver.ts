import { SavedContact } from '../types';

export interface ResolvableContactLike {
  upiId: string;
  legalName: string;
  customNickname?: string;
  nickname?: string;
  phoneNumber?: string;
  phoneLast4?: string | null;
  blocked?: boolean;
}

export interface ContactMatchResult<T extends ResolvableContactLike = SavedContact> {
  matches: T[];
  matchType: 'exact_id' | 'exact_specific' | 'fuzzy_single' | 'ambiguous' | 'none';
  bestScore: number;
}

export const FUZZY_SIMILARITY_THRESHOLD = 0.72;

const HONORIFIC_AND_FILLER_TOKENS = new Set([
  'bhaiya',
  'bhayia',
  'bhaiyaa',
  'bhai',
  'ji',
  'sir',
  'madam',
  'maam',
  'mam',
  'mr',
  'mrs',
  'ms',
  'stores',
  'store',
  'provisions',
  'provision',
  'dairy',
  'pay',
  'send',
  'transfer',
  'give',
  'please',
  'kindly',
  'can',
  'you',
  'could',
  'would',
  'want',
  'to',
  'for',
  'from',
  'with',
  'of',
  'the',
  'a',
  'an',
  'ko',
  'se',
  'ka',
  'ki',
  'ke',
  'bhejo',
  'bhej',
  'de',
  'do',
  'dijiye',
  'karo',
  'kare',
  'rupees',
  'rupee',
  'rupaye',
  'bucks',
  'rs',
  'inr',
  'suno',
  'chai',
  'hey',
  'pepo',
  'block',
  'unblock',
  'unlock',
  'disable',
  'enable',
  'rename',
  'change',
  'update',
  'save',
  'as',
  'contact',
  'ending',
  'in',
  'number',
  'digits',
  'how',
  'much',
  'did',
  'paid',
  'payments',
  'payment',
  'check',
  'about',
  'this',
  'person',
]);

export function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  const dp = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i += 1) {
    let prev = i - 1;
    dp[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const temp = dp[j];
      if (a[i - 1] === b[j - 1]) {
        dp[j] = prev;
      } else {
        dp[j] = 1 + Math.min(prev, dp[j], dp[j - 1]);
      }
      prev = temp;
    }
  }
  return dp[n];
}

export function levenshteinSimilarity(a: string, b: string): number {
  const left = a.trim().toLowerCase();
  const right = b.trim().toLowerCase();
  if (!left || !right) return 0;
  if (left === right) return 1;
  const maxLen = Math.max(left.length, right.length);
  return 1 - levenshteinDistance(left, right) / maxLen;
}

export function phoneticNormalize(word: string): string {
  return word
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .replace(/ph/g, 'f')
    .replace(/v/g, 'w')
    .replace(/oo+/g, 'u')
    .replace(/ee+/g, 'i')
    .replace(/aa+/g, 'a')
    .replace(/(.)\1+/g, '$1');
}

function rawWordTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\bm\s*\/\s*s\b/gi, ' ')
    .replace(/[₹.,!?;:'"()\-_/\\]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

export function extractCoreContactTokens(text: string): string[] {
  const tokens = rawWordTokens(text).filter((t) => !/^\d+$/.test(t));
  const meaningful = tokens.filter((t) => !HONORIFIC_AND_FILLER_TOKENS.has(t));
  return meaningful.length > 0 ? meaningful : tokens.filter((t) => t.length >= 3);
}

export function normalizeContactPhrase(text: string): string {
  return extractCoreContactTokens(text).map(phoneticNormalize).join(' ').trim();
}

function getContactDisplayNick(c: ResolvableContactLike): string {
  return (c.customNickname ?? c.nickname ?? '').trim();
}

function getContactLast4(c: ResolvableContactLike): string {
  if (c.phoneLast4) return c.phoneLast4.trim().toLowerCase();
  if (c.phoneNumber && c.phoneNumber.length >= 4) {
    return c.phoneNumber.slice(-4).toLowerCase();
  }
  return '';
}

export function resolveContactMatches<T extends ResolvableContactLike>(
  queryOrUtterance: string,
  contacts: T[]
): ContactMatchResult<T> {
  const raw = queryOrUtterance.trim();
  const lower = raw.toLowerCase();
  if (!raw || contacts.length === 0) {
    return { matches: [], matchType: 'none', bestScore: 0 };
  }

  // 1. Exact UPI ID or 4-digit phone suffix match
  const digitTokens = lower.match(/\b\d{4,10}\b/g) ?? [];
  const exactIdMatches = contacts.filter((c) => {
    const upi = c.upiId.toLowerCase();
    const last4 = getContactLast4(c);
    if (lower.includes(upi)) return true;
    return digitTokens.some(
      (digits) =>
        (last4 && digits.endsWith(last4)) ||
        (c.phoneNumber && c.phoneNumber.endsWith(digits)) ||
        upi.includes(digits)
    );
  });

  if (exactIdMatches.length === 1) {
    return { matches: exactIdMatches, matchType: 'exact_id', bestScore: 1 };
  }
  if (exactIdMatches.length > 1) {
    return { matches: exactIdMatches, matchType: 'ambiguous', bestScore: 1 };
  }

  // 2. Normalized & phonetic multi-word / full legalName / joined compound match ("Dudhwala" / "Dudhwala Bhaiya")
  const queryPhoneticPhrase = normalizeContactPhrase(raw);
  const queryJoined = queryPhoneticPhrase.replace(/\s+/g, '');
  const queryUtteranceJoined = rawWordTokens(raw)
    .filter((t) => !HONORIFIC_AND_FILLER_TOKENS.has(t))
    .map(phoneticNormalize)
    .join('');

  const specificPhraseMatches = contacts.filter((c) => {
    const nick = getContactDisplayNick(c);
    const legal = c.legalName.trim();
    const nickPhonetic = normalizeContactPhrase(nick);
    const legalPhonetic = normalizeContactPhrase(legal);
    const nickFullJoined = rawWordTokens(nick).map(phoneticNormalize).join('');
    const nickCoreJoined = nickPhonetic.replace(/\s+/g, '');
    const legalCoreJoined = legalPhonetic.replace(/\s+/g, '');

    if (legal && lower.includes(legal.toLowerCase())) return true;
    if (legalPhonetic && queryPhoneticPhrase && legalPhonetic === queryPhoneticPhrase) return true;

    const nickWords = extractCoreContactTokens(nick);
    if (nickWords.length >= 2 && nickPhonetic && queryPhoneticPhrase.includes(nickPhonetic)) {
      return true;
    }
    if (legalPhonetic.includes(' ') && queryPhoneticPhrase.includes(legalPhonetic)) {
      return true;
    }

    // Space-folded compound checks ONLY for multi-word contact nicknames/legalNames ("Dudhwala Bhaiya" / "Dudhwala" -> "Dudh wala bhaiya")
    const effectiveQueryJoined = queryJoined || queryUtteranceJoined;
    const nickRawWordCount = rawWordTokens(nick).length;
    const legalRawWordCount = rawWordTokens(legal).length;
    if (effectiveQueryJoined.length >= 5) {
      if (
        (nickRawWordCount >= 2 &&
          nickFullJoined &&
          (effectiveQueryJoined.includes(nickFullJoined) ||
            nickFullJoined.includes(effectiveQueryJoined))) ||
        (nickRawWordCount >= 2 &&
          nickCoreJoined.length >= 5 &&
          (effectiveQueryJoined.includes(nickCoreJoined) ||
            nickCoreJoined.includes(effectiveQueryJoined))) ||
        (legalRawWordCount >= 2 &&
          legalCoreJoined.length >= 6 &&
          (effectiveQueryJoined.includes(legalCoreJoined) ||
            legalCoreJoined.includes(effectiveQueryJoined)))
      ) {
        return true;
      }
    }
    return false;
  });

  if (specificPhraseMatches.length === 1) {
    return { matches: specificPhraseMatches, matchType: 'exact_specific', bestScore: 0.98 };
  }
  if (specificPhraseMatches.length > 1) {
    return { matches: specificPhraseMatches, matchType: 'ambiguous', bestScore: 0.98 };
  }

  // 3. Phonetic + Levenshtein token similarity (>= 0.72) across nickname & legalName tokens
  const queryTokens = extractCoreContactTokens(raw).filter((t) => t.length >= 3);
  if (queryTokens.length === 0) {
    return { matches: [], matchType: 'none', bestScore: 0 };
  }

  const scored = contacts
    .map((contact) => {
      const contactTokens = Array.from(
        new Set([
          ...extractCoreContactTokens(getContactDisplayNick(contact)),
          ...extractCoreContactTokens(contact.legalName),
          ...rawWordTokens(getContactDisplayNick(contact)),
          ...rawWordTokens(contact.legalName),
        ])
      ).filter((t) => t.length >= 3);

      let matchedTokenCount = 0;
      let totalSimilarity = 0;
      let maxTokenSim = 0;

      for (const qt of queryTokens) {
        const qtPhonetic = phoneticNormalize(qt);
        let bestForQueryToken = 0;

        for (const ct of contactTokens) {
          const ctPhonetic = phoneticNormalize(ct);
          const rawSim = levenshteinSimilarity(qt, ct);
          const phonSim = levenshteinSimilarity(qtPhonetic, ctPhonetic);
          // Prefix boost only for strong prefixes (>= 4 chars) to help truncated ASR ("Rames" / "Doodh")
          const prefixSim =
            qtPhonetic.length >= 4 &&
            ctPhonetic.length >= 4 &&
            (ctPhonetic.startsWith(qtPhonetic) || qtPhonetic.startsWith(ctPhonetic))
              ? Math.max(0.84, phonSim)
              : 0;
          const sim = Math.max(rawSim, phonSim, prefixSim);
          if (sim > bestForQueryToken) {
            bestForQueryToken = sim;
          }
        }

        if (bestForQueryToken >= FUZZY_SIMILARITY_THRESHOLD) {
          matchedTokenCount += 1;
          totalSimilarity += bestForQueryToken;
          if (bestForQueryToken > maxTokenSim) maxTokenSim = bestForQueryToken;
        }
      }

      const avgSim = matchedTokenCount > 0 ? totalSimilarity / matchedTokenCount : 0;
      return {
        contact,
        matchedTokenCount,
        avgSim,
        maxTokenSim,
      };
    })
    .filter((entry) => entry.matchedTokenCount > 0)
    .sort((a, b) => {
      if (b.matchedTokenCount !== a.matchedTokenCount) {
        return b.matchedTokenCount - a.matchedTokenCount;
      }
      return b.avgSim - a.avgSim;
    });

  if (scored.length === 0) {
    return { matches: [], matchType: 'none', bestScore: 0 };
  }

  // Keep candidates that achieved the highest number of matched meaningful tokens
  const topMatchedCount = scored[0].matchedTokenCount;
  const topCandidates = scored.filter((s) => s.matchedTokenCount === topMatchedCount);

  if (topCandidates.length === 1) {
    return {
      matches: [topCandidates[0].contact],
      matchType: 'fuzzy_single',
      bestScore: topCandidates[0].avgSim,
    };
  }

  return {
    matches: topCandidates.map((s) => s.contact),
    matchType: 'ambiguous',
    bestScore: topCandidates[0].avgSim,
  };
}

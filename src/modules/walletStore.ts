import { TransactionRecord } from '../types';
import { getTrustedMerchant } from './contactDirectory';

const WALLET_BALANCE_KEY = 'pipopay_wallet_balance_v1';
const TRANSACTIONS_KEY = 'pipopay_transactions_v1';
const PROCESSED_KEYS_KEY = 'pipopay_idempotency_keys_v1';

export const INITIAL_DEMO_BALANCE = 3500;

export function createSeedTransactions(now = Date.now()): TransactionRecord[] {
  const hour = 60 * 60 * 1000;
  const day = 24 * hour;
  const nowDate = new Date(now);
  const startOfToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate(),
    0,
    0,
    0,
    0
  ).getTime();

  const todayTx1Time = Math.max(startOfToday + 60 * 1000, now - 2 * hour);
  const todayTx2Time = Math.max(startOfToday + 30 * 1000, now - 4 * hour);

  return [
    {
      id: 'tx_seed_1',
      idempotencyKey: 'seed_1',
      type: 'DEBIT',
      upiId: 'balajidairy@okaxis',
      legalName: 'M/S SRI BALAJI DAIRY',
      customNickname: 'Dudh wala bhaiya',
      amount: 60,
      category: 'Dairy & Milk',
      timestamp: new Date(todayTx1Time).toISOString(),
      fraudStatus: 'VERIFIED',
      authMethod: 'WEBAUTHN_SIMULATED',
    },
    {
      id: 'tx_seed_2',
      idempotencyKey: 'seed_2',
      type: 'DEBIT',
      upiId: 'laxmikirana@okaxis',
      legalName: 'M/S LAXMI KIRANA STORES',
      customNickname: 'Kirana store',
      amount: 245,
      category: 'Grocery',
      timestamp: new Date(todayTx2Time).toISOString(),
      fraudStatus: 'VERIFIED',
      authMethod: 'WEBAUTHN_SIMULATED',
    },
    {
      id: 'tx_seed_3',
      idempotencyKey: 'seed_3',
      type: 'DEBIT',
      upiId: 'sureshauto@oksbi',
      legalName: 'SURESH KUMAR',
      customNickname: 'Auto bhaiya',
      amount: 85,
      category: 'Transport',
      timestamp: new Date(
        Math.max(startOfToday - day + 60 * 1000, now - 1 * day - 2 * hour)
      ).toISOString(),
      fraudStatus: 'VERIFIED',
      authMethod: 'VOICE_ACCESSIBLE_FALLBACK',
    },
    {
      id: 'tx_seed_4',
      idempotencyKey: 'seed_4',
      type: 'DEBIT',
      upiId: 'apnapharmacy@oksbi',
      legalName: 'APNA PHARMACY',
      customNickname: 'Medical store',
      amount: 420,
      category: 'Health & Pharmacy',
      timestamp: new Date(now - 2 * day).toISOString(),
      fraudStatus: 'VERIFIED',
      authMethod: 'WEBAUTHN_SIMULATED',
    },
    {
      id: 'tx_seed_5',
      idempotencyKey: 'seed_5',
      type: 'DEBIT',
      upiId: 'maheshsabzi@okicici',
      legalName: 'MAHESH VEGETABLES',
      customNickname: 'Sabzi wale uncle',
      amount: 160,
      category: 'Grocery',
      timestamp: new Date(now - 4 * day).toISOString(),
      fraudStatus: 'UNVERIFIED',
      authMethod: 'VOICE_ACCESSIBLE_FALLBACK',
    },
    {
      id: 'tx_seed_6',
      idempotencyKey: 'seed_6',
      type: 'DEBIT',
      upiId: 'bescom@icici',
      legalName: 'BESCOM ELECTRICITY',
      amount: 890,
      category: 'Utilities',
      timestamp: new Date(now - 6 * day).toISOString(),
      fraudStatus: 'VERIFIED',
      guardianApprovedBy: 'Rohan - Son',
      authMethod: 'WEBAUTHN_SIMULATED',
    },
    {
      id: 'tx_seed_7',
      idempotencyKey: 'seed_7',
      type: 'DEBIT',
      upiId: 'ramesh@okaxis',
      legalName: 'Ramesh Venkat',
      customNickname: 'Ramesh',
      amount: 400,
      category: 'General',
      timestamp: new Date(now - 10 * day).toISOString(),
      fraudStatus: 'VERIFIED',
      authMethod: 'WEBAUTHN_SIMULATED',
    },
  ];
}

export function loadBalance(): number {
  try {
    const raw = localStorage.getItem(WALLET_BALANCE_KEY);
    if (raw === null) {
      localStorage.setItem(WALLET_BALANCE_KEY, String(INITIAL_DEMO_BALANCE));
      return INITIAL_DEMO_BALANCE;
    }
    const num = Number(raw);
    return Number.isFinite(num) && num >= 0 ? num : INITIAL_DEMO_BALANCE;
  } catch {
    return INITIAL_DEMO_BALANCE;
  }
}

export function saveBalance(balance: number): void {
  try {
    localStorage.setItem(WALLET_BALANCE_KEY, String(Math.max(0, Math.round(balance * 100) / 100)));
  } catch {
    // Ignore storage error
  }
}

export function loadTransactions(): TransactionRecord[] {
  try {
    const raw = localStorage.getItem(TRANSACTIONS_KEY);
    if (!raw) {
      const seeded = createSeedTransactions();
      localStorage.setItem(TRANSACTIONS_KEY, JSON.stringify(seeded));
      return seeded;
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : createSeedTransactions();
  } catch {
    return createSeedTransactions();
  }
}

export function saveTransactions(records: TransactionRecord[]): void {
  try {
    localStorage.setItem(TRANSACTIONS_KEY, JSON.stringify(records));
  } catch {
    // Ignore storage error
  }
}

export function loadProcessedIdempotencyKeys(): string[] {
  try {
    const raw = localStorage.getItem(PROCESSED_KEYS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function hasProcessedIdempotencyKey(key: string): boolean {
  return loadProcessedIdempotencyKeys().includes(key);
}

export function recordIdempotencyKey(key: string): void {
  const existing = loadProcessedIdempotencyKeys();
  if (!existing.includes(key)) {
    existing.push(key);
    try {
      localStorage.setItem(PROCESSED_KEYS_KEY, JSON.stringify(existing.slice(-200)));
    } catch {
      // Ignore
    }
  }
}

export function inferCategory(upiId: string, legalName: string, nickname?: string): string {
  const trusted = getTrustedMerchant(upiId);
  if (trusted) return trusted.category;

  const combined = `${upiId} ${legalName} ${nickname ?? ''}`.toLowerCase();
  if (/grocery|kirana|provision|sabzi|mart|store|super/.test(combined)) return 'Grocery';
  if (/dairy|milk|dudh/.test(combined)) return 'Dairy & Milk';
  if (/auto|cab|uber|ola|metro|travel/.test(combined)) return 'Transport';
  if (/pharm|med|clinic|hospital|doctor/.test(combined)) return 'Health & Pharmacy';
  if (/elec|water|gas|bescom|bill|recharge/.test(combined)) return 'Utilities';
  if (/elec|electronics/.test(combined)) return 'Electronics';
  return 'General';
}

export function syncNicknameToTransactions(upiId: string, customNickname: string): TransactionRecord[] {
  const normalized = upiId.trim().toLowerCase();
  const updated = loadTransactions().map((tx) =>
    tx.upiId.toLowerCase() === normalized ? { ...tx, customNickname } : tx
  );
  saveTransactions(updated);
  return updated;
}

export function resetDemoWallet(): { balance: number; transactions: TransactionRecord[] } {
  const seeded = createSeedTransactions();
  saveBalance(INITIAL_DEMO_BALANCE);
  saveTransactions(seeded);
  try {
    localStorage.removeItem(PROCESSED_KEYS_KEY);
  } catch {
    // Ignore
  }
  return { balance: INITIAL_DEMO_BALANCE, transactions: seeded };
}

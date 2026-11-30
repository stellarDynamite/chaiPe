import { SavedContact } from '../types';
import { resolveContactMatches } from './contactResolver';

const CONTACTS_STORAGE_KEY = 'pipopay_contacts_v1';
const LAST_INTERACTED_KEY = 'pipopay_last_contact_upi_v1';

export interface TrustedMerchantEntry {
  upiId: string;
  legalName: string;
  category: string;
}

export const TRUSTED_MERCHANT_REGISTRY: TrustedMerchantEntry[] = [
  {
    upiId: 'laxmikirana@okaxis',
    legalName: 'M/S LAXMI KIRANA STORES',
    category: 'Grocery',
  },
  {
    upiId: 'balajidairy@okaxis',
    legalName: 'M/S SRI BALAJI DAIRY',
    category: 'Dairy & Milk',
  },
  {
    upiId: 'apnapharmacy@oksbi',
    legalName: 'APNA PHARMACY',
    category: 'Health & Pharmacy',
  },
  {
    upiId: 'bescom@icici',
    legalName: 'BESCOM ELECTRICITY',
    category: 'Utilities',
  },
  {
    upiId: 'ramesh@okaxis',
    legalName: 'M/S RAMESH PROVISIONS',
    category: 'Grocery',
  },
];

const INITIAL_SEEDED_CONTACTS: SavedContact[] = [
  {
    upiId: 'ramesh@okaxis',
    customNickname: 'Ramesh',
    legalName: 'Ramesh Venkat',
    phoneNumber: '9821044210',
    lastPaidAmount: 400,
    paymentCount: 3,
    updatedAt: new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString(),
  },
  {
    upiId: 'rameshkumar8891@okicici',
    customNickname: 'Ramesh Kumar',
    legalName: 'Ramesh Kumar',
    phoneNumber: '9845078891',
    lastPaidAmount: 150,
    paymentCount: 1,
    updatedAt: new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(),
  },
  {
    upiId: 'balajidairy@okaxis',
    customNickname: 'Dudh wala bhaiya',
    legalName: 'M/S SRI BALAJI DAIRY',
    phoneNumber: '9811023344',
    lastPaidAmount: 60,
    paymentCount: 4,
    updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
  },
  {
    upiId: 'sureshauto@oksbi',
    customNickname: 'Auto bhaiya',
    legalName: 'SURESH KUMAR',
    phoneNumber: '9899015566',
    lastPaidAmount: 85,
    paymentCount: 2,
    updatedAt: new Date(Date.now() - 26 * 60 * 60 * 1000).toISOString(),
  },
  {
    upiId: 'sharmaprovisions@okaxis',
    customNickname: 'Sharma Store',
    legalName: 'M/S SHARMA PROVISION STORES',
    phoneNumber: '9820011223',
    lastPaidAmount: 180,
    paymentCount: 2,
    updatedAt: new Date(Date.now() - 12 * 60 * 60 * 1000).toISOString(),
  },
];

function mirrorToIndexedDB(contacts: SavedContact[]): void {
  if (typeof indexedDB === 'undefined') return;
  try {
    const req = indexedDB.open('pipopay_db', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('contacts')) {
        db.createObjectStore('contacts', { keyPath: 'upiId' });
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('contacts')) return;
      const tx = db.transaction('contacts', 'readwrite');
      const store = tx.objectStore('contacts');
      store.clear();
      contacts.forEach((c) => store.put(c));
    };
  } catch {
    // IndexedDB unavailable in restricted contexts; localStorage remains authoritative.
  }
}

export function getTrustedMerchant(upiId: string): TrustedMerchantEntry | undefined {
  const normalized = upiId.trim().toLowerCase();
  return TRUSTED_MERCHANT_REGISTRY.find((m) => m.upiId.toLowerCase() === normalized);
}

export function loadContacts(): SavedContact[] {
  try {
    const raw = localStorage.getItem(CONTACTS_STORAGE_KEY);
    if (!raw) {
      localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(INITIAL_SEEDED_CONTACTS));
      mirrorToIndexedDB(INITIAL_SEEDED_CONTACTS);
      return [...INITIAL_SEEDED_CONTACTS];
    }
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [...INITIAL_SEEDED_CONTACTS];
  } catch {
    return [...INITIAL_SEEDED_CONTACTS];
  }
}

export function saveContacts(contacts: SavedContact[]): void {
  try {
    localStorage.setItem(CONTACTS_STORAGE_KEY, JSON.stringify(contacts));
    mirrorToIndexedDB(contacts);
  } catch {
    // Ignore storage quota errors
  }
}

export function getContactByUpiId(upiId: string): SavedContact | undefined {
  const normalized = upiId.trim().toLowerCase();
  return loadContacts().find((c) => c.upiId.toLowerCase() === normalized);
}

export function findMatchingContacts(query: string): SavedContact[] {
  const q = query.trim();
  if (!q) return [];
  const contacts = loadContacts();
  return resolveContactMatches(q, contacts).matches;
}

export function formatContactOptionForSpeech(contact: SavedContact): string {
  if (contact.phoneNumber && contact.phoneNumber.length >= 4) {
    return `${contact.legalName} ending in ${contact.phoneNumber.slice(-4)}`;
  }
  return `${contact.legalName} (UPI ${contact.upiId})`;
}

export function resolveDisambiguatedContact(
  candidates: SavedContact[],
  reply: string
): SavedContact | null {
  const q = reply.trim().toLowerCase();
  if (!q || candidates.length === 0) return null;

  // Check digit sequences (last 4+ digits of phone number or UPI ID)
  const digitMatches = q.match(/\d{3,10}/g);
  if (digitMatches) {
    for (const digits of digitMatches) {
      const byDigits = candidates.filter(
        (c) =>
          (c.phoneNumber && c.phoneNumber.endsWith(digits)) ||
          c.upiId.toLowerCase().includes(digits)
      );
      if (byDigits.length === 1) return byDigits[0];
    }
  }

  // Check ordinal choice ("first", "1", "second", "2")
  if (/^(?:first|1st|one|1|pahla|पहला)$/i.test(q) && candidates[0]) {
    return candidates[0];
  }
  if (/^(?:second|2nd|two|2|dusra|दूसरा)$/i.test(q) && candidates[1]) {
    return candidates[1];
  }

  // Check exact full legal name or UPI ID match
  const exactFull = candidates.filter(
    (c) => c.legalName.toLowerCase() === q || c.upiId.toLowerCase() === q
  );
  if (exactFull.length === 1) return exactFull[0];

  // Check partial/substring match that uniquely identifies one candidate (both directions for "Yes, it is Ramesh Kumar")
  const partial = candidates.filter(
    (c) =>
      c.legalName.toLowerCase().includes(q) ||
      c.customNickname.toLowerCase().includes(q) ||
      c.upiId.toLowerCase().includes(q) ||
      q.includes(c.legalName.toLowerCase()) ||
      (c.customNickname.length >= 3 && q.includes(c.customNickname.toLowerCase()))
  );
  if (partial.length === 1) return partial[0];
  if (partial.length > 1) return null;

  // Token-level distinguishing match (e.g. user says "Venkat" or "Kumar" or "the Venkat one")
  const tokens = q.split(/\s+/).filter((t) => t.length >= 2);
  for (const tok of tokens) {
    const byTok = candidates.filter(
      (c) =>
        c.legalName.toLowerCase().includes(tok) ||
        c.customNickname.toLowerCase().includes(tok) ||
        c.upiId.toLowerCase().includes(tok)
    );
    if (byTok.length === 1) return byTok[0];
  }

  return null;
}

export function findContactBySpokenName(query: string): SavedContact | undefined {
  const q = query.trim();
  if (!q) return undefined;
  const { matches } = resolveContactMatches(q, loadContacts());
  return matches.length === 1 ? matches[0] : matches[0];
}

export function saveOrRenameContact(params: {
  upiId: string;
  customNickname: string;
  legalName: string;
  phoneNumber?: string;
  lastPaidAmount?: number;
  incrementPaymentCount?: boolean;
  minPaymentCount?: number;
  blocked?: boolean;
}): SavedContact {
  const contacts = loadContacts();
  const normalizedUpi = params.upiId.trim().toLowerCase();
  const idx = contacts.findIndex((c) => c.upiId.toLowerCase() === normalizedUpi);
  const existing = idx >= 0 ? contacts[idx] : undefined;
  const computedCount =
    (existing?.paymentCount ?? 0) + (params.incrementPaymentCount ? 1 : 0);

  const updated: SavedContact = {
    upiId: normalizedUpi,
    customNickname: params.customNickname.trim(),
    legalName: params.legalName.trim() || existing?.legalName || normalizedUpi,
    phoneNumber: params.phoneNumber ?? existing?.phoneNumber,
    lastPaidAmount: params.lastPaidAmount ?? existing?.lastPaidAmount ?? 0,
    paymentCount: Math.max(params.minPaymentCount ?? 0, computedCount),
    updatedAt: new Date().toISOString(),
    blocked: params.blocked ?? existing?.blocked ?? false,
  };

  if (idx >= 0) {
    contacts[idx] = updated;
  } else {
    contacts.unshift(updated);
  }

  saveContacts(contacts);
  setLastInteractedContact(normalizedUpi, updated.legalName, updated.lastPaidAmount);
  return updated;
}

export function setContactBlockedStatus(
  upiId: string,
  blocked: boolean
): SavedContact | undefined {
  const contacts = loadContacts();
  const normalizedUpi = upiId.trim().toLowerCase();
  const idx = contacts.findIndex((c) => c.upiId.toLowerCase() === normalizedUpi);
  if (idx < 0) return undefined;
  const updated: SavedContact = {
    ...contacts[idx],
    blocked,
    updatedAt: new Date().toISOString(),
  };
  contacts[idx] = updated;
  saveContacts(contacts);
  return updated;
}

export function recordPaymentForSavedContact(upiId: string, amount: number): SavedContact | undefined {
  const contacts = loadContacts();
  const idx = contacts.findIndex((c) => c.upiId.toLowerCase() === upiId.trim().toLowerCase());
  if (idx < 0) return undefined;
  const updated: SavedContact = {
    ...contacts[idx],
    lastPaidAmount: amount,
    paymentCount: contacts[idx].paymentCount + 1,
    updatedAt: new Date().toISOString(),
  };
  contacts[idx] = updated;
  saveContacts(contacts);
  return updated;
}

export function deleteContact(upiId: string): SavedContact[] {
  const normalized = upiId.trim().toLowerCase();
  const filtered = loadContacts().filter((c) => c.upiId.toLowerCase() !== normalized);
  saveContacts(filtered);
  return filtered;
}

export function setLastInteractedContact(
  upiId: string,
  legalName: string,
  lastAmount: number
): void {
  try {
    localStorage.setItem(
      LAST_INTERACTED_KEY,
      JSON.stringify({ upiId: upiId.trim().toLowerCase(), legalName, lastAmount })
    );
  } catch {
    // Ignore storage error
  }
}

export function getLastInteractedContact(): {
  upiId: string;
  legalName: string;
  lastAmount: number;
} | null {
  try {
    const raw = localStorage.getItem(LAST_INTERACTED_KEY);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function resetContactsToDemo(): SavedContact[] {
  saveContacts([...INITIAL_SEEDED_CONTACTS]);
  try {
    localStorage.removeItem(LAST_INTERACTED_KEY);
  } catch {
    // Ignore
  }
  return [...INITIAL_SEEDED_CONTACTS];
}

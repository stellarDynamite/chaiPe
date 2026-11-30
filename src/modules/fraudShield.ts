import { FraudAssessment, ParsedUpiPayload } from '../types';
import { getContactByUpiId, getTrustedMerchant } from './contactDirectory';

const UPI_ID_REGEX = /^[a-zA-Z0-9._-]{2,64}@[a-zA-Z0-9]{2,32}$/;
const SUSPICIOUS_HANDLE_PATTERNS = [
  /unknown/i,
  /temp\d+/i,
  /fraud/i,
  /scam/i,
  /lottery/i,
  /prize/i,
  /reward/i,
  /offer\d+/i,
  /cashback\d+/i,
  /@upi$/i,
];

export function parseUpiUri(raw: string): { payload: ParsedUpiPayload | null; error?: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { payload: null, error: 'Empty QR code payload.' };
  }

  if (!trimmed.toLowerCase().startsWith('upi://pay?')) {
    return {
      payload: null,
      error: 'Not a valid UPI payment link (must begin with upi://pay?).',
    };
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmed.replace(/^upi:\/\//i, 'https://'));
  } catch {
    return { payload: null, error: 'Malformed UPI URI syntax.' };
  }

  const pa = parsedUrl.searchParams.get('pa')?.trim() ?? '';
  const pn = parsedUrl.searchParams.get('pn')?.trim() ?? '';
  const amRaw = parsedUrl.searchParams.get('am')?.trim();
  const cu = (parsedUrl.searchParams.get('cu')?.trim() || 'INR').toUpperCase();
  const tn = parsedUrl.searchParams.get('tn')?.trim() || undefined;

  if (!pa || !UPI_ID_REGEX.test(pa)) {
    return { payload: null, error: 'Missing or invalid recipient UPI ID (pa).' };
  }

  if (cu !== 'INR') {
    return { payload: null, error: `Unsupported currency "${cu}". Only INR is allowed.` };
  }

  let prefilledAmount: number | undefined;
  if (amRaw !== undefined && amRaw !== '') {
    const parsedAmount = Number(amRaw);
    if (!Number.isFinite(parsedAmount) || parsedAmount <= 0 || parsedAmount > 100000) {
      return { payload: null, error: 'Invalid pre-filled payment amount in QR code.' };
    }
    prefilledAmount = Math.round(parsedAmount * 100) / 100;
  }

  return {
    payload: {
      raw: trimmed,
      upiId: pa.toLowerCase(),
      legalName: pn || pa,
      prefilledAmount,
      currency: cu,
      note: tn,
    },
  };
}

export function evaluateFraudRisk(
  rawQr: string,
  options?: { previousUpiIdInSession?: string }
): FraudAssessment {
  const { payload, error } = parseUpiUri(rawQr);

  if (!payload) {
    return {
      status: 'BLOCKED',
      reasons: [error || 'Malformed or invalid UPI QR code.'],
      spokenAdvisory: `Blocked! This QR code is invalid or malformed. ${error || ''} I cannot process a payment to this code.`,
      payload: null,
    };
  }

  const savedContact = getContactByUpiId(payload.upiId);
  if (savedContact?.blocked) {
    return {
      status: 'BLOCKED',
      reasons: [`${savedContact.customNickname} (${payload.legalName}) is blocked in your contacts.`],
      spokenAdvisory: `Security alert! ${savedContact.customNickname} (${payload.legalName}) is blocked. Say "Unblock ${savedContact.customNickname}" if you want to pay them again.`,
      payload,
      savedContact,
    };
  }
  const trustedMerchant = getTrustedMerchant(payload.upiId);
  const reasons: string[] = [];

  // Mid-session QR switch check
  if (
    options?.previousUpiIdInSession &&
    options.previousUpiIdInSession.toLowerCase() !== payload.upiId.toLowerCase()
  ) {
    reasons.push(
      `QR recipient changed mid-session from ${options.previousUpiIdInSession} to ${payload.upiId}.`
    );
  }

  // Suspicious handle / generic unverified pattern
  const suspiciousHandle = SUSPICIOUS_HANDLE_PATTERNS.some((re) => re.test(payload.upiId));
  if (suspiciousHandle && !savedContact && !trustedMerchant) {
    reasons.push(`Suspicious or unverified UPI handle (${payload.upiId}).`);
  }

  // Pre-filled amount warning (common QR scam vector where merchant embeds ₹2500+)
  if (payload.prefilledAmount !== undefined) {
    reasons.push(
      `This QR code already has a pre-filled amount of ₹${payload.prefilledAmount} embedded inside it.`
    );
  }

  // High pre-filled amount or mid-session switch or suspicious handle + prefill -> WARNING
  if (reasons.length > 0 && (!trustedMerchant || options?.previousUpiIdInSession)) {
    const label = savedContact
      ? `${savedContact.customNickname} (${payload.legalName})`
      : payload.legalName;

    return {
      status: 'WARNING',
      reasons,
      spokenAdvisory: `Fraud Warning for ${label}. ${reasons.join(' ')} Please verify carefully before paying.`,
      payload,
      savedContact,
      trustedMatch: trustedMerchant?.legalName,
    };
  }

  // Matched saved contact or local trusted merchant registry -> VERIFIED
  if (savedContact || trustedMerchant) {
    const matchedReasons: string[] = [];
    if (savedContact) {
      matchedReasons.push(`Matched your saved contact "${savedContact.customNickname}".`);
    }
    if (trustedMerchant) {
      matchedReasons.push(`Matched local trusted merchant registry (${trustedMerchant.legalName}).`);
    }

    const spokenAdvisory = savedContact
      ? `Trusted saved contact: ${savedContact.customNickname} (${payload.legalName}). Last paid ₹${savedContact.lastPaidAmount}.`
      : `Verified merchant: ${payload.legalName}, UPI ID ${payload.upiId}.`;

    return {
      status: 'VERIFIED',
      reasons: matchedReasons,
      spokenAdvisory,
      payload,
      savedContact,
      trustedMatch: trustedMerchant?.legalName,
    };
  }

  // Valid UPI URI, but unknown identity -> UNVERIFIED with explicit disclosure
  return {
    status: 'UNVERIFIED',
    reasons: [
      'Valid UPI format, but this recipient is not in your saved contacts or local trusted registry.',
      'Identity cannot be independently confirmed without an authoritative bank NPCI registry.',
    ],
    spokenAdvisory: `Unverified recipient: ${payload.legalName}, UPI ID ${payload.upiId}. Note: this app cannot independently confirm identity without an authoritative bank registry. Proceed only if you trust the person in front of you.`,
    payload,
  };
}

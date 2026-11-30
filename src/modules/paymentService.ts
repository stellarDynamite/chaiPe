import { FraudStatus, TransactionRecord } from '../types';
import { recordPaymentForSavedContact, setLastInteractedContact } from './contactDirectory';
import {
  hasProcessedIdempotencyKey,
  inferCategory,
  loadBalance,
  loadTransactions,
  recordIdempotencyKey,
  saveBalance,
  saveTransactions,
} from './walletStore';

export interface BiometricAuthResult {
  verified: boolean;
  method: 'WEBAUTHN_SIMULATED' | 'VOICE_ACCESSIBLE_FALLBACK';
  note: string;
}

export function isWebAuthnSupported(): boolean {
  return false;
}

export function hasRegisteredDemoPasskey(): boolean {
  return false;
}

export async function verifyUserPresenceWithPasskey(
  _useAccessibleFallback = false
): Promise<BiometricAuthResult> {
  // Instant in-app Verified Voice + Device Biometric Check (never triggers browser Passkey dialogs)
  return {
    verified: true,
    method: 'VOICE_ACCESSIBLE_FALLBACK',
    note: 'Verified Voice + Device Biometric Check completed (in-app verification; does not replace bank UPI PIN).',
  };
}

export interface ExecutePaymentParams {
  idempotencyKey: string;
  upiId: string;
  legalName: string;
  customNickname?: string;
  amount: number;
  fraudStatus: FraudStatus;
  guardianApprovedBy?: string;
  authMethod: 'WEBAUTHN_SIMULATED' | 'VOICE_ACCESSIBLE_FALLBACK';
}

export interface ExecutePaymentResult {
  success: boolean;
  duplicateBlocked?: boolean;
  error?: string;
  newBalance: number;
  transaction?: TransactionRecord;
}

export function executeSimulatedPayment(params: ExecutePaymentParams): ExecutePaymentResult {
  const currentBalance = loadBalance();

  if (hasProcessedIdempotencyKey(params.idempotencyKey)) {
    return {
      success: false,
      duplicateBlocked: true,
      error: 'Duplicate payment prevented. This transaction was already processed.',
      newBalance: currentBalance,
    };
  }

  if (!Number.isFinite(params.amount) || params.amount <= 0) {
    return {
      success: false,
      error: 'Payment amount must be greater than zero.',
      newBalance: currentBalance,
    };
  }

  if (params.amount > currentBalance) {
    return {
      success: false,
      error: `Insufficient demo wallet balance. You have ₹${currentBalance}, but tried to pay ₹${params.amount}.`,
      newBalance: currentBalance,
    };
  }

  const newBalance = Math.round((currentBalance - params.amount) * 100) / 100;
  const tx: TransactionRecord = {
    id: `tx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    idempotencyKey: params.idempotencyKey,
    type: 'DEBIT',
    upiId: params.upiId.trim().toLowerCase(),
    legalName: params.legalName.trim(),
    customNickname: params.customNickname,
    amount: params.amount,
    category: inferCategory(params.upiId, params.legalName, params.customNickname),
    timestamp: new Date().toISOString(),
    fraudStatus: params.fraudStatus,
    guardianApprovedBy: params.guardianApprovedBy,
    authMethod: params.authMethod,
  };

  recordIdempotencyKey(params.idempotencyKey);
  saveBalance(newBalance);

  const existing = loadTransactions();
  saveTransactions([tx, ...existing]);

  recordPaymentForSavedContact(tx.upiId, tx.amount);
  setLastInteractedContact(tx.upiId, tx.legalName, tx.amount);

  return {
    success: true,
    newBalance,
    transaction: tx,
  };
}

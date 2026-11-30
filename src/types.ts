export type VoiceEngineState = 'DORMANT' | 'LISTENING' | 'PROCESSING';

export type SpeechSpeed = 'slow' | 'normal' | 'fast';

export type FraudStatus = 'VERIFIED' | 'UNVERIFIED' | 'WARNING' | 'BLOCKED';

export type IntentType =
  | 'SCAN_QR'
  | 'CHECK_BALANCE'
  | 'VIEW_EXPENSES'
  | 'QUERY_PERSON_EXPENSES'
  | 'OPEN_PASSBOOK'
  | 'READ_TRANSACTIONS'
  | 'STOP_READING'
  | 'CLOSE_VIEW'
  | 'INITIATE_PAYMENT'
  | 'DISAMBIGUATE_CONTACT'
  | 'RESOLVE_DISAMBIGUATION'
  | 'CONFIRM_PAYMENT'
  | 'CANCEL_PAYMENT'
  | 'RENAME_CONTACT'
  | 'BLOCK_CONTACT'
  | 'UNBLOCK_CONTACT'
  | 'SET_GUARDIAN_LIMIT'
  | 'REPEAT_LAST'
  | 'STOP_LISTENING'
  | 'ACTIVATE_WAKE_WORD'
  | 'HELP'
  | 'GENERAL_HELP'
  | 'SMALL_TALK'
  | 'CASUAL_CHATTER'
  | 'UNKNOWN';

export type ExpenseQueryKind = 'TODAY' | 'WEEK' | 'CATEGORY' | 'HIGHEST' | 'SUMMARY';

export type TransactionPhase =
  | 'IDLE'
  | 'SCANNING_QR'
  | 'QR_SCANNED_AWAITING_AMOUNT'
  | 'AWAITING_PAYMENT_AMOUNT'
  | 'AWAITING_PAYMENT_RECIPIENT'
  | 'AWAITING_CONFIRMATION'
  | 'AWAITING_GUARDIAN_APPROVAL'
  | 'AUTHENTICATING_BIOMETRIC'
  | 'PAYMENT_PROCESSING'
  | 'PAYMENT_SUCCEEDED_OFFER_RENAME'
  | 'AWAITING_RENAME_INPUT'
  | 'DISAMBIGUATE_CONTACT'
  | 'DISAMBIGUATE_QUERY_CONTACT'
  | 'DISAMBIGUATE_PAYMENT_CONTACT'
  | 'ERROR_RECOVERY';

export interface SavedContact {
  upiId: string;
  customNickname: string;
  legalName: string;
  phoneNumber?: string;
  lastPaidAmount: number;
  paymentCount: number;
  updatedAt: string;
  blocked?: boolean;
}

export interface ParsedUpiPayload {
  raw: string;
  upiId: string;
  legalName: string;
  prefilledAmount?: number;
  currency: string;
  note?: string;
}

export interface FraudAssessment {
  status: FraudStatus;
  reasons: string[];
  spokenAdvisory: string;
  payload: ParsedUpiPayload | null;
  trustedMatch?: string;
  savedContact?: SavedContact;
}

export interface TransactionRecord {
  id: string;
  idempotencyKey: string;
  type?: 'DEBIT';
  upiId: string;
  legalName: string;
  customNickname?: string;
  amount: number;
  category: string;
  timestamp: string;
  fraudStatus: FraudStatus;
  guardianApprovedBy?: string;
  authMethod: 'WEBAUTHN_SIMULATED' | 'VOICE_ACCESSIBLE_FALLBACK';
}

export interface GuardianConfig {
  enabled: boolean;
  limit: number;
  guardianName: string;
}

export interface GuardianApprovalRequest {
  id: string;
  idempotencyKey: string;
  upiId: string;
  recipientDisplay: string;
  legalName: string;
  customNickname?: string;
  amount: number;
  limitAtRequest: number;
  fraudStatus: FraudStatus;
  fraudReasons: string[];
  createdAt: string;
  status: 'PENDING' | 'APPROVED' | 'DECLINED';
}

export interface IntentResult {
  intent: IntentType;
  rawText: string;
  normalizedText: string;
  amount?: number;
  invalidAmountReason?: 'ZERO' | 'NEGATIVE';
  recipientQuery?: string;
  targetContactQuery?: string;
  personQuery?: string;
  nickname?: string;
  guardianLimit?: number;
  transactionCount?: number;
  closeTarget?: 'passbook' | 'qr' | 'guardian' | 'contacts' | 'settings' | 'any';
  cameraAction?: 'start' | 'stop';
  expenseQueryKind?: ExpenseQueryKind;
  expenseCategory?: string;
  accidentalPaymentBlocked?: boolean;
  accidentalReason?: string;
  hadWakeWord?: boolean;
  wakeWordMissing?: boolean;
  potentialIntent?: IntentType;
  activateMic?: boolean;
  greetingPrefix?: string;
  conversationalReply?: string;
  confidence: number;
}

export interface ConversationMessage {
  id: string;
  sender: 'USER' | 'CHAI' | 'SYSTEM' | 'GUARDIAN';
  text: string;
  privateSensitive?: boolean;
  timestamp: string;
}

export interface DemoQrPreset {
  id: string;
  label: string;
  shortDesc: string;
  payload: string;
  expectedBadge: FraudStatus;
}

export interface PendingPaymentDraft {
  idempotencyKey: string;
  upiId: string;
  legalName: string;
  customNickname?: string;
  amount?: number;
  fraudAssessment: FraudAssessment;
  confirmationStartedAt?: number;
  confirmationExpiresAt?: number;
  guardianApprovalId?: string;
  sourcePresetId?: string;
}

export type AiNluIntent =
  | 'INITIATE_PAYMENT'
  | 'DISAMBIGUATE_CONTACT'
  | 'RESOLVE_DISAMBIGUATION'
  | 'CONFIRM_PAYMENT'
  | 'CANCEL_PAYMENT'
  | 'SCAN_QR'
  | 'CHECK_BALANCE'
  | 'READ_TRANSACTIONS'
  | 'QUERY_EXPENSES'
  | 'RENAME_CONTACT'
  | 'BLOCK_CONTACT'
  | 'UNBLOCK_CONTACT'
  | 'SET_GUARDIAN_LIMIT'
  | 'CLOSE_VIEW'
  | 'STOP_READING'
  | 'GENERAL_HELP'
  | 'CASUAL_CHATTER'
  | 'UNKNOWN';

export type AiConversationState =
  | 'IDLE'
  | 'SCANNING_QR'
  | 'QR_SCANNED_AWAITING_AMOUNT'
  | 'AWAITING_PAYMENT_AMOUNT'
  | 'AWAITING_PAYMENT_RECIPIENT'
  | 'AWAITING_CONTACT_DISAMBIGUATION'
  | 'AWAITING_PAYMENT_CONFIRMATION'
  | 'AWAITING_GUARDIAN_APPROVAL'
  | 'PASSBOOK_OPEN'
  | 'PAYMENT_SUCCEEDED_OFFER_RENAME'
  | 'AWAITING_RENAME_INPUT'
  | 'ERROR_RECOVERY';

export interface AiNluContactSummary {
  id: string;
  nickname: string;
  legalName: string;
  upiId: string;
  phoneLast4: string | null;
  lastPaidAmount?: number;
  blocked?: boolean;
}

export interface AiConversationTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface AiNluPendingContext {
  state?: AiConversationState;
  disambiguationType?: 'PAYMENT' | 'QUERY' | 'RENAME' | 'BLOCK' | 'UNBLOCK' | null;
  pendingAmount?: number | null;
  pendingRecipient?: AiNluContactSummary | null;
  pendingRecipientId?: string | null;
  pendingNewNickname?: string | null;
  disambiguationCandidates?: string[];
  targetQuery?: string | null;
  newNickname?: string | null;
  candidateContacts: AiNluContactSummary[];
  activeDraft?: {
    upiId: string;
    recipientLabel: string;
    amount: number | null;
  } | null;
}

export interface AiNluLedgerSummary {
  balance: number;
  guardianLimit: number;
  guardianName: string;
  recentTransactions: Array<{
    amount: number;
    recipient: string;
    upiId: string;
    category: string;
    timestamp: string;
  }>;
}

export interface AiNluRequestContext {
  userUtterance: string;
  currentConversationState: AiConversationState;
  conversationHistory?: AiConversationTurn[];
  pendingContext: AiNluPendingContext;
  savedContacts: AiNluContactSummary[];
  walletAndLedgerSummary: AiNluLedgerSummary;
}

export interface AiNluResponse {
  intent: AiNluIntent;
  resolvedContactId: string | null;
  disambiguationCandidates: string[];
  pendingAction?: 'PAYMENT' | 'RENAME' | 'BLOCK' | 'UNBLOCK' | 'QUERY' | null;
  amount: number | null;
  invalidAmountReason?: 'ZERO' | 'NEGATIVE' | null;
  recipientName?: string | null;
  newNickname: string | null;
  newLimit: number | null;
  transactionCount: number | null;
  spokenResponse: string;
}

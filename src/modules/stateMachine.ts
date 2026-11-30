import {
  AiConversationState,
  AiConversationTurn,
  AiNluContactSummary,
  AiNluRequestContext,
  AiNluResponse,
  FraudAssessment,
  GuardianApprovalRequest,
  GuardianConfig,
  IntentResult,
  PendingPaymentDraft,
  SavedContact,
  TransactionPhase,
  TransactionRecord,
} from '../types';
import {
  findContactBySpokenName,
  findMatchingContacts,
  formatContactOptionForSpeech,
  getContactByUpiId,
  getLastInteractedContact,
  loadContacts,
  resolveDisambiguatedContact,
  saveOrRenameContact,
  setContactBlockedStatus,
  setLastInteractedContact,
} from './contactDirectory';
import { resolveContactMatches } from './contactResolver';
import {
  analyzeExpenses,
  computePersonExpenseSummary,
  findPersonExpenseCandidates,
} from './expenseAnalytics';
import { evaluateFraudRisk } from './fraudShield';
import {
  createGuardianApprovalRequest,
  requiresGuardianApproval,
} from './guardianService';
import {
  classifyIntent,
  detectInvalidPaymentAmount,
  extractRecipientFromPayment,
  isStartCameraCommand,
  isStopCameraCommand,
} from './intentClassifier';
import { executeSimulatedPayment } from './paymentService';
import {
  loadBalance,
  loadTransactions,
  syncNicknameToTransactions,
} from './walletStore';

export const CONFIRMATION_TIMEOUT_MS = 30_000;

export interface MachineEffect {
  speak: string;
  criticalSpeech?: boolean;
  privateSensitive?: boolean;
  publicReceipt?: boolean;
  publicReceiptAmount?: number;
  openQrDrawer?: boolean;
  closeQrDrawer?: boolean;
  startCamera?: boolean;
  stopCamera?: boolean;
  openGuardianDrawer?: boolean;
  closeGuardianDrawer?: boolean;
  closeView?: boolean;
  closeTarget?: IntentResult['closeTarget'];
  openTab?: 'home' | 'contacts' | 'expenses' | 'settings';
  readTransactionsCount?: number;
  stopReading?: boolean;
  requireBiometricAuth?: boolean;
  activateMic?: boolean;
  stopListening?: boolean;
  repeatLast?: boolean;
  onBalanceOrLedgerChanged?: boolean;
  onContactsChanged?: boolean;
  onGuardianConfigChanged?: GuardianConfig;
}

export interface StateMachineSnapshot {
  phase: TransactionPhase;
  draft: PendingPaymentDraft | null;
  pendingRecipient: SavedContact | null;
  pendingRequestedAmount: number | null;
  lastMissingRecipient: string | null;
  guardianRequest: GuardianApprovalRequest | null;
  lastCompletedTx: TransactionRecord | null;
  pendingDisambiguation: {
    action?: 'RENAME' | 'BLOCK' | 'UNBLOCK';
    targetQuery: string;
    newNickname?: string;
    candidates: SavedContact[];
  } | null;
  pendingQueryDisambiguation: {
    targetQuery: string;
    candidates: SavedContact[];
  } | null;
  pendingPaymentDisambiguation: {
    amount: number | null;
    recipientQuery: string;
    candidates: SavedContact[];
  } | null;
  lastError: string | null;
}

export function createInitialSnapshot(): StateMachineSnapshot {
  return {
    phase: 'IDLE',
    draft: null,
    pendingRecipient: null,
    pendingRequestedAmount: null,
    lastMissingRecipient: null,
    guardianRequest: null,
    lastCompletedTx: null,
    pendingDisambiguation: null,
    pendingQueryDisambiguation: null,
    pendingPaymentDisambiguation: null,
    lastError: null,
  };
}

function makeIdempotencyKey(): string {
  return `idem_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function formatRecipientLabel(legalName: string, customNickname?: string): string {
  if (
    customNickname &&
    customNickname.trim().toLowerCase() !== legalName.trim().toLowerCase()
  ) {
    return `${customNickname} (${legalName})`;
  }
  return customNickname || legalName;
}

function withGreetingPrefix(speak: string, greetingPrefix?: string): string {
  if (!speak || !greetingPrefix) return speak;
  return `${greetingPrefix} ${speak}`;
}

function withWakeActivation(
  result: { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult },
  intent: IntentResult
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  if (
    intent.activateMic &&
    !result.effect.stopListening &&
    intent.intent !== 'CANCEL_PAYMENT' &&
    !intent.accidentalPaymentBlocked
  ) {
    return {
      ...result,
      effect: { ...result.effect, activateMic: true },
    };
  }
  return result;
}

function abortActiveFlow(snapshot: StateMachineSnapshot): {
  next: StateMachineSnapshot;
  hadPendingPayment: boolean;
  hadGuardianPending: boolean;
} {
  const hadPendingPayment = Boolean(
    snapshot.draft ||
      snapshot.pendingRecipient ||
      snapshot.pendingRequestedAmount ||
      snapshot.pendingPaymentDisambiguation ||
      snapshot.guardianRequest ||
      snapshot.phase === 'QR_SCANNED_AWAITING_AMOUNT' ||
      snapshot.phase === 'AWAITING_PAYMENT_AMOUNT' ||
      snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' ||
      snapshot.phase === 'AWAITING_CONFIRMATION' ||
      snapshot.phase === 'AWAITING_GUARDIAN_APPROVAL' ||
      snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT'
  );
  const hadGuardianPending = Boolean(
    snapshot.guardianRequest || snapshot.phase === 'AWAITING_GUARDIAN_APPROVAL'
  );
  if (snapshot.phase === 'IDLE') {
    return { next: snapshot, hadPendingPayment: false, hadGuardianPending: false };
  }
  return {
    next: {
      ...createInitialSnapshot(),
      lastCompletedTx: snapshot.lastCompletedTx,
    },
    hadPendingPayment,
    hadGuardianPending,
  };
}

function buildAwaitingPaymentRecipientResult(
  snapshot: StateMachineSnapshot,
  missingName: string,
  payAmount: number,
  intent: IntentResult
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const balance = loadBalance();
  if (payAmount > balance) {
    return {
      next: snapshot,
      intent,
      effect: {
        speak: `Insufficient demo balance. You have ₹${balance}, cannot pay ₹${payAmount}.`,
        privateSensitive: true,
        closeQrDrawer: true,
      },
    };
  }

  return {
    next: {
      ...createInitialSnapshot(),
      lastCompletedTx: snapshot.lastCompletedTx,
      phase: 'AWAITING_PAYMENT_RECIPIENT',
      pendingRequestedAmount: payAmount,
      lastMissingRecipient: missingName,
    },
    intent,
    effect: {
      speak: `I couldn't find ${missingName} in your contacts. Who would you like to pay ₹${payAmount} to instead?`,
      privateSensitive: true,
      closeQrDrawer: true,
    },
  };
}

function buildAwaitingPaymentAmountResult(
  snapshot: StateMachineSnapshot,
  contact: SavedContact,
  intent: IntentResult
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const label = contact.customNickname || contact.legalName;
  if (contact.blocked) {
    return {
      next: createInitialSnapshot(),
      intent,
      effect: {
        speak: `Security alert: ${formatRecipientLabel(
          contact.legalName,
          contact.customNickname
        )} is blocked. Future payments to them are disabled. Say "Unblock ${label}" if you trust them.`,
        criticalSpeech: true,
        privateSensitive: true,
        closeQrDrawer: true,
      },
    };
  }

  return {
    next: {
      ...createInitialSnapshot(),
      lastCompletedTx: snapshot.lastCompletedTx,
      phase: 'AWAITING_PAYMENT_AMOUNT',
      pendingRecipient: contact,
    },
    intent,
    effect: {
      speak: `How much would you like to pay ${label}?`,
      privateSensitive: true,
      closeQrDrawer: true,
    },
  };
}

function formatShortPaymentDisambiguation(
  queryLabel: string,
  candidates: SavedContact[]
): string {
  const names = candidates.map((c) => c.legalName).join(' or ');
  return `Which ${queryLabel}: ${names}?`;
}

function buildContactPaymentDraftResult(
  snapshot: StateMachineSnapshot,
  contact: SavedContact,
  payAmount: number,
  guardianConfig: GuardianConfig,
  intent: IntentResult,
  now: number
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const displayName = contact.customNickname || contact.legalName;
  const fullLabel = formatRecipientLabel(contact.legalName, contact.customNickname);
  if (contact.blocked) {
    return {
      next: createInitialSnapshot(),
      intent,
      effect: {
        speak: `Security alert: ${fullLabel} is blocked. Future payments to them are disabled. Say "Unblock ${displayName}" if you trust them.`,
        criticalSpeech: true,
        privateSensitive: true,
        closeQrDrawer: true,
      },
    };
  }

  const balance = loadBalance();
  if (payAmount > balance) {
    return {
      next: snapshot,
      intent,
      effect: {
        speak: `Insufficient demo balance. You have ₹${balance}, cannot pay ₹${payAmount}.`,
        privateSensitive: true,
        closeQrDrawer: true,
      },
    };
  }

  const assessment: FraudAssessment = {
    status: 'VERIFIED',
    reasons: [`Matched your saved contact "${displayName}".`],
    spokenAdvisory: `Saved contact: ${fullLabel}.`,
    payload: {
      raw: `upi://pay?pa=${contact.upiId}&pn=${encodeURIComponent(contact.legalName)}&cu=INR`,
      upiId: contact.upiId,
      legalName: contact.legalName,
      currency: 'INR',
    },
    savedContact: contact,
  };

  const newDraft: PendingPaymentDraft = {
    idempotencyKey: makeIdempotencyKey(),
    upiId: contact.upiId,
    legalName: contact.legalName,
    customNickname: contact.customNickname,
    amount: payAmount,
    fraudAssessment: assessment,
    confirmationStartedAt: now,
    confirmationExpiresAt: now + CONFIRMATION_TIMEOUT_MS,
  };

  const guardianNote = requiresGuardianApproval(payAmount, guardianConfig)
    ? ` This exceeds your ₹${guardianConfig.limit} limit and will require ${guardianConfig.guardianName}'s approval.`
    : '';

  return {
    next: {
      ...createInitialSnapshot(),
      phase: 'AWAITING_CONFIRMATION',
      draft: newDraft,
      pendingRecipient: contact,
      pendingRequestedAmount: payAmount,
    },
    intent,
    effect: {
      speak: `Okay, I found ${displayName}. Do you confirm that I should pay ₹${payAmount} to him?${guardianNote}`,
      criticalSpeech: true,
      privateSensitive: true,
      closeQrDrawer: true,
    },
  };
}

function transitionCore(
  snapshot: StateMachineSnapshot,
  context: {
    guardianConfig: GuardianConfig;
    seniorGuidedMode: boolean;
    now?: number;
  },
  intent: IntentResult
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const now = context.now ?? Date.now();

  // Check confirmation expiry first if user is trying to confirm
  if (
    snapshot.phase === 'AWAITING_CONFIRMATION' &&
    snapshot.draft?.confirmationExpiresAt &&
    now > snapshot.draft.confirmationExpiresAt &&
    intent.intent === 'CONFIRM_PAYMENT'
  ) {
    return {
      next: {
        ...createInitialSnapshot(),
        lastError: 'Confirmation timed out after 30 seconds.',
      },
      intent,
      effect: {
        speak:
          'Your 30-second payment confirmation window expired for safety. The payment has been cancelled. Scan again when ready.',
      },
    };
  }

  // Wake Word Missing (Alexa/Siri style ambient speech guard)
  if (intent.wakeWordMissing) {
    return {
      next: snapshot,
      intent,
      effect: {
        speak: '',
      },
    };
  }

  // Accidental Payment Guard
  if (intent.accidentalPaymentBlocked) {
    return {
      next: snapshot,
      intent,
      effect: {
        speak: `Safety guard active: ${intent.accidentalReason} I did not start a payment. If you want to pay right now, say "Abhi 500 bhejo" or "Pay 500 rupees now".`,
        criticalSpeech: true,
      },
    };
  }

  switch (intent.intent) {
    case 'ACTIVATE_WAKE_WORD': {
      return {
        next: snapshot,
        intent,
        effect: {
          speak: context.seniorGuidedMode
            ? "Yes, I'm listening. Tell me if you want to scan a QR code, check your balance, or make a payment."
            : "Yes, I'm listening.",
          activateMic: true,
        },
      };
    }

    case 'STOP_LISTENING': {
      return {
        next: snapshot,
        intent,
        effect: {
          speak: 'Going to sleep. Say Suno Chai whenever you need me.',
          stopListening: true,
        },
      };
    }

    case 'STOP_READING': {
      return {
        next: snapshot,
        intent,
        effect: {
          speak: 'Stopped reading transactions.',
          stopReading: true,
        },
      };
    }

    case 'CLOSE_VIEW': {
      if (intent.cameraAction === 'stop') {
        return {
          next: snapshot,
          intent,
          effect: {
            speak: 'Live camera stopped.',
            stopCamera: true,
          },
        };
      }
      const shouldReset =
        snapshot.phase === 'SCANNING_QR' ||
        snapshot.phase === 'DISAMBIGUATE_CONTACT' ||
        snapshot.phase === 'DISAMBIGUATE_QUERY_CONTACT' ||
        snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' ||
        snapshot.phase === 'ERROR_RECOVERY';
      return {
        next: shouldReset ? createInitialSnapshot() : snapshot,
        intent,
        effect: {
          speak: '',
          closeView: true,
          closeTarget: intent.closeTarget ?? 'any',
        },
      };
    }

    case 'OPEN_PASSBOOK': {
      const aborted = abortActiveFlow(snapshot);
      return withWakeActivation(
        {
          next: aborted.next,
          intent,
          effect: {
            speak: intent.transactionCount ? '' : 'Opening Passbook and History.',
            openTab: 'expenses',
            readTransactionsCount: intent.transactionCount,
            closeQrDrawer: aborted.hadPendingPayment || snapshot.phase === 'SCANNING_QR',
            closeGuardianDrawer: aborted.hadGuardianPending,
          },
        },
        intent
      );
    }

    case 'READ_TRANSACTIONS': {
      const aborted = abortActiveFlow(snapshot);
      return withWakeActivation(
        {
          next: aborted.next,
          intent,
          effect: {
            speak: '',
            openTab: 'expenses',
            readTransactionsCount: intent.transactionCount ?? 5,
            closeQrDrawer: aborted.hadPendingPayment || snapshot.phase === 'SCANNING_QR',
            closeGuardianDrawer: aborted.hadGuardianPending,
          },
        },
        intent
      );
    }

    case 'REPEAT_LAST': {
      return {
        next: snapshot,
        intent,
        effect: {
          speak: '',
          repeatLast: true,
        },
      };
    }

    case 'CHECK_BALANCE': {
      const balance = loadBalance();
      const aborted = abortActiveFlow(snapshot);
      const cancelNote = aborted.hadPendingPayment ? 'Cancelled pending payment. ' : '';
      return withWakeActivation(
        {
          next: aborted.next,
          intent,
          effect: {
            speak: withGreetingPrefix(
              `${cancelNote}Your ChaiPe demo wallet balance is ₹${balance}.`,
              intent.greetingPrefix
            ),
            privateSensitive: true,
            closeQrDrawer: aborted.hadPendingPayment || snapshot.phase === 'SCANNING_QR',
            closeGuardianDrawer: aborted.hadGuardianPending,
          },
        },
        intent
      );
    }

    case 'QUERY_PERSON_EXPENSES': {
      const txs = loadTransactions();

      // Clarifying a pending DISAMBIGUATE_QUERY_CONTACT question
      if (snapshot.phase === 'DISAMBIGUATE_QUERY_CONTACT' && snapshot.pendingQueryDisambiguation) {
        const { candidates } = snapshot.pendingQueryDisambiguation;
        const reply = intent.personQuery ?? intent.rawText;
        const matched = resolveDisambiguatedContact(candidates, reply);

        if (!matched) {
          const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `I couldn't tell which one you meant. Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
            },
          };
        }

        const summary = computePersonExpenseSummary(matched, txs);
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: summary.spokenResponse,
            privateSensitive: true,
          },
        };
      }

      const personQuery = intent.personQuery?.trim() ?? '';
      if (!personQuery) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak: 'Who would you like to check payments for?',
          },
        };
      }

      const contacts = loadContacts();
      const candidates = findPersonExpenseCandidates(personQuery, contacts, txs);

      if (candidates.length === 0) {
        return withWakeActivation(
          {
            next: snapshot,
            intent,
            effect: {
              speak: withGreetingPrefix(
                `You haven't made any payments to ${personQuery} yet.`,
                intent.greetingPrefix
              ),
              privateSensitive: true,
            },
          },
          intent
        );
      }

      if (candidates.length === 1) {
        const summary = computePersonExpenseSummary(candidates[0], txs);
        return withWakeActivation(
          {
            next: snapshot,
            intent,
            effect: {
              speak: withGreetingPrefix(summary.spokenResponse, intent.greetingPrefix),
              privateSensitive: true,
            },
          },
          intent
        );
      }

      // Multiple matching contacts -> enter DISAMBIGUATE_QUERY_CONTACT
      const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');
      return withWakeActivation(
        {
          next: {
            ...snapshot,
            phase: 'DISAMBIGUATE_QUERY_CONTACT',
            pendingQueryDisambiguation: {
              targetQuery: personQuery,
              candidates,
            },
          },
          intent,
          effect: {
            speak: withGreetingPrefix(
              `I found ${candidates.length} people named ${personQuery}: ${optionsText}. Which one do you mean? Say the full name or last 4 digits.`,
              intent.greetingPrefix
            ),
            privateSensitive: true,
          },
        },
        intent
      );
    }

    case 'VIEW_EXPENSES': {
      const txs = loadTransactions();
      const aborted = abortActiveFlow(snapshot);
      const summary = analyzeExpenses(
        txs,
        intent.expenseQueryKind ?? 'SUMMARY',
        intent.expenseCategory,
        new Date(now)
      );
      return withWakeActivation(
        {
          next: aborted.next,
          intent,
          effect: {
            speak: withGreetingPrefix(summary.spokenResponse, intent.greetingPrefix),
            privateSensitive: true,
            closeQrDrawer: aborted.hadPendingPayment || snapshot.phase === 'SCANNING_QR',
            closeGuardianDrawer: aborted.hadGuardianPending,
          },
        },
        intent
      );
    }

    case 'SET_GUARDIAN_LIMIT': {
      if (!intent.guardianLimit || intent.guardianLimit < 100 || intent.guardianLimit > 10000) {
        return withWakeActivation(
          {
            next: snapshot,
            intent,
            effect: {
              speak: withGreetingPrefix(
                'Please say a guardian approval limit between ₹100 and ₹10,000, for example: Set guardian limit to 1000.',
                intent.greetingPrefix
              ),
            },
          },
          intent
        );
      }
      const updatedConfig: GuardianConfig = {
        ...context.guardianConfig,
        enabled: true,
        limit: intent.guardianLimit,
      };
      return withWakeActivation(
        {
          next: snapshot,
          intent,
          effect: {
            speak: withGreetingPrefix(
              `Guardian approval limit updated to ₹${updatedConfig.limit}. Any payment above ₹${updatedConfig.limit} will ask ${updatedConfig.guardianName} to co-sign.`,
              intent.greetingPrefix
            ),
            onGuardianConfigChanged: updatedConfig,
          },
        },
        intent
      );
    }

    case 'SCAN_QR': {
      const aborted = abortActiveFlow(snapshot);
      const startLive = intent.cameraAction === 'start';
      const baseMsg = startLive
        ? 'Starting live camera.'
        : context.seniorGuidedMode
          ? 'Opening the QR scanner. Point your camera at the QR code, or choose one of the 4 test presets.'
          : 'QR scanner opened. Point at a QR code or pick a Demo QR preset.';
      return withWakeActivation(
        {
          next: {
            ...aborted.next,
            phase: 'SCANNING_QR',
            lastError: null,
          },
          intent,
          effect: {
            speak: withGreetingPrefix(baseMsg, intent.greetingPrefix),
            openQrDrawer: true,
            startCamera: startLive || undefined,
            closeGuardianDrawer: aborted.hadGuardianPending,
          },
        },
        intent
      );
    }

    case 'CANCEL_PAYMENT': {
      if (snapshot.phase === 'DISAMBIGUATE_CONTACT') {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: 'Cancelled contact rename. No changes were made.',
          },
        };
      }
      if (snapshot.phase === 'DISAMBIGUATE_QUERY_CONTACT') {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: 'Cancelled payment lookup.',
          },
        };
      }
      if (snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT') {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: 'Payment cancelled. No money was deducted.',
            closeQrDrawer: true,
          },
        };
      }
      if (snapshot.phase === 'SCANNING_QR' && !snapshot.draft && !snapshot.pendingRequestedAmount) {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: 'Closed QR Scanner. Back on the home screen.',
            closeQrDrawer: true,
          },
        };
      }
      if (
        snapshot.phase === 'PAYMENT_SUCCEEDED_OFFER_RENAME' ||
        snapshot.phase === 'AWAITING_RENAME_INPUT'
      ) {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: 'Okay, skipped saving a nickname. Your payment is already complete.',
          },
        };
      }
      if (snapshot.phase === 'IDLE') {
        return {
          next: snapshot,
          intent,
          effect: {
            speak: 'There is no active payment to cancel. You are safely on the home screen.',
          },
        };
      }
      return {
        next: createInitialSnapshot(),
        intent,
        effect: {
          speak: 'Payment cancelled immediately. No money was deducted.',
        },
      };
    }

    case 'RENAME_CONTACT': {
      // Case 1: User is answering DISAMBIGUATE_CONTACT with full name or last 4 digits
      if (snapshot.phase === 'DISAMBIGUATE_CONTACT' && snapshot.pendingDisambiguation) {
        const { candidates, newNickname = '' } = snapshot.pendingDisambiguation;
        const query = intent.targetContactQuery ?? intent.rawText;
        const matched = resolveDisambiguatedContact(candidates, query);

        if (!matched) {
          const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `I couldn't tell which one you meant. Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
            },
          };
        }

        const saved = saveOrRenameContact({
          upiId: matched.upiId,
          customNickname: newNickname,
          legalName: matched.legalName,
          phoneNumber: matched.phoneNumber,
          lastPaidAmount: matched.lastPaidAmount,
        });
        syncNicknameToTransactions(matched.upiId, saved.customNickname);

        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: `Updated ${saved.legalName} to ${saved.customNickname}.`,
            onContactsChanged: true,
            onBalanceOrLedgerChanged: true,
          },
        };
      }

      // Case 2: Targeted update ("Change Ramesh to Priya", "Update Dudh wala to Milkman")
      if (intent.targetContactQuery && intent.nickname) {
        const matches = findMatchingContacts(intent.targetContactQuery);
        if (matches.length === 0) {
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `I couldn't find any saved contact matching "${intent.targetContactQuery}". Open Saved Contacts to check or add them.`,
            },
          };
        }

        if (matches.length === 1) {
          const target = matches[0];
          const saved = saveOrRenameContact({
            upiId: target.upiId,
            customNickname: intent.nickname,
            legalName: target.legalName,
            phoneNumber: target.phoneNumber,
            lastPaidAmount: target.lastPaidAmount,
          });
          syncNicknameToTransactions(target.upiId, saved.customNickname);
          return {
            next: createInitialSnapshot(),
            intent,
            effect: {
              speak: `Updated ${saved.legalName} to ${saved.customNickname}.`,
              onContactsChanged: true,
              onBalanceOrLedgerChanged: true,
            },
          };
        }

        // Multiple matches -> pause cleanly in DISAMBIGUATE_CONTACT
        const optionsText = matches.map(formatContactOptionForSpeech).join(', and ');
        return {
          next: {
            ...snapshot,
            phase: 'DISAMBIGUATE_CONTACT',
            pendingDisambiguation: {
              targetQuery: intent.targetContactQuery,
              newNickname: intent.nickname,
              candidates: matches,
            },
          },
          intent,
          effect: {
            speak: `I found ${matches.length} contacts named ${intent.targetContactQuery}: ${optionsText}. Please say the full name or last 4 digits of the phone number or UPI ID to confirm which one to rename to ${intent.nickname}.`,
          },
        };
      }

      if (!intent.nickname) {
        return {
          next: {
            ...snapshot,
            phase: 'AWAITING_RENAME_INPUT',
          },
          intent,
          effect: {
            speak:
              'What easy nickname would you like to save? For example, say "Dudh wala bhaiya" or "Kirana store".',
          },
        };
      }

      const fallbackRecentTx = loadTransactions()[0];
      const target =
        snapshot.lastCompletedTx
          ? {
              upiId: snapshot.lastCompletedTx.upiId,
              legalName: snapshot.lastCompletedTx.legalName,
              lastAmount: snapshot.lastCompletedTx.amount,
              fromPaidTx: true,
            }
          : snapshot.draft
            ? {
                upiId: snapshot.draft.upiId,
                legalName: snapshot.draft.legalName,
                lastAmount: snapshot.draft.amount ?? 0,
                fromPaidTx: false,
              }
            : getLastInteractedContact()
              ? {
                  ...getLastInteractedContact()!,
                  fromPaidTx: getLastInteractedContact()!.lastAmount > 0,
                }
              : fallbackRecentTx
                ? {
                    upiId: fallbackRecentTx.upiId,
                    legalName: fallbackRecentTx.legalName,
                    lastAmount: fallbackRecentTx.amount,
                    fromPaidTx: true,
                  }
                : null;

      if (!target) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak:
              'Please scan a QR code or complete a payment first, then tell me what nickname to save it as.',
          },
        };
      }

      const saved = saveOrRenameContact({
        upiId: target.upiId,
        customNickname: intent.nickname,
        legalName: target.legalName,
        lastPaidAmount: target.lastAmount,
        minPaymentCount: target.fromPaidTx ? 1 : 0,
      });
      syncNicknameToTransactions(target.upiId, saved.customNickname);

      const updatedDraft = snapshot.draft
        ? { ...snapshot.draft, customNickname: saved.customNickname }
        : null;

      return {
        next: {
          ...snapshot,
          phase: snapshot.phase === 'PAYMENT_SUCCEEDED_OFFER_RENAME' || snapshot.phase === 'AWAITING_RENAME_INPUT'
            ? 'IDLE'
            : snapshot.phase,
          draft: updatedDraft,
        },
        intent,
        effect: {
          speak: `Saved ${saved.legalName} as "${saved.customNickname}". Next time you scan their QR code, I will recognize ${saved.customNickname} right away.`,
          onContactsChanged: true,
          onBalanceOrLedgerChanged: true,
        },
      };
    }

    case 'INITIATE_PAYMENT': {
      const buildContactPaymentConfirmation = (
        contact: SavedContact,
        payAmount: number
      ): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } =>
        buildContactPaymentDraftResult(
          snapshot,
          contact,
          payAmount,
          context.guardianConfig,
          intent,
          now
        );

      // Clarifying a pending DISAMBIGUATE_PAYMENT_CONTACT question
      if (snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' && snapshot.pendingPaymentDisambiguation) {
        const { amount: pendingAmount, candidates } = snapshot.pendingPaymentDisambiguation;
        const reply = intent.recipientQuery ?? intent.rawText;
        const matched = resolveDisambiguatedContact(candidates, reply);

        if (!matched) {
          const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `I couldn't tell which contact you meant. Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
            },
          };
        }

        if (!pendingAmount || pendingAmount <= 0) {
          return buildAwaitingPaymentAmountResult(snapshot, matched, intent);
        }
        return buildContactPaymentConfirmation(matched, pendingAmount);
      }

      const inheritedAmount =
        snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT'
          ? snapshot.pendingRequestedAmount ?? undefined
          : snapshot.phase === 'AWAITING_CONFIRMATION' && intent.recipientQuery
            ? snapshot.draft?.amount
            : undefined;
      const amount = intent.amount ?? inheritedAmount;
      const invalidReason =
        intent.invalidAmountReason ??
        (!amount ? detectInvalidPaymentAmount(intent.rawText) : undefined);

      if (invalidReason) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak:
              invalidReason === 'NEGATIVE'
                ? 'Payment blocked: amount cannot be negative. Please say a valid positive amount greater than ₹0.'
                : 'Payment blocked: amount must be greater than ₹0. Please say a valid positive amount.',
          },
        };
      }

      // Case A0: User already resolved a saved contact and was asked "How much would you like to pay?"
      if (snapshot.phase === 'AWAITING_PAYMENT_AMOUNT' && snapshot.pendingRecipient) {
        const recipient = snapshot.pendingRecipient;
        const label = recipient.customNickname || recipient.legalName;
        if (!amount) {
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `How much would you like to pay ${label}?`,
              privateSensitive: true,
            },
          };
        }
        return buildContactPaymentConfirmation(recipient, amount);
      }

      // Case A: User already has an active QR draft and is setting/changing the amount
      if (
        snapshot.draft &&
        (snapshot.phase === 'QR_SCANNED_AWAITING_AMOUNT' ||
          (snapshot.phase === 'AWAITING_CONFIRMATION' && !intent.recipientQuery))
      ) {
        if (!amount) {
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `How many rupees would you like to pay to ${formatRecipientLabel(
                snapshot.draft.legalName,
                snapshot.draft.customNickname
              )}?`,
            },
          };
        }

        const balance = loadBalance();
        if (amount > balance) {
          return {
            next: {
              ...snapshot,
              phase: 'QR_SCANNED_AWAITING_AMOUNT',
              draft: {
                ...snapshot.draft,
                amount: undefined,
                confirmationStartedAt: undefined,
                confirmationExpiresAt: undefined,
                idempotencyKey: makeIdempotencyKey(),
              },
            },
            intent,
            effect: {
              speak: `Your wallet balance is ₹${balance}, which is less than ₹${amount}. Please say a smaller amount or say Cancel.`,
              privateSensitive: true,
            },
          };
        }

        const hadPriorAmount = snapshot.draft.amount !== undefined;
        const updatedDraft: PendingPaymentDraft = {
          ...snapshot.draft,
          idempotencyKey: makeIdempotencyKey(), // Any change invalidates prior confirmation
          amount,
          confirmationStartedAt: now,
          confirmationExpiresAt: now + CONFIRMATION_TIMEOUT_MS,
        };

        const recipientLabel = formatRecipientLabel(
          updatedDraft.legalName,
          updatedDraft.customNickname
        );
        const guardianNote = requiresGuardianApproval(amount, context.guardianConfig)
          ? ` Since ₹${amount} is above your ₹${context.guardianConfig.limit} limit, ${context.guardianConfig.guardianName} will also be asked to approve.`
          : '';

        const prefix = hadPriorAmount ? 'Amount updated, resetting confirmation. ' : '';
        return {
          next: {
            ...snapshot,
            phase: 'AWAITING_CONFIRMATION',
            draft: updatedDraft,
            pendingRequestedAmount: null,
          },
          intent,
          effect: {
            speak: `${prefix}Please confirm: pay ₹${amount} to ${recipientLabel}, UPI ID ${updatedDraft.upiId}.${guardianNote} Say "Yes confirm" within 30 seconds, or "Cancel".`,
            criticalSpeech: true,
            privateSensitive: true,
          },
        };
      }

      // Case B: User named a saved contact directly in voice ("Pay 500 to Ramesh")
      if (intent.recipientQuery && amount) {
        const matches = findMatchingContacts(intent.recipientQuery);
        if (matches.length > 1) {
          const balance = loadBalance();
          if (amount > balance) {
            return {
              next: snapshot,
              intent,
              effect: {
                speak: `Insufficient demo balance. You have ₹${balance}, cannot pay ₹${amount}.`,
                privateSensitive: true,
                closeQrDrawer: true,
              },
            };
          }

          return {
            next: {
              ...createInitialSnapshot(),
              phase: 'DISAMBIGUATE_PAYMENT_CONTACT',
              pendingPaymentDisambiguation: {
                amount,
                recipientQuery: intent.recipientQuery,
                candidates: matches,
              },
            },
            intent,
            effect: {
              speak: formatShortPaymentDisambiguation(intent.recipientQuery, matches),
              privateSensitive: true,
              closeQrDrawer: true,
            },
          };
        }

        const matchedContact =
          matches.length === 1 ? matches[0] : findContactBySpokenName(intent.recipientQuery);

        if (matchedContact) {
          return buildContactPaymentConfirmation(matchedContact, amount);
        }

        return buildAwaitingPaymentRecipientResult(
          snapshot,
          intent.recipientQuery,
          amount,
          intent
        );
      }

      // Case B1: In AWAITING_PAYMENT_RECIPIENT without a parsed recipient name, re-prompt preserving amount
      if (snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' && snapshot.pendingRequestedAmount) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak: `Who would you like to pay ₹${snapshot.pendingRequestedAmount} to? You can name a saved contact or say "Scan QR".`,
            privateSensitive: true,
          },
        };
      }

      // Case B2: User named a recipient without an amount ("Pay Ramesh", "Pay Ramesh Kumar")
      if (intent.recipientQuery && !amount) {
        const matches = findMatchingContacts(intent.recipientQuery);
        if (matches.length > 1) {
          return {
            next: {
              ...createInitialSnapshot(),
              phase: 'DISAMBIGUATE_PAYMENT_CONTACT',
              pendingPaymentDisambiguation: {
                amount: null,
                recipientQuery: intent.recipientQuery,
                candidates: matches,
              },
            },
            intent,
            effect: {
              speak: formatShortPaymentDisambiguation(intent.recipientQuery, matches),
              privateSensitive: true,
              closeQrDrawer: true,
            },
          };
        }
        if (matches.length === 1) {
          return buildAwaitingPaymentAmountResult(snapshot, matches[0], intent);
        }
        return {
          next: snapshot,
          intent,
          effect: {
            speak: `How much would you like to pay ${intent.recipientQuery}?`,
          },
        };
      }

      // Case C: User wants to pay an amount without scanning QR yet
      if (amount) {
        const balance = loadBalance();
        if (amount > balance) {
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `Insufficient demo balance. You have ₹${balance}, cannot pay ₹${amount}.`,
              privateSensitive: true,
              closeQrDrawer: true,
            },
          };
        }
        return {
          next: {
            ...snapshot,
            phase: 'SCANNING_QR',
            pendingRequestedAmount: amount,
          },
          intent,
          effect: {
            speak: `Got ₹${amount}. Please scan the recipient's QR code or choose a Demo QR preset so I can verify who you are paying.`,
            openQrDrawer: true,
          },
        };
      }

      return {
        next: {
          ...snapshot,
          phase: 'SCANNING_QR',
        },
        intent,
        effect: {
          speak: 'To start a payment, please scan a QR code or pick one from the Demo QR Simulator.',
          openQrDrawer: true,
        },
      };
    }

    case 'CONFIRM_PAYMENT': {
      // STRICT STATE MACHINE RULE: Reject out-of-state "yes"!
      if (snapshot.phase !== 'AWAITING_CONFIRMATION' || !snapshot.draft || !snapshot.draft.amount) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak:
              'There is no payment waiting for confirmation right now. Please scan a QR code or start a payment first.',
          },
        };
      }

      const draft = snapshot.draft;
      if (getContactByUpiId(draft.upiId)?.blocked) {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: `Security alert: ${formatRecipientLabel(
              draft.legalName,
              draft.customNickname
            )} is blocked. Payment aborted and no money was deducted.`,
            criticalSpeech: true,
            privateSensitive: true,
          },
        };
      }
      const amount = draft.amount!;
      const balance = loadBalance();
      if (amount > balance) {
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: `Payment stopped: your demo wallet balance is ₹${balance}, which is less than ₹${amount}.`,
            criticalSpeech: true,
            privateSensitive: true,
          },
        };
      }

      // Check Family Guardian Co-Sign threshold!
      if (requiresGuardianApproval(amount, context.guardianConfig)) {
        const greq = createGuardianApprovalRequest({
          idempotencyKey: draft.idempotencyKey,
          upiId: draft.upiId,
          legalName: draft.legalName,
          customNickname: draft.customNickname,
          amount,
          config: context.guardianConfig,
          fraudStatus: draft.fraudAssessment.status,
          fraudReasons: draft.fraudAssessment.reasons,
        });

        return {
          next: {
            ...snapshot,
            phase: 'AWAITING_GUARDIAN_APPROVAL',
            draft: { ...draft, guardianApprovalId: greq.id },
            guardianRequest: greq,
          },
          intent,
          effect: {
            speak: `This amount of ₹${amount} is above your ₹${context.guardianConfig.limit} self-approval limit. Sending approval request to your guardian ${context.guardianConfig.guardianName}. Please wait.`,
            criticalSpeech: true,
            openGuardianDrawer: true,
            privateSensitive: true,
          },
        };
      }

      // Within self-approval limit -> proceed to in-app biometric / user-presence verification
      return {
        next: {
          ...snapshot,
          phase: 'AUTHENTICATING_BIOMETRIC',
        },
        intent,
        effect: {
          speak: '',
          requireBiometricAuth: true,
        },
      };
    }

    case 'BLOCK_CONTACT':
    case 'UNBLOCK_CONTACT': {
      const shouldBlock = intent.intent === 'BLOCK_CONTACT';
      const actionVerb = shouldBlock ? 'block' : 'unblock';

      if (snapshot.phase === 'DISAMBIGUATE_CONTACT' && snapshot.pendingDisambiguation) {
        const { candidates } = snapshot.pendingDisambiguation;
        const reply = intent.targetContactQuery ?? intent.rawText;
        const matched = resolveDisambiguatedContact(candidates, reply);
        if (!matched) {
          const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');
          return {
            next: snapshot,
            intent,
            effect: {
              speak: `I couldn't tell which contact you meant. Choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
            },
          };
        }

        const updated = setContactBlockedStatus(matched.upiId, shouldBlock) ?? matched;
        const label = updated.customNickname || updated.legalName;
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: shouldBlock
              ? `${label} has been blocked. Future payments to them are disabled.`
              : `${label} has been unblocked. You can pay them again.`,
            onContactsChanged: true,
          },
        };
      }

      const query = (intent.targetContactQuery ?? intent.recipientQuery ?? intent.rawText).trim();
      const matches = findMatchingContacts(query);

      if (matches.length === 0) {
        return {
          next: snapshot,
          intent,
          effect: {
            speak: `I couldn't find any saved contact matching "${query}" to ${actionVerb}.`,
          },
        };
      }

      if (matches.length === 1) {
        const target = matches[0];
        const updated = setContactBlockedStatus(target.upiId, shouldBlock) ?? target;
        const label = updated.customNickname || updated.legalName;
        return {
          next: createInitialSnapshot(),
          intent,
          effect: {
            speak: shouldBlock
              ? `${label} has been blocked. Future payments to them are disabled.`
              : `${label} has been unblocked. You can pay them again.`,
            onContactsChanged: true,
          },
        };
      }

      const optionsText = matches.map(formatContactOptionForSpeech).join(', and ');
      return {
        next: {
          ...snapshot,
          phase: 'DISAMBIGUATE_CONTACT',
          pendingDisambiguation: {
            action: shouldBlock ? 'BLOCK' : 'UNBLOCK',
            targetQuery: query,
            candidates: matches,
          },
        },
        intent,
        effect: {
          speak: `I found ${matches.length} contacts matching ${query}: ${optionsText}. Which one would you like to ${actionVerb}? Say the full name or last 4 digits.`,
        },
      };
    }

    case 'GENERAL_HELP':
    case 'HELP': {
      return withWakeActivation(
        {
          next: snapshot,
          intent,
          effect: {
            speak: withGreetingPrefix(
              intent.conversationalReply ??
                'You can say: Scan QR, Check balance, Aaj ka kharcha, Pay 400 to Ramesh, Block Ramesh Kumar, or Set guardian limit to 1000.',
              intent.greetingPrefix
            ),
          },
        },
        intent
      );
    }

    case 'SMALL_TALK': {
      return withWakeActivation(
        {
          next: snapshot,
          intent,
          effect: {
            speak:
              intent.conversationalReply ??
              "Hello! I'm Chai, your voice payment assistant for ChaiPe. You can ask me to check your balance, scan a QR code, or view your expenses.",
          },
        },
        intent
      );
    }

    case 'UNKNOWN':
    default: {
      let fallback = context.seniorGuidedMode
        ? 'I did not understand that. Try saying one simple phrase like "Scan QR", "Check balance", or "Aaj ka kharcha".'
        : 'Sorry, I did not catch that command. Say "Help" to hear supported voice commands.';

      if (snapshot.phase === 'QR_SCANNED_AWAITING_AMOUNT' && snapshot.draft) {
        const label = formatRecipientLabel(
          snapshot.draft.legalName,
          snapshot.draft.customNickname
        );
        fallback = `I didn't catch the amount. How many rupees would you like to pay to ${label}?`;
      } else if (snapshot.phase === 'AWAITING_PAYMENT_AMOUNT' && snapshot.pendingRecipient) {
        const label =
          snapshot.pendingRecipient.customNickname || snapshot.pendingRecipient.legalName;
        fallback = `I didn't catch the amount. How much would you like to pay ${label}?`;
      } else if (
        snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' &&
        snapshot.pendingRequestedAmount
      ) {
        fallback = `I didn't catch the contact name. Who would you like to pay ₹${snapshot.pendingRequestedAmount} to?`;
      } else if (
        snapshot.phase === 'AWAITING_CONFIRMATION' &&
        snapshot.draft?.amount !== undefined
      ) {
        const label = formatRecipientLabel(
          snapshot.draft.legalName,
          snapshot.draft.customNickname
        );
        fallback = `Please say "Yes confirm" to pay ₹${snapshot.draft.amount} to ${label}, or say "Cancel".`;
      } else if (snapshot.phase === 'AWAITING_RENAME_INPUT') {
        fallback =
          'I did not catch the nickname. Tell me what name to save this contact as, or say "Skip".';
      }

      return {
        next: snapshot,
        intent,
        effect: {
          speak: withGreetingPrefix(fallback, intent.greetingPrefix),
        },
      };
    }
  }
}

export function transitionWithIntent(
  snapshot: StateMachineSnapshot,
  rawText: string,
  context: {
    guardianConfig: GuardianConfig;
    seniorGuidedMode: boolean;
    requireWakeWord?: boolean;
    isSubViewOpen?: boolean;
    isReadingTransactions?: boolean;
    now?: number;
  }
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const intent = classifyIntent(rawText, snapshot.phase, {
    requireWakeWord: context.requireWakeWord,
    isSubViewOpen: context.isSubViewOpen,
    isReadingTransactions: context.isReadingTransactions,
  });
  const result = transitionCore(snapshot, context, intent);
  return withWakeActivation(result, intent);
}

function mapContactToSummary(c: SavedContact): AiNluContactSummary {
  return {
    id: c.upiId,
    nickname: c.customNickname,
    legalName: c.legalName,
    upiId: c.upiId,
    phoneLast4: c.phoneNumber ? c.phoneNumber.slice(-4) : null,
    lastPaidAmount: c.lastPaidAmount,
    blocked: Boolean(c.blocked),
  };
}

function toAiConversationState(
  phase: TransactionPhase,
  isPassbookOpen = false
): AiConversationState {
  if (
    phase === 'DISAMBIGUATE_PAYMENT_CONTACT' ||
    phase === 'DISAMBIGUATE_QUERY_CONTACT' ||
    phase === 'DISAMBIGUATE_CONTACT'
  ) {
    return 'AWAITING_CONTACT_DISAMBIGUATION';
  }
  if (
    phase === 'AWAITING_CONFIRMATION' ||
    phase === 'AUTHENTICATING_BIOMETRIC' ||
    phase === 'PAYMENT_PROCESSING'
  ) {
    return 'AWAITING_PAYMENT_CONFIRMATION';
  }
  if (phase === 'AWAITING_PAYMENT_AMOUNT') {
    return 'AWAITING_PAYMENT_AMOUNT';
  }
  if (phase === 'AWAITING_PAYMENT_RECIPIENT') {
    return 'AWAITING_PAYMENT_RECIPIENT';
  }
  if (phase === 'PAYMENT_SUCCEEDED_OFFER_RENAME') {
    return 'PAYMENT_SUCCEEDED_OFFER_RENAME';
  }
  if (phase === 'IDLE' && isPassbookOpen) {
    return 'PASSBOOK_OPEN';
  }
  return phase;
}

export function buildAiNluRequestContext(
  snapshot: StateMachineSnapshot,
  userUtterance: string,
  options: {
    guardianConfig: GuardianConfig;
    isPassbookOpen?: boolean;
    conversationHistory?: AiConversationTurn[];
  }
): AiNluRequestContext {
  const allContacts = loadContacts();
  const balance = loadBalance();
  const transactions = loadTransactions();
  const currentConversationState = toAiConversationState(snapshot.phase, options.isPassbookOpen);

  let disambiguationType: 'PAYMENT' | 'QUERY' | 'RENAME' | 'BLOCK' | 'UNBLOCK' | null = null;
  let pendingAmount: number | null =
    snapshot.pendingRequestedAmount ?? snapshot.draft?.amount ?? null;
  let targetQuery: string | null = snapshot.lastMissingRecipient ?? null;
  let newNickname: string | null = null;
  let candidateContacts: AiNluContactSummary[] = [];

  if (snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' && snapshot.pendingPaymentDisambiguation) {
    disambiguationType = 'PAYMENT';
    pendingAmount = snapshot.pendingPaymentDisambiguation.amount;
    targetQuery = snapshot.pendingPaymentDisambiguation.recipientQuery;
    candidateContacts = snapshot.pendingPaymentDisambiguation.candidates.map(mapContactToSummary);
  } else if (
    snapshot.phase === 'DISAMBIGUATE_QUERY_CONTACT' &&
    snapshot.pendingQueryDisambiguation
  ) {
    disambiguationType = 'QUERY';
    targetQuery = snapshot.pendingQueryDisambiguation.targetQuery;
    candidateContacts = snapshot.pendingQueryDisambiguation.candidates.map(mapContactToSummary);
  } else if (snapshot.phase === 'DISAMBIGUATE_CONTACT' && snapshot.pendingDisambiguation) {
    disambiguationType = snapshot.pendingDisambiguation.action ?? 'RENAME';
    targetQuery = snapshot.pendingDisambiguation.targetQuery;
    newNickname = snapshot.pendingDisambiguation.newNickname ?? null;
    candidateContacts = snapshot.pendingDisambiguation.candidates.map(mapContactToSummary);
  }

  return {
    userUtterance,
    currentConversationState,
    conversationHistory: (options.conversationHistory ?? []).slice(-6),
    pendingContext: {
      state: currentConversationState,
      disambiguationType,
      pendingAmount,
      pendingRecipient: snapshot.pendingRecipient
        ? mapContactToSummary(snapshot.pendingRecipient)
        : null,
      pendingRecipientId: snapshot.pendingRecipient?.upiId ?? snapshot.draft?.upiId ?? null,
      pendingNewNickname: newNickname,
      disambiguationCandidates: candidateContacts.map((c) => c.id),
      targetQuery,
      newNickname,
      candidateContacts,
      activeDraft: snapshot.draft
        ? {
            upiId: snapshot.draft.upiId,
            recipientLabel: formatRecipientLabel(
              snapshot.draft.legalName,
              snapshot.draft.customNickname
            ),
            amount: snapshot.draft.amount ?? null,
          }
        : null,
    },
    savedContacts: allContacts.map(mapContactToSummary),
    walletAndLedgerSummary: {
      balance,
      guardianLimit: options.guardianConfig.limit,
      guardianName: options.guardianConfig.guardianName,
      recentTransactions: transactions.slice(0, 8).map((tx) => ({
        amount: tx.amount,
        recipient: tx.customNickname || tx.legalName,
        upiId: tx.upiId,
        category: tx.category,
        timestamp: tx.timestamp,
      })),
    },
  };
}

function resolveCandidateContactsFromIds(ids: string[]): SavedContact[] {
  const all = loadContacts();
  const byId = new Map(all.map((c) => [c.upiId.toLowerCase(), c]));
  const result: SavedContact[] = [];
  for (const id of ids) {
    const found = byId.get(id.trim().toLowerCase());
    if (found && !result.some((r) => r.upiId === found.upiId)) {
      result.push(found);
    }
  }
  return result;
}

function findExactContactById(id: string | null): SavedContact | undefined {
  if (!id) return undefined;
  return getContactByUpiId(id);
}

function enterDisambiguationState(
  snapshot: StateMachineSnapshot,
  rawText: string,
  candidates: SavedContact[],
  action: 'PAYMENT' | 'RENAME' | 'BLOCK' | 'UNBLOCK' | 'QUERY',
  options: { amount?: number | null; newNickname?: string | null; guardianConfig: GuardianConfig }
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const queryLabel = candidates[0].legalName.split(' ')[0];
  const optionsText = candidates.map(formatContactOptionForSpeech).join(', and ');

  if (action === 'PAYMENT') {
    const amount = options.amount ?? snapshot.draft?.amount ?? snapshot.pendingRequestedAmount ?? null;
    if (amount !== null && amount > 0) {
      const balance = loadBalance();
      if (amount > balance) {
        return {
          next: snapshot,
          intent: {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            amount,
            confidence: 0.95,
          },
          effect: {
            speak: `Insufficient demo balance. You have ₹${balance}, cannot pay ₹${amount}.`,
            privateSensitive: true,
            closeQrDrawer: true,
          },
        };
      }
    }

    return {
      next: {
        ...createInitialSnapshot(),
        phase: 'DISAMBIGUATE_PAYMENT_CONTACT',
        pendingPaymentDisambiguation: {
          amount: amount && amount > 0 ? amount : null,
          recipientQuery: queryLabel,
          candidates,
        },
      },
      intent: {
        intent: 'INITIATE_PAYMENT',
        rawText,
        normalizedText: rawText,
        amount: amount && amount > 0 ? amount : undefined,
        recipientQuery: queryLabel,
        confidence: 0.95,
      },
      effect: {
        speak: formatShortPaymentDisambiguation(queryLabel, candidates),
        privateSensitive: true,
        closeQrDrawer: true,
      },
    };
  }

  if (action === 'QUERY') {
    return {
      next: {
        ...snapshot,
        phase: 'DISAMBIGUATE_QUERY_CONTACT',
        pendingQueryDisambiguation: {
          targetQuery: queryLabel,
          candidates,
        },
      },
      intent: {
        intent: 'QUERY_PERSON_EXPENSES',
        rawText,
        normalizedText: rawText,
        personQuery: queryLabel,
        confidence: 0.94,
      },
      effect: {
        speak: `I found ${candidates.length} contacts matching ${queryLabel}: ${optionsText}. Which one do you mean? Say the full name or last 4 digits.`,
        privateSensitive: true,
      },
    };
  }

  const verb = action === 'BLOCK' ? 'block' : action === 'UNBLOCK' ? 'unblock' : `rename to ${options.newNickname ?? ''}`;
  return {
    next: {
      ...snapshot,
      phase: 'DISAMBIGUATE_CONTACT',
      pendingDisambiguation: {
        action,
        targetQuery: queryLabel,
        newNickname: options.newNickname ?? undefined,
        candidates,
      },
    },
    intent: {
      intent:
        action === 'BLOCK'
          ? 'BLOCK_CONTACT'
          : action === 'UNBLOCK'
            ? 'UNBLOCK_CONTACT'
            : 'RENAME_CONTACT',
      rawText,
      normalizedText: rawText,
      targetContactQuery: queryLabel,
      nickname: options.newNickname ?? undefined,
      confidence: 0.94,
    },
    effect: {
      speak: `I found ${candidates.length} matching contacts: ${optionsText}. Which one would you like to ${verb}? Say the full name or last 4 digits.`,
    },
  };
}

function resolveUnambiguousCandidateFromUtterance(
  rawText: string,
  candidates: SavedContact[]
): SavedContact | undefined {
  const match = resolveContactMatches(rawText, candidates);
  if (
    (match.matchType === 'exact_id' || match.matchType === 'exact_specific') &&
    match.matches.length === 1
  ) {
    return match.matches[0];
  }
  return undefined;
}

export function transitionWithAiNlu(
  snapshot: StateMachineSnapshot,
  rawText: string,
  ai: AiNluResponse,
  context: {
    guardianConfig: GuardianConfig;
    seniorGuidedMode: boolean;
    isSubViewOpen?: boolean;
    isReadingTransactions?: boolean;
    now?: number;
  }
): { next: StateMachineSnapshot; effect: MachineEffect; intent: IntentResult } {
  const now = context.now ?? Date.now();

  // Deterministic guardrail 1: CASUAL_CHATTER never starts payments or debits
  if (ai.intent === 'CASUAL_CHATTER') {
    return {
      next: snapshot,
      intent: {
        intent: 'CASUAL_CHATTER',
        rawText,
        normalizedText: rawText,
        conversationalReply: ai.spokenResponse,
        confidence: 0.95,
      },
      effect: {
        speak:
          ai.spokenResponse ||
          'No payment started — I will only pay when you ask to pay right now.',
      },
    };
  }

  // Direct LLM disambiguation state (e.g. "Pay 400 to Ramesh")
  if (ai.intent === 'DISAMBIGUATE_CONTACT' && ai.disambiguationCandidates.length > 0) {
    const rawCandidates = resolveCandidateContactsFromIds(ai.disambiguationCandidates);
    const exactBypass =
      rawCandidates.length > 1
        ? resolveUnambiguousCandidateFromUtterance(rawText, rawCandidates)
        : undefined;
    const candidates = exactBypass ? [exactBypass] : rawCandidates;
    const effectiveAmount =
      ai.amount ??
      (snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' ||
      snapshot.phase === 'AWAITING_PAYMENT_AMOUNT'
        ? snapshot.pendingRequestedAmount
        : snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT'
          ? snapshot.pendingPaymentDisambiguation?.amount ?? null
          : null);
    if (candidates.length === 1) {
      // Single valid candidate ID resolved -> execute directly by ID!
      const single = candidates[0];
      if ((ai.pendingAction === 'PAYMENT' || effectiveAmount) && effectiveAmount) {
        return buildContactPaymentDraftResult(
          snapshot,
          single,
          effectiveAmount,
          context.guardianConfig,
          {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            amount: effectiveAmount,
            recipientQuery: single.upiId,
            confidence: 0.96,
          },
          now
        );
      }
      if (ai.pendingAction === 'PAYMENT' && !effectiveAmount) {
        return buildAwaitingPaymentAmountResult(snapshot, single, {
          intent: 'INITIATE_PAYMENT',
          rawText,
          normalizedText: rawText,
          recipientQuery: single.upiId,
          confidence: 0.94,
        });
      }
      if (ai.pendingAction === 'RENAME' && ai.newNickname) {
        const saved = saveOrRenameContact({
          upiId: single.upiId,
          customNickname: ai.newNickname,
          legalName: single.legalName,
          phoneNumber: single.phoneNumber,
          lastPaidAmount: single.lastPaidAmount,
        });
        syncNicknameToTransactions(single.upiId, saved.customNickname);
        return {
          next: createInitialSnapshot(),
          intent: {
            intent: 'RENAME_CONTACT',
            rawText,
            normalizedText: rawText,
            targetContactQuery: single.upiId,
            nickname: ai.newNickname,
            confidence: 0.96,
          },
          effect: {
            speak: `Updated ${saved.legalName} to ${saved.customNickname}.`,
            onContactsChanged: true,
            onBalanceOrLedgerChanged: true,
          },
        };
      }
    }

    if (candidates.length > 1) {
      const action =
        ai.pendingAction ??
        (effectiveAmount ? 'PAYMENT' : ai.newNickname ? 'RENAME' : 'PAYMENT');
      return enterDisambiguationState(snapshot, rawText, candidates, action, {
        amount: effectiveAmount,
        newNickname: ai.newNickname,
        guardianConfig: context.guardianConfig,
      });
    }
  }

  // Multi-turn disambiguation answer trusting resolvedContactId strictly by ID (with deterministic fallback)
  if (ai.intent === 'RESOLVE_DISAMBIGUATION') {
    if (snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' && snapshot.pendingPaymentDisambiguation) {
      const pendingAmount = snapshot.pendingPaymentDisambiguation.amount;
      const chosen =
        (ai.resolvedContactId
          ? snapshot.pendingPaymentDisambiguation.candidates.find(
              (c) => c.upiId.toLowerCase() === ai.resolvedContactId!.toLowerCase()
            )
          : undefined) ??
        resolveUnambiguousCandidateFromUtterance(
          rawText,
          snapshot.pendingPaymentDisambiguation.candidates
        ) ??
        resolveDisambiguatedContact(snapshot.pendingPaymentDisambiguation.candidates, rawText);
      if (!chosen) {
        const optionsText = snapshot.pendingPaymentDisambiguation.candidates
          .map(formatContactOptionForSpeech)
          .join(', and ');
        return {
          next: snapshot,
          intent: { intent: 'RESOLVE_DISAMBIGUATION', rawText, normalizedText: rawText, confidence: 0.7 },
          effect: {
            speak: `Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
          },
        };
      }
      if (!pendingAmount || pendingAmount <= 0) {
        return buildAwaitingPaymentAmountResult(snapshot, chosen, {
          intent: 'INITIATE_PAYMENT',
          rawText,
          normalizedText: rawText,
          recipientQuery: chosen.upiId,
          confidence: 0.96,
        });
      }
      return buildContactPaymentDraftResult(
        snapshot,
        chosen,
        pendingAmount,
        context.guardianConfig,
        {
          intent: 'INITIATE_PAYMENT',
          rawText,
          normalizedText: rawText,
          amount: pendingAmount,
          recipientQuery: chosen.upiId,
          confidence: 0.98,
        },
        now
      );
    }

    if (snapshot.phase === 'DISAMBIGUATE_QUERY_CONTACT' && snapshot.pendingQueryDisambiguation) {
      const chosen = ai.resolvedContactId
        ? snapshot.pendingQueryDisambiguation.candidates.find(
            (c) => c.upiId.toLowerCase() === ai.resolvedContactId!.toLowerCase()
          )
        : undefined;
      if (!chosen) {
        const optionsText = snapshot.pendingQueryDisambiguation.candidates
          .map(formatContactOptionForSpeech)
          .join(', and ');
        return {
          next: snapshot,
          intent: { intent: 'RESOLVE_DISAMBIGUATION', rawText, normalizedText: rawText, confidence: 0.7 },
          effect: {
            speak: `Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
          },
        };
      }
      const summary = computePersonExpenseSummary(chosen, loadTransactions());
      return {
        next: createInitialSnapshot(),
        intent: {
          intent: 'QUERY_PERSON_EXPENSES',
          rawText,
          normalizedText: rawText,
          personQuery: chosen.upiId,
          confidence: 0.98,
        },
        effect: {
          speak: summary.spokenResponse,
          privateSensitive: true,
        },
      };
    }

    if (snapshot.phase === 'DISAMBIGUATE_CONTACT' && snapshot.pendingDisambiguation) {
      const chosen = ai.resolvedContactId
        ? snapshot.pendingDisambiguation.candidates.find(
            (c) => c.upiId.toLowerCase() === ai.resolvedContactId!.toLowerCase()
          )
        : undefined;
      if (!chosen) {
        const optionsText = snapshot.pendingDisambiguation.candidates
          .map(formatContactOptionForSpeech)
          .join(', and ');
        return {
          next: snapshot,
          intent: { intent: 'RESOLVE_DISAMBIGUATION', rawText, normalizedText: rawText, confidence: 0.7 },
          effect: {
            speak: `Please choose from ${optionsText} by saying the full name or last 4 digits, or say Cancel.`,
          },
        };
      }

      const action = snapshot.pendingDisambiguation.action ?? 'RENAME';
      if (action === 'BLOCK' || action === 'UNBLOCK') {
        const shouldBlock = action === 'BLOCK';
        const updated = setContactBlockedStatus(chosen.upiId, shouldBlock) ?? chosen;
        const label = updated.customNickname || updated.legalName;
        return {
          next: createInitialSnapshot(),
          intent: {
            intent: shouldBlock ? 'BLOCK_CONTACT' : 'UNBLOCK_CONTACT',
            rawText,
            normalizedText: rawText,
            targetContactQuery: chosen.upiId,
            confidence: 0.98,
          },
          effect: {
            speak: shouldBlock
              ? `${label} has been blocked. Future payments to them are disabled.`
              : `${label} has been unblocked. You can pay them again.`,
            onContactsChanged: true,
          },
        };
      }

      const newNickname = snapshot.pendingDisambiguation.newNickname ?? '';
      const saved = saveOrRenameContact({
        upiId: chosen.upiId,
        customNickname: newNickname,
        legalName: chosen.legalName,
        phoneNumber: chosen.phoneNumber,
        lastPaidAmount: chosen.lastPaidAmount,
      });
      syncNicknameToTransactions(chosen.upiId, saved.customNickname);
      return {
        next: createInitialSnapshot(),
        intent: {
          intent: 'RENAME_CONTACT',
          rawText,
          normalizedText: rawText,
          targetContactQuery: chosen.upiId,
          nickname: newNickname,
          confidence: 0.98,
        },
        effect: {
          speak: `Updated ${saved.legalName} to ${saved.customNickname}.`,
          onContactsChanged: true,
          onBalanceOrLedgerChanged: true,
        },
      };
    }
  }

  // Primary direct-ID execution by AI intent (strictly contact.id === resolvedContactId, NO secondary string search!)
  switch (ai.intent) {
    case 'INITIATE_PAYMENT': {
      const invalidReason =
        ai.invalidAmountReason ??
        (!ai.amount ? detectInvalidPaymentAmount(rawText) : undefined);
      if (invalidReason) {
        return {
          next: snapshot,
          intent: {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            invalidAmountReason: invalidReason,
            confidence: 0.95,
          },
          effect: {
            speak:
              invalidReason === 'NEGATIVE'
                ? 'Payment blocked: amount cannot be negative. Please say a valid positive amount greater than ₹0.'
                : 'Payment blocked: amount must be greater than ₹0. Please say a valid positive amount.',
          },
        };
      }

      // Active AWAITING_PAYMENT_AMOUNT -> resolve amount and advance immediately to confirmation
      if (snapshot.phase === 'AWAITING_PAYMENT_AMOUNT' && snapshot.pendingRecipient) {
        const recipient = snapshot.pendingRecipient;
        const label = recipient.customNickname || recipient.legalName;
        const payAmount = ai.amount;
        if (!payAmount || payAmount <= 0) {
          return {
            next: snapshot,
            intent: {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              recipientQuery: recipient.upiId,
              confidence: 0.9,
            },
            effect: {
              speak: `How much would you like to pay ${label}?`,
              privateSensitive: true,
            },
          };
        }
        return buildContactPaymentDraftResult(
          snapshot,
          recipient,
          payAmount,
          context.guardianConfig,
          {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            amount: payAmount,
            recipientQuery: recipient.upiId,
            confidence: 0.97,
          },
          now
        );
      }

      const inheritedAmount =
        ai.amount ??
        (snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' ||
        snapshot.phase === 'AWAITING_PAYMENT_AMOUNT'
          ? snapshot.pendingRequestedAmount
          : snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT'
            ? snapshot.pendingPaymentDisambiguation?.amount ?? null
            : snapshot.phase === 'AWAITING_CONFIRMATION'
              ? snapshot.draft?.amount ?? null
              : null);

      if (ai.disambiguationCandidates.length > 1) {
        const candidates = resolveCandidateContactsFromIds(ai.disambiguationCandidates);
        const exactMatch = resolveUnambiguousCandidateFromUtterance(rawText, candidates);
        if (exactMatch) {
          if (exactMatch.blocked) {
            return {
              next: createInitialSnapshot(),
              intent: {
                intent: 'INITIATE_PAYMENT',
                rawText,
                normalizedText: rawText,
                recipientQuery: exactMatch.upiId,
                confidence: 0.97,
              },
              effect: {
                speak: `Security alert: ${formatRecipientLabel(
                  exactMatch.legalName,
                  exactMatch.customNickname
                )} is blocked. Future payments to them are disabled. Say "Unblock ${exactMatch.customNickname || exactMatch.legalName}" if you trust them.`,
                criticalSpeech: true,
                privateSensitive: true,
                closeQrDrawer: true,
              },
            };
          }
          if (!inheritedAmount || inheritedAmount <= 0) {
            return buildAwaitingPaymentAmountResult(snapshot, exactMatch, {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              recipientQuery: exactMatch.upiId,
              confidence: 0.96,
            });
          }
          return buildContactPaymentDraftResult(
            snapshot,
            exactMatch,
            inheritedAmount,
            context.guardianConfig,
            {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              amount: inheritedAmount,
              recipientQuery: exactMatch.upiId,
              confidence: 0.97,
            },
            now
          );
        }
        if (candidates.length > 1) {
          return enterDisambiguationState(snapshot, rawText, candidates, 'PAYMENT', {
            amount: inheritedAmount,
            guardianConfig: context.guardianConfig,
          });
        }
      }

      if (ai.resolvedContactId) {
        const exactContact = findExactContactById(ai.resolvedContactId);
        if (!exactContact) {
          return {
            next: snapshot,
            intent: { intent: 'INITIATE_PAYMENT', rawText, normalizedText: rawText, confidence: 0.8 },
            effect: { speak: 'That contact was not found in your Saved Contacts.' },
          };
        }
        if (exactContact.blocked) {
          return {
            next: createInitialSnapshot(),
            intent: {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              recipientQuery: exactContact.upiId,
              confidence: 0.97,
            },
            effect: {
              speak: `Security alert: ${formatRecipientLabel(
                exactContact.legalName,
                exactContact.customNickname
              )} is blocked. Future payments to them are disabled. Say "Unblock ${exactContact.customNickname}" if you trust them.`,
              criticalSpeech: true,
              privateSensitive: true,
              closeQrDrawer: true,
            },
          };
        }
        const payAmount = inheritedAmount ?? snapshot.pendingRequestedAmount ?? snapshot.draft?.amount;
        if (!payAmount || payAmount <= 0) {
          return buildAwaitingPaymentAmountResult(snapshot, exactContact, {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            recipientQuery: exactContact.upiId,
            confidence: 0.94,
          });
        }
        return buildContactPaymentDraftResult(
          snapshot,
          exactContact,
          payAmount,
          context.guardianConfig,
          {
            intent: 'INITIATE_PAYMENT',
            rawText,
            normalizedText: rawText,
            amount: payAmount,
            recipientQuery: exactContact.upiId,
            confidence: 0.97,
          },
          now
        );
      }

      return transitionCore(snapshot, context, {
        intent: 'INITIATE_PAYMENT',
        rawText,
        normalizedText: rawText,
        amount: inheritedAmount ?? undefined,
        invalidAmountReason: ai.invalidAmountReason ?? undefined,
        recipientQuery: ai.recipientName ?? extractRecipientFromPayment(rawText),
        confidence: 0.92,
      });
    }

    case 'RENAME_CONTACT': {
      if (ai.disambiguationCandidates.length > 1) {
        const candidates = resolveCandidateContactsFromIds(ai.disambiguationCandidates);
        if (candidates.length > 1) {
          return enterDisambiguationState(snapshot, rawText, candidates, 'RENAME', {
            newNickname: ai.newNickname,
            guardianConfig: context.guardianConfig,
          });
        }
      }

      if (ai.resolvedContactId && ai.newNickname) {
        const exactContact = findExactContactById(ai.resolvedContactId);
        if (!exactContact) {
          return {
            next: snapshot,
            intent: { intent: 'RENAME_CONTACT', rawText, normalizedText: rawText, confidence: 0.8 },
            effect: { speak: 'That contact was not found in your Saved Contacts.' },
          };
        }
        const saved = saveOrRenameContact({
          upiId: exactContact.upiId,
          customNickname: ai.newNickname,
          legalName: exactContact.legalName,
          phoneNumber: exactContact.phoneNumber,
          lastPaidAmount: exactContact.lastPaidAmount,
        });
        syncNicknameToTransactions(exactContact.upiId, saved.customNickname);
        return {
          next: createInitialSnapshot(),
          intent: {
            intent: 'RENAME_CONTACT',
            rawText,
            normalizedText: rawText,
            targetContactQuery: exactContact.upiId,
            nickname: ai.newNickname,
            confidence: 0.97,
          },
          effect: {
            speak: `Updated ${saved.legalName} to ${saved.customNickname}.`,
            onContactsChanged: true,
            onBalanceOrLedgerChanged: true,
          },
        };
      }

      // Post-payment "Save this as <nickname>" when user saves last paid contact
      if (!ai.resolvedContactId && ai.newNickname) {
        return transitionCore(snapshot, context, {
          intent: 'RENAME_CONTACT',
          rawText,
          normalizedText: rawText,
          nickname: ai.newNickname,
          confidence: 0.9,
        });
      }

      return {
        next: snapshot,
        intent: { intent: 'RENAME_CONTACT', rawText, normalizedText: rawText, confidence: 0.7 },
        effect: {
          speak:
            ai.spokenResponse || 'Tell me which saved contact to rename and the new nickname.',
        },
      };
    }

    case 'BLOCK_CONTACT':
    case 'UNBLOCK_CONTACT': {
      const shouldBlock = ai.intent === 'BLOCK_CONTACT';
      const actionType = shouldBlock ? 'BLOCK' : 'UNBLOCK';
      if (ai.disambiguationCandidates.length > 1) {
        const candidates = resolveCandidateContactsFromIds(ai.disambiguationCandidates);
        if (candidates.length > 1) {
          return enterDisambiguationState(snapshot, rawText, candidates, actionType, {
            guardianConfig: context.guardianConfig,
          });
        }
      }

      if (ai.resolvedContactId) {
        const exactContact = findExactContactById(ai.resolvedContactId);
        if (!exactContact) {
          return {
            next: snapshot,
            intent: { intent: ai.intent, rawText, normalizedText: rawText, confidence: 0.8 },
            effect: { speak: 'That contact was not found in your Saved Contacts.' },
          };
        }
        const updated = setContactBlockedStatus(exactContact.upiId, shouldBlock) ?? exactContact;
        const label = updated.customNickname || updated.legalName;
        return {
          next: createInitialSnapshot(),
          intent: {
            intent: ai.intent,
            rawText,
            normalizedText: rawText,
            targetContactQuery: exactContact.upiId,
            confidence: 0.97,
          },
          effect: {
            speak: shouldBlock
              ? `${label} has been blocked. Future payments to them are disabled.`
              : `${label} has been unblocked. You can pay them again.`,
            onContactsChanged: true,
          },
        };
      }

      return {
        next: snapshot,
        intent: { intent: ai.intent, rawText, normalizedText: rawText, confidence: 0.7 },
        effect: {
          speak:
            ai.spokenResponse ||
            `Which saved contact would you like to ${shouldBlock ? 'block' : 'unblock'}?`,
        },
      };
    }

    case 'QUERY_EXPENSES': {
      if (ai.disambiguationCandidates.length > 1) {
        const candidates = resolveCandidateContactsFromIds(ai.disambiguationCandidates);
        if (candidates.length > 1) {
          return enterDisambiguationState(snapshot, rawText, candidates, 'QUERY', {
            guardianConfig: context.guardianConfig,
          });
        }
      }

      if (ai.resolvedContactId) {
        const exactContact = findExactContactById(ai.resolvedContactId);
        if (exactContact) {
          const summary = computePersonExpenseSummary(exactContact, loadTransactions());
          return {
            next: createInitialSnapshot(),
            intent: {
              intent: 'QUERY_PERSON_EXPENSES',
              rawText,
              normalizedText: rawText,
              personQuery: exactContact.upiId,
              confidence: 0.96,
            },
            effect: {
              speak: summary.spokenResponse,
              privateSensitive: true,
            },
          };
        }
      }

      return transitionCore(snapshot, context, {
        intent: 'VIEW_EXPENSES',
        rawText,
        normalizedText: rawText,
        expenseQueryKind: 'SUMMARY',
        confidence: 0.9,
      });
    }

    case 'READ_TRANSACTIONS':
      return transitionCore(snapshot, context, {
        intent: 'READ_TRANSACTIONS',
        rawText,
        normalizedText: rawText,
        transactionCount: ai.transactionCount ?? 5,
        confidence: 0.95,
      });

    case 'SET_GUARDIAN_LIMIT':
      return transitionCore(snapshot, context, {
        intent: 'SET_GUARDIAN_LIMIT',
        rawText,
        normalizedText: rawText,
        guardianLimit: ai.newLimit ?? ai.amount ?? undefined,
        confidence: 0.94,
      });

    case 'GENERAL_HELP':
      return {
        next: snapshot,
        intent: {
          intent: 'GENERAL_HELP',
          rawText,
          normalizedText: rawText,
          conversationalReply: ai.spokenResponse,
          confidence: 0.95,
        },
        effect: {
          speak:
            ai.spokenResponse ||
            'I am Chai, your voice payment assistant. You can pay contacts, rename nicknames, check your balance, scan QR codes, or block contacts.',
        },
      };

    case 'SCAN_QR':
      return transitionCore(snapshot, context, {
        intent: 'SCAN_QR',
        rawText,
        normalizedText: rawText,
        cameraAction: isStartCameraCommand(rawText) ? 'start' : undefined,
        confidence: 0.96,
      });

    case 'CONFIRM_PAYMENT': {
      // Never debit during DISAMBIGUATE_PAYMENT_CONTACT (e.g., "Yes, it is Ramesh Kumar") — resolve into explicit confirmation first
      if (snapshot.phase === 'DISAMBIGUATE_PAYMENT_CONTACT' && snapshot.pendingPaymentDisambiguation) {
        const { amount: pendingAmount, candidates } = snapshot.pendingPaymentDisambiguation;
        const chosen =
          (ai.resolvedContactId
            ? candidates.find((c) => c.upiId.toLowerCase() === ai.resolvedContactId!.toLowerCase())
            : undefined) ?? resolveDisambiguatedContact(candidates, rawText);
        if (chosen) {
          if (!pendingAmount || pendingAmount <= 0) {
            return buildAwaitingPaymentAmountResult(snapshot, chosen, {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              recipientQuery: chosen.upiId,
              confidence: 0.96,
            });
          }
          return buildContactPaymentDraftResult(
            snapshot,
            chosen,
            pendingAmount,
            context.guardianConfig,
            {
              intent: 'INITIATE_PAYMENT',
              rawText,
              normalizedText: rawText,
              amount: pendingAmount,
              recipientQuery: chosen.upiId,
              confidence: 0.96,
            },
            now
          );
        }
      }
      return transitionCore(snapshot, context, {
        intent: 'CONFIRM_PAYMENT',
        rawText,
        normalizedText: rawText,
        confidence: 0.96,
      });
    }

    case 'CANCEL_PAYMENT':
    case 'CHECK_BALANCE':
    case 'STOP_READING':
      return transitionCore(snapshot, context, {
        intent: ai.intent,
        rawText,
        normalizedText: rawText,
        confidence: 0.96,
      });

    case 'CLOSE_VIEW': {
      const classified = classifyIntent(rawText, snapshot.phase, {
        requireWakeWord: false,
        isSubViewOpen: context.isSubViewOpen,
        isReadingTransactions: context.isReadingTransactions,
      });
      return transitionCore(snapshot, context, {
        intent: 'CLOSE_VIEW',
        rawText,
        normalizedText: rawText,
        closeTarget: classified.closeTarget ?? 'any',
        cameraAction: isStopCameraCommand(rawText) ? 'stop' : classified.cameraAction,
        confidence: 0.96,
      });
    }

    case 'UNKNOWN':
    default: {
      if (snapshot.phase === 'AWAITING_PAYMENT_RECIPIENT' && snapshot.pendingRequestedAmount) {
        const fallbackParsed = classifyIntent(rawText, snapshot.phase, {
          requireWakeWord: false,
          isSubViewOpen: context.isSubViewOpen,
          isReadingTransactions: context.isReadingTransactions,
        });
        if (fallbackParsed.intent === 'INITIATE_PAYMENT' && fallbackParsed.recipientQuery) {
          return transitionCore(snapshot, context, {
            ...fallbackParsed,
            amount: fallbackParsed.amount ?? snapshot.pendingRequestedAmount,
          });
        }
        return {
          next: snapshot,
          intent: {
            intent: 'UNKNOWN',
            rawText,
            normalizedText: rawText,
            confidence: 0.5,
          },
          effect: {
            speak: `I didn't catch the contact name. Who would you like to pay ₹${snapshot.pendingRequestedAmount} to?`,
            privateSensitive: true,
          },
        };
      }
      if (snapshot.phase === 'AWAITING_PAYMENT_AMOUNT' && snapshot.pendingRecipient) {
        const fallbackParsed = classifyIntent(rawText, snapshot.phase, {
          requireWakeWord: false,
          isSubViewOpen: context.isSubViewOpen,
          isReadingTransactions: context.isReadingTransactions,
        });
        if (fallbackParsed.intent === 'INITIATE_PAYMENT' && fallbackParsed.amount) {
          return buildContactPaymentDraftResult(
            snapshot,
            snapshot.pendingRecipient,
            fallbackParsed.amount,
            context.guardianConfig,
            fallbackParsed,
            now
          );
        }
        const label =
          snapshot.pendingRecipient.customNickname || snapshot.pendingRecipient.legalName;
        return {
          next: snapshot,
          intent: {
            intent: 'UNKNOWN',
            rawText,
            normalizedText: rawText,
            confidence: 0.5,
          },
          effect: {
            speak: `I didn't catch the amount. How much would you like to pay ${label}?`,
            privateSensitive: true,
          },
        };
      }
      return {
        next: snapshot,
        intent: {
          intent: 'UNKNOWN',
          rawText,
          normalizedText: rawText,
          conversationalReply: ai.spokenResponse,
          confidence: 0.5,
        },
        effect: {
          speak:
            ai.spokenResponse ||
            'I didn’t quite catch that. You can say "Scan QR", "Check balance", or "Pay Ramesh Kumar".',
        },
      };
    }
  }
}

export function handleQrScanned(
  snapshot: StateMachineSnapshot,
  rawQr: string,
  context: {
    guardianConfig: GuardianConfig;
    seniorGuidedMode: boolean;
    now?: number;
    sourcePresetId?: string;
  }
): { next: StateMachineSnapshot; effect: MachineEffect; assessment: FraudAssessment } {
  const now = context.now ?? Date.now();
  const previousUpiId = snapshot.draft?.upiId;
  const assessment = evaluateFraudRisk(rawQr, {
    previousUpiIdInSession:
      snapshot.phase === 'AWAITING_CONFIRMATION' ||
      snapshot.phase === 'QR_SCANNED_AWAITING_AMOUNT'
        ? previousUpiId
        : undefined,
  });

  if (assessment.status === 'BLOCKED' || !assessment.payload) {
    return {
      next: {
        ...createInitialSnapshot(),
        phase: 'ERROR_RECOVERY',
        lastError: assessment.reasons[0] || 'Malformed QR code',
      },
      assessment,
      effect: {
        speak: assessment.spokenAdvisory,
        criticalSpeech: true,
        privateSensitive: true,
      },
    };
  }

  const payload = assessment.payload;
  const savedContact = assessment.savedContact ?? getContactByUpiId(payload.upiId);
  const amount = payload.prefilledAmount ?? snapshot.pendingRequestedAmount ?? undefined;

  // Remember last interacted contact for voice renaming
  setLastInteractedContact(payload.upiId, payload.legalName, amount ?? 0);

  const draft: PendingPaymentDraft = {
    idempotencyKey: makeIdempotencyKey(),
    upiId: payload.upiId,
    legalName: payload.legalName,
    customNickname: savedContact?.customNickname,
    amount,
    fraudAssessment: assessment,
    sourcePresetId: context.sourcePresetId,
    confirmationStartedAt: amount !== undefined ? now : undefined,
    confirmationExpiresAt: amount !== undefined ? now + CONFIRMATION_TIMEOUT_MS : undefined,
  };

  if (amount !== undefined) {
    const recipientLabel = formatRecipientLabel(payload.legalName, savedContact?.customNickname);
    const guardianNote = requiresGuardianApproval(amount, context.guardianConfig)
      ? ` Since ₹${amount} is above your ₹${context.guardianConfig.limit} limit, ${context.guardianConfig.guardianName} will need to approve.`
      : '';

    return {
      next: {
        ...snapshot,
        phase: 'AWAITING_CONFIRMATION',
        draft,
        pendingRequestedAmount: null,
        lastError: null,
      },
      assessment,
      effect: {
        speak: `${assessment.spokenAdvisory} Pay ₹${amount} to ${recipientLabel}?${guardianNote} Say "Yes confirm" within 30 seconds, or say "Cancel".`,
        criticalSpeech: true,
        privateSensitive: true,
      },
    };
  }

  // No prefilled amount: ask how much to pay
  const prompt = savedContact
    ? `${assessment.spokenAdvisory} How much would you like to pay today?`
    : context.seniorGuidedMode
      ? `${assessment.spokenAdvisory} Tell me how many rupees you want to pay.`
      : `${assessment.spokenAdvisory} How much would you like to pay?`;

  return {
    next: {
      ...snapshot,
      phase: 'QR_SCANNED_AWAITING_AMOUNT',
      draft,
      pendingRequestedAmount: null,
      lastError: null,
    },
    assessment,
    effect: {
      speak: prompt,
      criticalSpeech: assessment.status === 'WARNING',
      privateSensitive: true,
    },
  };
}

export function resolveGuardianDecision(
  snapshot: StateMachineSnapshot,
  decision: 'APPROVED' | 'DECLINED',
  guardianConfig: GuardianConfig
): { next: StateMachineSnapshot; effect: MachineEffect } {
  if (snapshot.phase !== 'AWAITING_GUARDIAN_APPROVAL' || !snapshot.draft || !snapshot.guardianRequest) {
    return {
      next: snapshot,
      effect: { speak: 'No pending guardian request right now.' },
    };
  }

  const draft = snapshot.draft;
  const amount = draft.amount ?? 0;
  const recipientLabel = formatRecipientLabel(draft.legalName, draft.customNickname);

  if (decision === 'DECLINED') {
    return {
      next: createInitialSnapshot(),
      effect: {
        speak: `Guardian ${guardianConfig.guardianName} declined the ₹${amount} payment to ${recipientLabel}. Payment cancelled and no money was deducted.`,
        criticalSpeech: true,
        privateSensitive: true,
      },
    };
  }

  return {
    next: {
      ...snapshot,
      phase: 'AUTHENTICATING_BIOMETRIC',
      guardianRequest: {
        ...snapshot.guardianRequest,
        status: 'APPROVED',
      },
    },
    effect: {
      speak: '',
      requireBiometricAuth: true,
      privateSensitive: true,
    },
  };
}

export function finalizeSimulatedPayment(
  snapshot: StateMachineSnapshot,
  authMethod: 'WEBAUTHN_SIMULATED' | 'VOICE_ACCESSIBLE_FALLBACK',
  guardianApprovedBy?: string
): { next: StateMachineSnapshot; effect: MachineEffect } {
  if (snapshot.phase !== 'AUTHENTICATING_BIOMETRIC') {
    return {
      next: createInitialSnapshot(),
      effect: {
        speak: 'Payment blocked: explicit user confirmation and verification are required before debiting.',
        criticalSpeech: true,
        privateSensitive: true,
      },
    };
  }

  if (!snapshot.draft || snapshot.draft.amount === undefined) {
    return {
      next: createInitialSnapshot(),
      effect: { speak: 'No valid payment draft to complete.' },
    };
  }

  const draft = snapshot.draft;
  const confirmedAmount = draft.amount;
  if (confirmedAmount === undefined) {
    return {
      next: createInitialSnapshot(),
      effect: { speak: 'No valid payment amount to complete.' },
    };
  }

  const res = executeSimulatedPayment({
    idempotencyKey: draft.idempotencyKey,
    upiId: draft.upiId,
    legalName: draft.legalName,
    customNickname: draft.customNickname,
    amount: confirmedAmount,
    fraudStatus: draft.fraudAssessment.status,
    guardianApprovedBy,
    authMethod,
  });

  if (!res.success || !res.transaction) {
    return {
      next: {
        ...createInitialSnapshot(),
        phase: 'ERROR_RECOVERY',
        lastError: res.error || 'Payment failed',
      },
      effect: {
        speak: res.error || 'Payment could not be completed.',
        criticalSpeech: true,
        privateSensitive: true,
      },
    };
  }

  const tx = res.transaction;
  const hasNickname = Boolean(tx.customNickname);
  const recipientLabel = formatRecipientLabel(tx.legalName, tx.customNickname);
  const guardianPrefix = guardianApprovedBy ? `Approved by ${guardianApprovedBy}. ` : '';

  if (!hasNickname) {
    return {
      next: {
        ...createInitialSnapshot(),
        phase: 'PAYMENT_SUCCEEDED_OFFER_RENAME',
        lastCompletedTx: tx,
      },
      effect: {
        speak: `${guardianPrefix}Paid ₹${tx.amount} to ${recipientLabel}. Your updated balance is ₹${res.newBalance}. Would you like to save ${tx.legalName} with an easy nickname for next time? You can say "Save this as Kirana store".`,
        criticalSpeech: true,
        privateSensitive: true,
        publicReceipt: true,
        publicReceiptAmount: tx.amount,
        onBalanceOrLedgerChanged: true,
        onContactsChanged: true,
      },
    };
  }

  return {
    next: {
      ...createInitialSnapshot(),
      phase: 'IDLE',
      lastCompletedTx: tx,
    },
    effect: {
      speak: `${guardianPrefix}Paid ₹${tx.amount} to ${recipientLabel}. Your updated balance is ₹${res.newBalance}.`,
      criticalSpeech: true,
      privateSensitive: true,
      publicReceipt: true,
      publicReceiptAmount: tx.amount,
      onBalanceOrLedgerChanged: true,
      onContactsChanged: true,
    },
  };
}

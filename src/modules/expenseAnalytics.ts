import { ExpenseQueryKind, SavedContact, TransactionRecord } from '../types';
import { resolveContactMatches } from './contactResolver';

export interface ExpenseAnalyticsSummary {
  todayTotal: number;
  todayCount: number;
  weekTotal: number;
  weekCount: number;
  highestTransaction: TransactionRecord | null;
  categoryTotals: Record<string, number>;
  spokenResponse: string;
}

function isSameLocalDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function analyzeExpenses(
  transactions: TransactionRecord[],
  queryKind: ExpenseQueryKind = 'SUMMARY',
  category?: string,
  nowDate = new Date()
): ExpenseAnalyticsSummary {
  const weekCutoff = nowDate.getTime() - 7 * 24 * 60 * 60 * 1000;

  let todayTotal = 0;
  let todayCount = 0;
  let weekTotal = 0;
  let weekCount = 0;
  let highestTransaction: TransactionRecord | null = null;
  const categoryTotals: Record<string, number> = {};

  for (const tx of transactions) {
    const txDate = new Date(tx.timestamp);
    if (isSameLocalDay(txDate, nowDate)) {
      todayTotal += tx.amount;
      todayCount += 1;
    }
    if (txDate.getTime() >= weekCutoff) {
      weekTotal += tx.amount;
      weekCount += 1;
    }
    if (!highestTransaction || tx.amount > highestTransaction.amount) {
      highestTransaction = tx;
    }
    categoryTotals[tx.category] = (categoryTotals[tx.category] || 0) + tx.amount;
  }

  let spokenResponse = '';
  if (queryKind === 'TODAY') {
    spokenResponse =
      todayCount === 0
        ? 'You have made no payments today.'
        : `Today you spent ₹${todayTotal} across ${todayCount} ${
            todayCount === 1 ? 'payment' : 'payments'
          }.`;
  } else if (queryKind === 'WEEK') {
    spokenResponse =
      weekCount === 0
        ? 'You have made no payments in the last 7 days.'
        : `This week you spent ₹${weekTotal} across ${weekCount} ${
            weekCount === 1 ? 'payment' : 'payments'
          }.`;
  } else if (queryKind === 'CATEGORY' && category) {
    const catTotal = categoryTotals[category] || 0;
    const catCount = transactions.filter((t) => t.category === category).length;
    spokenResponse =
      catCount === 0
        ? `You have no recorded expenses in ${category} yet.`
        : `On ${category}, you spent ₹${catTotal} across ${catCount} ${
            catCount === 1 ? 'payment' : 'payments'
          }.`;
  } else if (queryKind === 'HIGHEST') {
    if (!highestTransaction) {
      spokenResponse = 'You have no transactions recorded yet.';
    } else {
      const name = highestTransaction.customNickname
        ? `${highestTransaction.customNickname} (${highestTransaction.legalName})`
        : highestTransaction.legalName;
      spokenResponse = `Your biggest expense was ₹${highestTransaction.amount} paid to ${name} for ${highestTransaction.category}.`;
    }
  } else {
    spokenResponse = `Today you spent ₹${todayTotal}, and this week ₹${weekTotal} across ${weekCount} payments.`;
    if (highestTransaction) {
      const name = highestTransaction.customNickname || highestTransaction.legalName;
      spokenResponse += ` Your largest expense was ₹${highestTransaction.amount} to ${name}.`;
    }
  }

  return {
    todayTotal,
    todayCount,
    weekTotal,
    weekCount,
    highestTransaction,
    categoryTotals,
    spokenResponse,
  };
}

function formatRelativeDay(txDate: Date, nowDate: Date): string {
  if (isSameLocalDay(txDate, nowDate)) return 'today';

  const startToday = new Date(
    nowDate.getFullYear(),
    nowDate.getMonth(),
    nowDate.getDate()
  ).getTime();
  const startTxDay = new Date(
    txDate.getFullYear(),
    txDate.getMonth(),
    txDate.getDate()
  ).getTime();
  const diffDays = Math.round((startToday - startTxDay) / (24 * 60 * 60 * 1000));

  if (diffDays === 1) return 'yesterday';
  if (diffDays > 1 && diffDays < 7) return `${diffDays} days ago`;
  return txDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export function formatTransactionsForSpeech(
  transactions: TransactionRecord[],
  count = 5,
  nowDate = new Date()
): { intro: string; items: string[]; fullText: string } {
  const limited = transactions.slice(0, Math.max(1, count));
  if (limited.length === 0) {
    const emptyMsg = 'You have no transactions recorded in your Passbook yet.';
    return { intro: emptyMsg, items: [], fullText: emptyMsg };
  }

  const intro = `Opening Passbook. Reading your last ${limited.length} ${
    limited.length === 1 ? 'transaction' : 'transactions'
  }.`;
  const items = limited.map((tx, idx) => {
    const recipient = tx.customNickname || tx.legalName;
    const rel = formatRelativeDay(new Date(tx.timestamp), nowDate);
    return `Transaction ${idx + 1}: Paid ₹${tx.amount} to ${recipient}, ${rel}.`;
  });

  return {
    intro,
    items,
    fullText: `${intro} ${items.join(' ')}`,
  };
}

export function findPersonExpenseCandidates(
  query: string,
  contacts: SavedContact[],
  transactions: TransactionRecord[]
): SavedContact[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];

  const byUpi = new Map<string, SavedContact>();

  for (const c of resolveContactMatches(query, contacts).matches) {
    byUpi.set(c.upiId.toLowerCase(), c);
  }

  for (const c of contacts) {
    if (
      c.customNickname.toLowerCase().includes(q) ||
      c.legalName.toLowerCase().includes(q) ||
      c.upiId.toLowerCase().includes(q)
    ) {
      byUpi.set(c.upiId.toLowerCase(), c);
    }
  }

  for (const tx of transactions) {
    const upi = tx.upiId.toLowerCase();
    const matchesTx =
      (tx.customNickname && tx.customNickname.toLowerCase().includes(q)) ||
      tx.legalName.toLowerCase().includes(q) ||
      upi.includes(q);
    if (matchesTx && !byUpi.has(upi)) {
      const contactMatch = contacts.find((c) => c.upiId.toLowerCase() === upi);
      byUpi.set(upi, {
        upiId: upi,
        customNickname: tx.customNickname || tx.legalName,
        legalName: tx.legalName,
        phoneNumber: contactMatch?.phoneNumber,
        lastPaidAmount: tx.amount,
        paymentCount: 1,
        updatedAt: tx.timestamp,
      });
    }
  }

  return Array.from(byUpi.values());
}

export function computePersonExpenseSummary(
  candidate: SavedContact,
  transactions: TransactionRecord[]
): { total: number; count: number; spokenResponse: string } {
  const upi = candidate.upiId.toLowerCase();
  const matching = transactions.filter((tx) => tx.upiId.toLowerCase() === upi);
  const total = Math.round(matching.reduce((acc, tx) => acc + tx.amount, 0) * 100) / 100;
  const count = matching.length;

  const displayName =
    candidate.legalName &&
    candidate.customNickname &&
    !candidate.legalName.toLowerCase().includes(candidate.customNickname.toLowerCase())
      ? `${candidate.customNickname} (${candidate.legalName})`
      : candidate.legalName || candidate.customNickname;

  if (count === 0) {
    return {
      total: 0,
      count: 0,
      spokenResponse: `You haven't made any payments to ${displayName} yet.`,
    };
  }

  return {
    total,
    count,
    spokenResponse: `You have paid ${displayName} a total of ₹${total} across ${count} ${
      count === 1 ? 'transaction' : 'transactions'
    }.`,
  };
}

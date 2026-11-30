import React from 'react';
import {
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  Receipt,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Square,
  Volume2,
  Wallet,
  X,
} from 'lucide-react';
import { TransactionRecord } from '../types';
import { FraudBadge } from './QrScannerDrawer';

interface ExpensesTabProps {
  balance: number;
  transactions: TransactionRecord[];
  onRunCommand: (commandText: string) => void;
  onResetDemo: () => void;
  onClose: () => void;
  isReadingTransactions?: boolean;
  onReadTransactions?: (count: number) => void;
  onStopReading?: () => void;
}

const EXPENSE_SAMPLE_QUERIES = [
  'Aaj kitna kharcha hua?',
  'Is hafte kitna kharch hua?',
  'Grocery par kitne paise kharch kiye?',
  'Mera sabse bada expense kya tha?',
];

export const ExpensesTab: React.FC<ExpensesTabProps> = ({
  balance,
  transactions,
  onRunCommand,
  onResetDemo,
  onClose,
  isReadingTransactions = false,
  onReadTransactions,
  onStopReading,
}) => {
  return (
    <section
      aria-labelledby="expenses-heading"
      style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}
    >
      {/* Universal Close / Back to Home Bar */}
      <div className="subview-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Receipt size={24} color="#00BAF2" aria-hidden="true" />
          <div>
            <div style={{ fontWeight: 900, fontSize: '1.1rem', color: '#FFFFFF' }}>
              Passbook &amp; History
            </div>
            <div style={{ fontSize: '0.8rem', color: '#94A3B8' }}>
              Say &quot;Read last 5 transactions&quot; or &quot;Close passbook&quot;
            </div>
          </div>
        </div>
        <button
          type="button"
          className="btn-close-universal"
          onClick={onClose}
          aria-label="Close Passbook and return to Home"
        >
          <X size={20} aria-hidden="true" />
          <ArrowLeft size={18} aria-hidden="true" />
          Close
        </button>
      </div>
      {/* Paytm Passbook Balance Card */}
      <div className="wallet-card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
              <span className="demo-pill">PAYTM UPI WALLET</span>
              <span
                style={{
                  fontSize: '0.72rem',
                  color: '#00BAF2',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '4px',
                  fontWeight: 700,
                }}
              >
                <CheckCircle2 size={13} />
                SBI Verified A/C ••4821
              </span>
            </div>
            <div style={{ fontSize: '0.82rem', color: '#94A3B8', marginTop: '6px' }}>
              Available Balance
            </div>
            <h2
              id="expenses-heading"
              style={{
                margin: '4px 0 0',
                fontSize: '2.1rem',
                fontWeight: 900,
                color: '#FFFFFF',
                letterSpacing: '-0.02em',
              }}
            >
              ₹{balance.toLocaleString('en-IN')}
            </h2>
          </div>

          <button
            type="button"
            className="btn"
            style={{
              padding: '6px 12px',
              fontSize: '0.8rem',
              borderRadius: '8px',
              background: 'rgba(255, 255, 255, 0.08)',
            }}
            onClick={onResetDemo}
            title="Reset demo transactions and balance to ₹3,500"
          >
            <RotateCcw size={15} aria-hidden="true" />
            Reset Data
          </button>
        </div>

        {/* Voice Expense Insights Chips */}
        <div style={{ marginTop: '14px', paddingTop: '12px', borderTop: '1px solid rgba(255, 255, 255, 0.08)' }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: '6px',
              fontSize: '0.82rem',
              fontWeight: 700,
              color: '#00BAF2',
              marginBottom: '8px',
            }}
          >
            <Sparkles size={14} />
            Ask Chai Voice Insights (Hinglish / English):
          </div>
          <div className="chip-grid">
            {EXPENSE_SAMPLE_QUERIES.map((q) => (
              <button
                key={q}
                type="button"
                className="sample-chip"
                onClick={() => onRunCommand(q)}
              >
                "{q}"
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Transaction Passbook Ledger */}
      <div className="card">
        <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '10px', marginBottom: '14px' }}>
          <h3
            style={{
              margin: 0,
              color: '#FFFFFF',
              fontSize: '1.05rem',
              fontWeight: 800,
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <Receipt size={20} color="#00BAF2" aria-hidden="true" />
            Passbook History ({transactions.length})
          </h3>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
            {onReadTransactions && (
              <button
                type="button"
                className="btn btn-primary"
                style={{ minHeight: '48px' }}
                onClick={() => onReadTransactions(5)}
              >
                <Volume2 size={18} aria-hidden="true" />
                Read Last 5
              </button>
            )}
            {onStopReading && (
              <button
                type="button"
                className={isReadingTransactions ? 'btn btn-danger' : 'btn'}
                style={{ minHeight: '48px' }}
                onClick={onStopReading}
              >
                <Square size={16} aria-hidden="true" />
                Stop Reading
              </button>
            )}
          </div>
        </div>

        {transactions.length === 0 ? (
          <div style={{ textAlign: 'center', padding: '30px 10px', color: '#94A3B8' }}>
            <Wallet size={36} style={{ margin: '0 auto 10px', opacity: 0.5 }} />
            <div>No transactions yet. Say "Suno Chai pay Ramesh 100" to make your first payment!</div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
            {transactions.map((tx) => (
              <div key={tx.id} className="list-item" style={{ alignItems: 'flex-start' }}>
                {/* Transaction Icon / Initial */}
                <div
                  style={{
                    width: '42px',
                    height: '42px',
                    borderRadius: '50%',
                    background: 'linear-gradient(135deg, rgba(239, 68, 68, 0.2) 0%, rgba(0, 41, 112, 0.4) 100%)',
                    border: '1px solid rgba(239, 68, 68, 0.3)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#FF6B6B',
                    flexShrink: 0,
                    marginTop: '2px',
                  }}
                  aria-hidden="true"
                >
                  <ArrowUpRight size={22} />
                </div>

                {/* Transaction Details */}
                <div style={{ flex: '1 1 200px' }}>
                  <div style={{ fontSize: '1rem', fontWeight: 800, color: '#FFFFFF' }}>
                    {tx.customNickname ? (
                      <>
                        <span style={{ color: '#00BAF2' }}>{tx.customNickname}</span>{' '}
                        <span style={{ fontSize: '0.85rem', fontWeight: 500, color: '#94A3B8' }}>
                          ({tx.legalName})
                        </span>
                      </>
                    ) : (
                      tx.legalName
                    )}
                  </div>
                  <div className="mono" style={{ fontSize: '0.78rem', color: '#64748B', marginTop: '2px' }}>
                    {tx.upiId}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: '#94A3B8', marginTop: '4px' }}>
                    <span style={{ background: 'rgba(255,255,255,0.06)', padding: '2px 6px', borderRadius: '4px' }}>
                      {tx.category}
                    </span>{' '}
                    &bull; {new Date(tx.timestamp).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })}
                  </div>
                  {tx.guardianApprovedBy && (
                    <div
                      style={{
                        fontSize: '0.78rem',
                        color: '#00BA74',
                        fontWeight: 700,
                        marginTop: '4px',
                        display: 'flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      <ShieldCheck size={14} />
                      Co-signed by Guardian: {tx.guardianApprovedBy}
                    </div>
                  )}
                </div>

                {/* Amount & Status */}
                <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: '6px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                    <span
                      style={{
                        fontSize: '0.7rem',
                        fontWeight: 800,
                        padding: '2px 6px',
                        borderRadius: '4px',
                        background: 'rgba(239, 68, 68, 0.16)',
                        color: '#FCA5A5',
                        border: '1px solid rgba(239, 68, 68, 0.35)',
                      }}
                    >
                      {tx.type ?? 'DEBIT'}
                    </span>
                    <span style={{ fontSize: '1.2rem', fontWeight: 900, color: '#FFFFFF' }}>
                      -₹{tx.amount}
                    </span>
                  </div>
                  <FraudBadge status={tx.fraudStatus} />
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};

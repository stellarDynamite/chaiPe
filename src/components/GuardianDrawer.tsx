import React, { useEffect, useRef, useState } from 'react';
import { CheckCircle2, Mic, ShieldAlert, Smartphone, X, XCircle } from 'lucide-react';
import { GuardianApprovalRequest, GuardianConfig } from '../types';
import { FraudBadge } from './QrScannerDrawer';

interface GuardianDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  guardianConfig: GuardianConfig;
  request: GuardianApprovalRequest | null;
  onDecision: (decision: 'APPROVED' | 'DECLINED') => void;
}

export const GuardianDrawer: React.FC<GuardianDrawerProps> = ({
  isOpen,
  onClose,
  guardianConfig,
  request,
  onDecision,
}) => {
  const [guardianVoiceInput, setGuardianVoiceInput] = useState('');
  const [voiceFeedback, setVoiceFeedback] = useState<string | null>(null);
  const [guardianMicListening, setGuardianMicListening] = useState(false);
  const guardianRecRef = useRef<{ stop: () => void } | null>(null);

  useEffect(() => {
    if (!isOpen) {
      guardianRecRef.current?.stop();
      guardianRecRef.current = null;
      setGuardianMicListening(false);
    }
    return () => {
      guardianRecRef.current?.stop();
      guardianRecRef.current = null;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const evaluateGuardianPhrase = (phrase: string): boolean => {
    const cleaned = phrase.trim().toLowerCase();
    if (!cleaned) return false;
    if (/\b(approve|approved|yes|haan|ok|allow|confirm)\b/i.test(cleaned)) {
      setVoiceFeedback(null);
      setGuardianVoiceInput('');
      onDecision('APPROVED');
      return true;
    }
    if (/\b(decline|declined|reject|no|nahi|cancel|deny)\b/i.test(cleaned)) {
      setVoiceFeedback(null);
      setGuardianVoiceInput('');
      onDecision('DECLINED');
      return true;
    }
    setVoiceFeedback(`Heard "${phrase.trim()}" — say or type "Approve" or "Decline".`);
    return false;
  };

  const handleVoiceSimulate = (e: React.FormEvent) => {
    e.preventDefault();
    evaluateGuardianPhrase(guardianVoiceInput);
  };

  const handleGuardianMicToggle = () => {
    if (guardianMicListening) {
      guardianRecRef.current?.stop();
      guardianRecRef.current = null;
      setGuardianMicListening(false);
      return;
    }

    const win = window as unknown as Record<string, unknown>;
    const Ctor =
      (win.SpeechRecognition as (new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: { length: number; [i: number]: { 0: { transcript: string } } } }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      }) | undefined) ||
      (win.webkitSpeechRecognition as (new () => {
        lang: string;
        interimResults: boolean;
        continuous: boolean;
        onresult: ((ev: { results: { length: number; [i: number]: { 0: { transcript: string } } } }) => void) | null;
        onerror: (() => void) | null;
        onend: (() => void) | null;
        start: () => void;
        stop: () => void;
      }) | undefined);

    if (!Ctor) {
      setVoiceFeedback('Browser voice mic unavailable here. Use the Approve/Decline buttons or type below.');
      return;
    }

    try {
      const rec = new Ctor();
      rec.lang = 'en-IN';
      rec.interimResults = false;
      rec.continuous = false;
      rec.onresult = (ev) => {
        const lastIdx = ev.results.length - 1;
        const transcript = ev.results[lastIdx]?.[0]?.transcript ?? '';
        setGuardianMicListening(false);
        if (transcript) {
          evaluateGuardianPhrase(transcript);
        }
      };
      rec.onerror = () => {
        setGuardianMicListening(false);
        setVoiceFeedback('Could not capture guardian voice. Tap Approve or Decline, or type below.');
      };
      rec.onend = () => {
        setGuardianMicListening(false);
      };
      guardianRecRef.current = rec;
      setVoiceFeedback('Listening for Guardian voice ("Approve" or "Decline")...');
      setGuardianMicListening(true);
      rec.start();
    } catch {
      setGuardianMicListening(false);
      setVoiceFeedback('Could not start Guardian voice mic. Tap Approve or Decline below.');
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="guardian-drawer-title"
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <h2 id="guardian-drawer-title" className="modal-title">
            <Smartphone size={24} aria-hidden="true" />
            Guardian Phone Simulator
          </h2>
          <button
            type="button"
            className="btn-close-universal"
            onClick={onClose}
            aria-label="Close Guardian Phone Simulator and return to Home"
          >
            <X size={22} aria-hidden="true" />
            Close
          </button>
        </div>

        <div className="demo-banner">
          <span className="demo-pill">UPI CIRCLE / FAMPAY DEMO</span>
          <span style={{ fontSize: '0.95rem' }}>
            Simulates <strong>{guardianConfig.guardianName}</strong>&apos;s phone screen
          </span>
        </div>

        {!request || request.status !== 'PENDING' ? (
          <div className="card">
            <p style={{ margin: 0 }}>
              No payment is currently waiting for guardian co-sign. Any payment above your{' '}
              <strong>₹{guardianConfig.limit}</strong> self-approval limit will appear here for{' '}
              <strong>{guardianConfig.guardianName}</strong> to approve or decline.
            </p>
          </div>
        ) : (
          <div className="card card-highlight">
            <div className="status-row" style={{ justifyContent: 'space-between' }}>
              <span className="badge badge-warning">
                <ShieldAlert size={18} aria-hidden="true" />
                APPROVAL REQUESTED
              </span>
              <FraudBadge status={request.fraudStatus} />
            </div>

            <div style={{ fontSize: '1.15rem' }}>
              <div>
                <strong>Amount:</strong>{' '}
                <span style={{ color: '#FFD60A', fontSize: '1.5rem', fontWeight: 800 }}>
                  ₹{request.amount}
                </span>{' '}
                <span style={{ color: '#E4E4E7', fontSize: '0.95rem' }}>
                  (Above ₹{request.limitAtRequest} self-approval limit)
                </span>
              </div>
              <div style={{ marginTop: '8px' }}>
                <strong>Recipient:</strong> {request.recipientDisplay}
              </div>
              <div className="mono" style={{ marginTop: '4px' }}>
                UPI ID: {request.upiId}
              </div>
            </div>

            {request.fraudReasons.length > 0 && (
              <div
                style={{
                  padding: '12px',
                  borderRadius: '12px',
                  border: '2px solid #FFD60A',
                  background: '#000000',
                }}
              >
                <strong style={{ color: '#FFD60A' }}>Fraud Shield Notes:</strong>
                <ul style={{ margin: '6px 0 0', paddingLeft: '20px' }}>
                  {request.fraudReasons.map((reason, idx) => (
                    <li key={idx}>{reason}</li>
                  ))}
                </ul>
              </div>
            )}

            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
              <button
                type="button"
                className="btn btn-success"
                onClick={() => onDecision('APPROVED')}
              >
                <CheckCircle2 size={22} aria-hidden="true" />
                Approve ₹{request.amount}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => onDecision('DECLINED')}
              >
                <XCircle size={22} aria-hidden="true" />
                Decline
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
              <button
                type="button"
                className={guardianMicListening ? 'btn btn-danger' : 'btn btn-primary'}
                onClick={handleGuardianMicToggle}
              >
                <Mic size={20} aria-hidden="true" />
                {guardianMicListening
                  ? 'Listening for Guardian ("Approve" / "Decline")... Tap to Stop'
                  : `Speak as ${guardianConfig.guardianName} ("Approve" or "Decline")`}
              </button>

              <form onSubmit={handleVoiceSimulate} className="input-row">
                <label htmlFor="guardian-voice-sim" className="sr-only">
                  Simulate Guardian spoken decision (Approve or Decline)
                </label>
                <input
                  id="guardian-voice-sim"
                  type="text"
                  className="text-input"
                  placeholder='Or type guardian voice: "Approve" or "Decline"'
                  value={guardianVoiceInput}
                  onChange={(e) => setGuardianVoiceInput(e.target.value)}
                />
                <button type="submit" className="btn">
                  Simulate Voice
                </button>
              </form>
            </div>
            {voiceFeedback && (
              <p role="alert" style={{ margin: 0, color: '#FFD60A' }}>
                {voiceFeedback}
              </p>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  Camera,
  CameraOff,
  Mic,
  Radio,
  ShieldCheck,
  ShieldX,
  Volume2,
  X,
} from 'lucide-react';
import {
  CameraScannerHandle,
  DEMO_QR_PRESETS,
  playQrDetectedTone,
  startCameraQrScanner,
} from '../modules/qrScanner';
import {
  PRE_EXECUTION_GRACE_MS,
  UTTERANCE_SILENCE_BUFFER_MS,
} from '../modules/voiceEngine';
import { FraudAssessment, FraudStatus, VoiceEngineState } from '../types';

interface QrScannerDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  onQrDetected: (payload: string, presetId?: string) => void;
  lastAssessment: FraudAssessment | null;
  voiceState?: VoiceEngineState;
  interimTranscript?: string;
  bufferCountdownMs?: number;
  bufferText?: string;
  graceCountdownMs?: number;
  graceText?: string;
  onCancelVoicePending?: () => void;
  onRunVoiceNow?: () => void;
  cameraActionRequest?: { action: 'start' | 'stop'; seq: number } | null;
}

export function FraudBadge({ status }: { status: FraudStatus }) {
  switch (status) {
    case 'VERIFIED':
      return (
        <span className="badge badge-verified">
          <ShieldCheck size={18} aria-hidden="true" />
          VERIFIED
        </span>
      );
    case 'UNVERIFIED':
      return (
        <span className="badge badge-unverified">
          <AlertCircle size={18} aria-hidden="true" />
          UNVERIFIED
        </span>
      );
    case 'WARNING':
      return (
        <span className="badge badge-warning">
          <AlertTriangle size={18} aria-hidden="true" />
          FRAUD WARNING
        </span>
      );
    case 'BLOCKED':
      return (
        <span className="badge badge-blocked">
          <ShieldX size={18} aria-hidden="true" />
          BLOCKED
        </span>
      );
  }
}

export const QrScannerDrawer: React.FC<QrScannerDrawerProps> = ({
  isOpen,
  onClose,
  onQrDetected,
  lastAssessment,
  voiceState = 'DORMANT',
  interimTranscript = '',
  bufferCountdownMs = 0,
  bufferText = '',
  graceCountdownMs = 0,
  graceText = '',
  onCancelVoicePending,
  onRunVoiceNow,
  cameraActionRequest = null,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const scannerHandleRef = useRef<CameraScannerHandle | null>(null);
  const lastHandledCameraSeqRef = useRef<number>(0);

  const [cameraActive, setCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [acousticRadarEnabled, setAcousticRadarEnabled] = useState(true);

  const stopCamera = useCallback(() => {
    scannerHandleRef.current?.stop();
    scannerHandleRef.current = null;
    setCameraActive(false);
  }, []);

  const startCamera = useCallback(async () => {
    if (scannerHandleRef.current) return;
    setCameraError(null);
    if (!videoRef.current || !canvasRef.current) return;

    setCameraActive(true);
    const handle = await startCameraQrScanner({
      videoEl: videoRef.current,
      canvasEl: canvasRef.current,
      acousticRadarEnabled,
      onDetected: (payload) => {
        scannerHandleRef.current = null;
        setCameraActive(false);
        onQrDetected(payload);
      },
      onError: (msg) => {
        scannerHandleRef.current = null;
        setCameraError(msg);
        setCameraActive(false);
      },
    });
    scannerHandleRef.current = handle;
  }, [acousticRadarEnabled, onQrDetected]);

  useEffect(() => {
    if (!isOpen) {
      stopCamera();
    }
    return () => {
      stopCamera();
    };
  }, [isOpen, stopCamera]);

  useEffect(() => {
    if (!isOpen || !cameraActionRequest) return;
    if (cameraActionRequest.seq <= lastHandledCameraSeqRef.current) return;
    lastHandledCameraSeqRef.current = cameraActionRequest.seq;

    if (cameraActionRequest.action === 'start') {
      void startCamera();
    } else if (cameraActionRequest.action === 'stop') {
      stopCamera();
    }
  }, [isOpen, cameraActionRequest, startCamera, stopCamera]);

  if (!isOpen) return null;

  const handleToggleCamera = async () => {
    if (cameraActive) {
      stopCamera();
      return;
    }
    await startCamera();
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="qr-drawer-title"
    >
      <div className="modal-dialog">
        <div className="modal-header">
          <h2 id="qr-drawer-title" className="modal-title">
            <Camera size={24} aria-hidden="true" />
            Smart QR Scanner &amp; Fraud Shield
          </h2>
          <button
            type="button"
            className="btn-close-universal"
            onClick={onClose}
            aria-label="Close QR Scanner and return to Home"
          >
            <X size={22} aria-hidden="true" />
            Close
          </button>
        </div>

        {/* Live Voice Status inside QR Scanner */}
        <div
          className="card"
          style={{
            padding: '12px 14px',
            borderColor: voiceState === 'LISTENING' ? '#00BAF2' : undefined,
          }}
          aria-live="polite"
        >
          <div className="status-row" style={{ justifyContent: 'space-between' }}>
            <span
              className={`badge ${
                voiceState === 'LISTENING'
                  ? 'badge-listening'
                  : voiceState === 'PROCESSING'
                    ? 'badge-processing'
                    : 'badge-dormant'
              }`}
            >
              <Mic size={15} aria-hidden="true" />
              {voiceState === 'LISTENING'
                ? 'Voice Listening Active'
                : voiceState === 'PROCESSING'
                  ? 'Processing Voice'
                  : 'Mic Standby'}
            </span>
            <span style={{ fontSize: '0.8rem', color: '#94A3B8' }}>
              Say &quot;Open camera&quot;, &quot;Close camera&quot;, &quot;Close scanner&quot;, or &quot;Pay ₹500 to Ramesh&quot;
            </span>
          </div>

          {bufferCountdownMs > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div style={{ fontSize: '0.88rem', color: '#00BAF2', fontWeight: 700 }}>
                Waiting {(bufferCountdownMs / 1000).toFixed(1)}s for you to finish speaking...
                {bufferText ? ` (“${bufferText}”)` : ''}
              </div>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={UTTERANCE_SILENCE_BUFFER_MS}
                aria-valuenow={bufferCountdownMs}
                style={{
                  width: '100%',
                  height: '8px',
                  borderRadius: '999px',
                  background: 'rgba(255,255,255,0.12)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${Math.min(100, Math.round((bufferCountdownMs / UTTERANCE_SILENCE_BUFFER_MS) * 100))}%`,
                    height: '100%',
                    background: '#00BAF2',
                    transition: 'width 0.1s linear',
                  }}
                />
              </div>
              <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
                {onRunVoiceNow && (
                  <button type="button" className="btn btn-primary" style={{ minHeight: '40px' }} onClick={onRunVoiceNow}>
                    Run Now
                  </button>
                )}
                {onCancelVoicePending && (
                  <button type="button" className="btn btn-danger" style={{ minHeight: '40px' }} onClick={onCancelVoicePending}>
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {graceCountdownMs > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
              <div style={{ fontSize: '0.9rem', color: '#FFD60A', fontWeight: 800 }}>
                Executing in {(graceCountdownMs / 1000).toFixed(1)}s: &ldquo;{graceText}&rdquo; — say Cancel or Ruko to stop
              </div>
              <div
                role="progressbar"
                aria-valuemin={0}
                aria-valuemax={PRE_EXECUTION_GRACE_MS}
                aria-valuenow={graceCountdownMs}
                style={{
                  width: '100%',
                  height: '8px',
                  borderRadius: '999px',
                  background: 'rgba(255,255,255,0.12)',
                  overflow: 'hidden',
                }}
              >
                <div
                  style={{
                    width: `${Math.min(100, Math.round((graceCountdownMs / PRE_EXECUTION_GRACE_MS) * 100))}%`,
                    height: '100%',
                    background: '#FFD60A',
                    transition: 'width 0.1s linear',
                  }}
                />
              </div>
              {onCancelVoicePending && (
                <button type="button" className="btn btn-danger" style={{ minHeight: '44px' }} onClick={onCancelVoicePending}>
                  Cancel / Ruko
                </button>
              )}
            </div>
          )}

          {interimTranscript && bufferCountdownMs === 0 && (
            <div style={{ fontSize: '0.88rem', color: '#00BAF2', fontWeight: 700 }}>
              Hearing: &ldquo;{interimTranscript}&rdquo;
            </div>
          )}
        </div>

        <div className="card">
          <div className="status-row" style={{ justifyContent: 'space-between' }}>
            <strong>Live Camera QR Scanner (jsQR + Acoustic Radar)</strong>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <button
                type="button"
                className="toggle-tile"
                style={{ minHeight: '42px', padding: '6px 12px', fontSize: '0.84rem' }}
                aria-pressed={acousticRadarEnabled}
                onClick={() => setAcousticRadarEnabled((v) => !v)}
              >
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                  <Volume2 size={16} aria-hidden="true" />
                  Acoustic Radar
                </span>
                <span className="toggle-pill">{acousticRadarEnabled ? 'ON' : 'OFF'}</span>
              </button>
              <button
                type="button"
                className={cameraActive ? 'btn btn-danger' : 'btn btn-primary'}
                onClick={handleToggleCamera}
              >
                {cameraActive ? (
                  <>
                    <CameraOff size={20} aria-hidden="true" />
                    Stop Live Camera
                  </>
                ) : (
                  <>
                    <Camera size={20} aria-hidden="true" />
                    Open Live Camera
                  </>
                )}
              </button>
            </div>
          </div>

          {cameraActive && (
            <div
              aria-live="polite"
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                fontSize: '0.88rem',
                color: '#00BAF2',
                fontWeight: 700,
              }}
            >
              <Radio size={16} aria-hidden="true" />
              Acoustic QR Radar active — sweeping camera frames for UPI QR...
            </div>
          )}

          {cameraError && (
            <p role="alert" style={{ color: '#FFD60A', margin: 0, fontWeight: 600 }}>
              {cameraError}
            </p>
          )}

          <div
            style={{
              display: cameraActive ? 'block' : 'none',
              borderRadius: '12px',
              overflow: 'hidden',
              border: '2px solid #FFD60A',
            }}
          >
            <video
              ref={videoRef}
              style={{ width: '100%', maxHeight: '260px', objectFit: 'cover', display: 'block' }}
              muted
              playsInline
            />
          </div>
          <canvas ref={canvasRef} className="sr-only" aria-hidden="true" />
        </div>

        <div className="card card-highlight">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: '10px',
              flexWrap: 'wrap',
            }}
          >
            <h3 style={{ margin: 0, color: '#FFD60A' }}>
              Demo QR Simulator (4 Test Presets)
            </h3>
            <button
              type="button"
              className={cameraActive ? 'btn btn-danger' : 'btn btn-primary'}
              style={{ minHeight: '44px' }}
              onClick={handleToggleCamera}
            >
              {cameraActive ? (
                <>
                  <CameraOff size={18} aria-hidden="true" />
                  Stop Live Camera
                </>
              ) : (
                <>
                  <Camera size={18} aria-hidden="true" />
                  Open Live Camera
                </>
              )}
            </button>
          </div>
          <p style={{ margin: 0, color: '#E4E4E7', fontSize: '0.95rem' }}>
            Tap Open Live Camera (or say &quot;Open camera&quot;), or pick a preset below to test Fraud Shield checks.
          </p>

          <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
            {DEMO_QR_PRESETS.map((preset) => (
              <button
                key={preset.id}
                type="button"
                className="btn"
                style={{
                  flexDirection: 'column',
                  alignItems: 'flex-start',
                  textAlign: 'left',
                  padding: '14px 16px',
                }}
                onClick={() => {
                  if (acousticRadarEnabled) {
                    playQrDetectedTone(preset.expectedBadge);
                  }
                  onQrDetected(preset.payload, preset.id);
                }}
              >
                <div
                  style={{
                    width: '100%',
                    display: 'flex',
                    flexWrap: 'wrap',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                  }}
                >
                  <span>{preset.label}</span>
                  <FraudBadge status={preset.expectedBadge} />
                </div>
                <span style={{ fontSize: '0.9rem', fontWeight: 400, color: '#E4E4E7' }}>
                  {preset.shortDesc}
                </span>
                <span className="mono" style={{ fontSize: '0.8rem' }}>
                  {preset.payload}
                </span>
              </button>
            ))}
          </div>
        </div>

        {lastAssessment && (
          <div className="card" aria-live="polite">
            <div className="status-row" style={{ justifyContent: 'space-between' }}>
              <strong>Last Fraud Shield Check</strong>
              <FraudBadge status={lastAssessment.status} />
            </div>
            <p style={{ margin: 0 }}>{lastAssessment.spokenAdvisory}</p>
            <ul style={{ margin: 0, paddingLeft: '20px', color: '#E4E4E7' }}>
              {lastAssessment.reasons.map((r, i) => (
                <li key={i}>{r}</li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </div>
  );
};

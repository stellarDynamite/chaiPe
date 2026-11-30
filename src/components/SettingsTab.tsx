import React, { useState } from 'react';
import { ArrowLeft, Fingerprint, Lock, Mic, Settings, Shield, Volume2, X } from 'lucide-react';
import { verifyUserPresenceWithPasskey } from '../modules/paymentService';
import { isLikelyMaleVoice, STTProviderKind } from '../modules/voiceEngine';
import { GuardianConfig, SpeechSpeed } from '../types';

interface SettingsTabProps {
  guardianConfig: GuardianConfig;
  onUpdateGuardianConfig: (next: GuardianConfig) => void;
  seniorGuidedMode: boolean;
  onToggleSeniorMode: () => void;
  privateEarphoneMode: boolean;
  onTogglePrivateEarphoneMode: () => void;
  publicReceiptAnnouncement: boolean;
  onTogglePublicReceiptAnnouncement: () => void;
  speechSpeed: SpeechSpeed;
  onChangeSpeechSpeed: (speed: SpeechSpeed) => void;
  availableVoices: SpeechSynthesisVoice[];
  selectedVoiceURI: string | null;
  activeVoiceLabel: string | null;
  onSelectVoiceURI: (uri: string | null) => void;
  onTestFemaleVoice: () => void;
  sttProvider: STTProviderKind;
  onChangeSTTProvider: (provider: STTProviderKind) => void;
  wisprApiKey: string;
  onChangeWisprApiKey: (key: string) => void;
  geminiApiKey?: string;
  onChangeGeminiApiKey?: (key: string) => void;
  envGeminiKeyConfigured?: boolean;
  aiConnectionStatus?: {
    state: 'idle' | 'testing' | 'connected' | 'error';
    message: string;
  };
  onTestGeminiConnection?: () => void;
  adapterNames: { stt: string; tts: string };
  requireWakeWord?: boolean;
  onToggleRequireWakeWord?: () => void;
  onClose: () => void;
}

const SPEED_LABELS: Record<SpeechSpeed, string> = {
  slow: 'SLOW (0.65x)',
  normal: 'NORMAL (0.82x)',
  fast: 'FAST (0.98x)',
};

export const SettingsTab: React.FC<SettingsTabProps> = ({
  guardianConfig,
  onUpdateGuardianConfig,
  seniorGuidedMode,
  onToggleSeniorMode,
  privateEarphoneMode,
  onTogglePrivateEarphoneMode,
  publicReceiptAnnouncement,
  onTogglePublicReceiptAnnouncement,
  speechSpeed,
  onChangeSpeechSpeed,
  availableVoices,
  selectedVoiceURI,
  activeVoiceLabel,
  onSelectVoiceURI,
  onTestFemaleVoice,
  sttProvider,
  onChangeSTTProvider,
  wisprApiKey,
  onChangeWisprApiKey,
  geminiApiKey = '',
  onChangeGeminiApiKey,
  envGeminiKeyConfigured = false,
  aiConnectionStatus,
  onTestGeminiConnection,
  adapterNames,
  requireWakeWord = true,
  onToggleRequireWakeWord,
  onClose,
}) => {
  const [passkeyStatus, setPasskeyStatus] = useState<string | null>(null);

  const handleTestPasskey = async () => {
    const res = await verifyUserPresenceWithPasskey(false);
    setPasskeyStatus(res.note);
  };

  const femaleFirstVoices = [...availableVoices].sort((a, b) => {
    const aMale = isLikelyMaleVoice(a) ? 1 : 0;
    const bMale = isLikelyMaleVoice(b) ? 1 : 0;
    if (aMale !== bMale) return aMale - bMale;
    return a.name.localeCompare(b.name);
  });

  return (
    <section
      aria-labelledby="settings-heading"
      style={{ display: 'flex', flexDirection: 'column', gap: '16px' }}
    >
      {/* Universal Close / Back to Home Bar */}
      <div className="subview-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
          <Settings size={24} color="#00BAF2" aria-hidden="true" />
          <div>
            <div style={{ fontWeight: 900, fontSize: '1.1rem', color: '#FFFFFF' }}>
              Guardian &amp; Voice Settings
            </div>
            <div style={{ fontSize: '0.8rem', color: '#94A3B8' }}>
              Say &quot;Close settings&quot; or &quot;Go back&quot; anytime
            </div>
          </div>
        </div>
        <button
          type="button"
          className="btn-close-universal"
          onClick={onClose}
          aria-label="Close Settings and return to Home"
        >
          <X size={20} aria-hidden="true" />
          <ArrowLeft size={18} aria-hidden="true" />
          Close
        </button>
      </div>

      {/* AI Conversational NLU Router (Gemini 3.5 Flash-Lite + Local Fuzzy Fallback) */}
      <div className="card card-highlight">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
          <h3 style={{ margin: 0, color: '#00BAF2' }}>
            AI Conversational NLU (Gemini 3.5 Flash-Lite)
          </h3>
          <span className="toggle-pill">
            {aiConnectionStatus?.state === 'connected'
              ? 'Connected: Gemini 3.5 Flash-Lite'
              : aiConnectionStatus?.state === 'error'
                ? 'API Error — Local Fallback'
                : geminiApiKey.trim() || envGeminiKeyConfigured
                  ? 'Key Configured'
                  : 'Local Fuzzy Fallback'}
          </span>
        </div>
        {onChangeGeminiApiKey && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <label htmlFor="settings-gemini-key" style={{ fontWeight: 700 }}>
              Gemini API Key (`VITE_GEMINI_API_KEY` or demo override)
            </label>
            <div style={{ display: 'flex', gap: '8px', flexWrap: 'wrap' }}>
              <input
                id="settings-gemini-key"
                type="password"
                className="text-input"
                style={{ flex: 1, minWidth: '200px' }}
                placeholder={
                  envGeminiKeyConfigured
                    ? 'Using VITE_GEMINI_API_KEY from environment (paste here to override)'
                    : 'Paste Gemini API key from aistudio.google.com'
                }
                value={geminiApiKey}
                onChange={(e) => onChangeGeminiApiKey(e.target.value)}
              />
              {onTestGeminiConnection && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={aiConnectionStatus?.state === 'testing'}
                  onClick={onTestGeminiConnection}
                >
                  {aiConnectionStatus?.state === 'testing' ? 'Testing...' : 'Test AI Connection'}
                </button>
              )}
              {geminiApiKey && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onChangeGeminiApiKey('')}
                >
                  Clear
                </button>
              )}
            </div>
            {aiConnectionStatus && (
              <div
                role="status"
                aria-live="polite"
                style={{
                  fontSize: '0.88rem',
                  fontWeight: 700,
                  color:
                    aiConnectionStatus.state === 'connected'
                      ? '#4ADE80'
                      : aiConnectionStatus.state === 'error'
                        ? '#F87171'
                        : '#CBD5E1',
                }}
              >
                {aiConnectionStatus.message}
              </div>
            )}
            <p style={{ margin: 0, fontSize: '0.88rem', color: '#CBD5E1' }}>
              Enables structured multi-turn Hinglish/English intent &amp; entity extraction via{' '}
              <code>gemini-3.5-flash-lite</code>. Deterministic code still guards balance, confirmation, and Guardian limits.
            </p>
          </div>
        )}
      </div>

      {/* Speech-to-Text Engine (Wispr Flow + Web Speech) */}
      <div className="card card-highlight">
        <h2
          id="settings-heading"
          style={{
            margin: 0,
            color: '#FFD60A',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <Mic size={24} aria-hidden="true" />
          Voice Input Engine (Wispr Flow &amp; Browser STT)
        </h2>

        {/* Alexa / Siri Strict Wake-Word Toggle */}
        <button
          type="button"
          className="toggle-tile"
          aria-pressed={requireWakeWord}
          onClick={onToggleRequireWakeWord}
          style={{ marginTop: '10px' }}
        >
          <div>
            <div style={{ fontWeight: 700 }}>
              Require &quot;Suno Chai&quot; Wake Word (Alexa / Siri Mode)
            </div>
            <div style={{ fontSize: '0.88rem', color: '#E4E4E7' }}>
              When ON, commands only execute if you say &quot;Suno Chai&quot; or &quot;Chai&quot;. Ambient chatter is safely ignored.
            </div>
          </div>
          <span className="toggle-pill">{requireWakeWord ? 'ON' : 'OFF'}</span>
        </button>

        <div className="speed-group" role="group" aria-label="Speech Recognition Engine" style={{ flexWrap: 'wrap', marginTop: '12px' }}>
          <button
            type="button"
            className="speed-btn"
            aria-pressed={sttProvider === 'web_speech'}
            onClick={() => onChangeSTTProvider('web_speech')}
          >
            Web Speech API
          </button>
          <button
            type="button"
            className="speed-btn"
            aria-pressed={sttProvider === 'wispr_flow_api'}
            onClick={() => onChangeSTTProvider('wispr_flow_api')}
          >
            Wispr Flow API (16kHz WAV)
          </button>
          <button
            type="button"
            className="speed-btn"
            aria-pressed={sttProvider === 'wispr_desktop'}
            onClick={() => onChangeSTTProvider('wispr_desktop')}
          >
            Wispr Flow Desktop Dictation
          </button>
        </div>

        {sttProvider === 'wispr_flow_api' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
            <label htmlFor="wispr-api-key-input" style={{ fontWeight: 700 }}>
              Wispr Flow API Key or Client JWT (kept in session memory only)
            </label>
            <input
              id="wispr-api-key-input"
              type="password"
              className="text-input"
              placeholder="Paste Wispr Flow Bearer token from platform.wisprflow.ai"
              value={wisprApiKey}
              onChange={(e) => onChangeWisprApiKey(e.target.value)}
            />
            <p style={{ margin: 0, fontSize: '0.9rem', color: '#E4E4E7' }}>
              Captures short push-to-talk audio, encodes 16kHz mono PCM WAV Base64, and calls{' '}
              <code>POST https://api.wisprflow.ai/api</code> with ChaiPe Hinglish &amp; contact dictionary hints.
            </p>
          </div>
        )}

        {sttProvider === 'wispr_desktop' && (
          <p style={{ margin: 0, color: '#E4E4E7' }}>
            <strong>Wispr Flow Desktop Mode:</strong> Tapping the mic button or pressing Spacebar focuses the Command Input box so you can dictate seamlessly with your Wispr Flow desktop hotkey (auto-formatted Hinglish/English).
          </p>
        )}
      </div>

      {/* Female Voice & Speech Speed */}
      <div className="card">
        <h3
          style={{
            margin: 0,
            color: '#FFD60A',
            display: 'flex',
            alignItems: 'center',
            gap: '8px',
          }}
        >
          <Volume2 size={22} aria-hidden="true" />
          Female Voice, Audio Speed &amp; Senior Guided Mode
        </h3>

        <div
          style={{
            padding: '12px 14px',
            borderRadius: '12px',
            border: '2px solid #3A3A44',
            background: '#000000',
            display: 'flex',
            flexDirection: 'column',
            gap: '10px',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', justifyContent: 'space-between', alignItems: 'center', gap: '10px' }}>
            <div>
              <div style={{ fontWeight: 700, color: '#FFD60A' }}>Active Female TTS Voice</div>
              <div style={{ fontSize: '0.95rem', color: '#E4E4E7' }}>
                {activeVoiceLabel ?? 'Auto-selecting best available female voice...'}
              </div>
            </div>
            <button type="button" className="btn btn-primary" onClick={onTestFemaleVoice}>
              <Volume2 size={18} aria-hidden="true" />
              Test Voice
            </button>
          </div>

          {femaleFirstVoices.length > 0 && (
            <div>
              <label htmlFor="female-voice-select" style={{ fontWeight: 700 }}>
                Choose Browser Voice (Female Voices Ranked First)
              </label>
              <select
                id="female-voice-select"
                className="text-input"
                style={{ width: '100%', marginTop: '6px' }}
                value={selectedVoiceURI ?? ''}
                onChange={(e) => onSelectVoiceURI(e.target.value || null)}
              >
                <option value="">Auto (Best Female Indian/English Voice)</option>
                {femaleFirstVoices.map((v) => (
                  <option key={v.voiceURI} value={v.voiceURI}>
                    {isLikelyMaleVoice(v) ? '[Other] ' : '[Female/Preferred] '}
                    {v.name} ({v.lang})
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        <div className="controls-grid">
          <button
            type="button"
            className="toggle-tile"
            aria-pressed={seniorGuidedMode}
            onClick={onToggleSeniorMode}
          >
            <span>Senior Guided Mode (one simple step at a time)</span>
            <span className="toggle-pill">{seniorGuidedMode ? 'ON' : 'OFF'}</span>
          </button>

          <button
            type="button"
            className="toggle-tile"
            aria-pressed={privateEarphoneMode}
            onClick={onTogglePrivateEarphoneMode}
          >
            <span>Private Earphone Mode (speaks balances, UPI IDs &amp; fraud warnings)</span>
            <span className="toggle-pill">{privateEarphoneMode ? 'ON' : 'OFF'}</span>
          </button>

          <button
            type="button"
            className="toggle-tile"
            aria-pressed={publicReceiptAnnouncement}
            onClick={onTogglePublicReceiptAnnouncement}
          >
            <span>Public Receipt Announcement (&quot;Payment successful&quot; for merchant)</span>
            <span className="toggle-pill">{publicReceiptAnnouncement ? 'ON' : 'OFF'}</span>
          </button>
        </div>

        <div>
          <p style={{ margin: '0 0 8px', fontWeight: 700 }}>Speech Speed (Calm Senior-Friendly Rates)</p>
          <div className="speed-group" role="group" aria-label="Speech Speed">
            {(['slow', 'normal', 'fast'] as SpeechSpeed[]).map((spd) => (
              <button
                key={spd}
                type="button"
                className="speed-btn"
                aria-pressed={speechSpeed === spd}
                onClick={() => onChangeSpeechSpeed(spd)}
              >
                {SPEED_LABELS[spd]}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Guardian Settings */}
      <div className="card">
        <h3
          style={{
            margin: 0,
            color: '#FFD60A',
            display: 'flex',
            alignItems: 'center',
            gap: '10px',
          }}
        >
          <Shield size={22} aria-hidden="true" />
          Family Guardian Co-Sign (FamPay / UPI Circle Style)
        </h3>

        <button
          type="button"
          className="toggle-tile"
          aria-pressed={guardianConfig.enabled}
          onClick={() =>
            onUpdateGuardianConfig({ ...guardianConfig, enabled: !guardianConfig.enabled })
          }
        >
          <span>Require Guardian Co-Sign Above Self-Approval Limit</span>
          <span className="toggle-pill">{guardianConfig.enabled ? 'ON' : 'OFF'}</span>
        </button>

        <div>
          <label htmlFor="guardian-name-input" style={{ fontWeight: 700 }}>
            Trusted Guardian Name
          </label>
          <input
            id="guardian-name-input"
            type="text"
            className="text-input"
            style={{ width: '100%', marginTop: '6px' }}
            value={guardianConfig.guardianName}
            onChange={(e) =>
              onUpdateGuardianConfig({ ...guardianConfig, guardianName: e.target.value })
            }
          />
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label htmlFor="guardian-limit-slider" style={{ fontWeight: 700 }}>
              Self-Approval Limit (Pay independently up to):
            </label>
            <strong style={{ color: '#FFD60A', fontSize: '1.35rem' }}>
              ₹{guardianConfig.limit}
            </strong>
          </div>
          <input
            id="guardian-limit-slider"
            type="range"
            className="range-slider"
            min={100}
            max={5000}
            step={100}
            value={guardianConfig.limit}
            onChange={(e) =>
              onUpdateGuardianConfig({ ...guardianConfig, limit: Number(e.target.value) })
            }
          />
          <div className="chip-grid" style={{ marginTop: '8px' }}>
            {[300, 500, 1000, 2000].map((preset) => (
              <button
                key={preset}
                type="button"
                className="speed-btn"
                aria-pressed={guardianConfig.limit === preset}
                onClick={() => onUpdateGuardianConfig({ ...guardianConfig, limit: preset })}
              >
                ₹{preset}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Biometric & Privacy */}
      <div className="card">
        <h3 style={{ margin: 0, color: '#FFD60A', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Fingerprint size={22} aria-hidden="true" />
          Verified Voice + Device Biometric Check
        </h3>
        <p style={{ margin: 0, color: '#E4E4E7' }}>
          Payments confirm via ChaiPe&apos;s instant in-app{' '}
          <strong>Verified Voice + Device Biometric Check</strong> without triggering browser passkey popups.
          ChaiPe never collects or stores UPI PINs.
        </p>
        <button type="button" className="btn" onClick={handleTestPasskey}>
          <Fingerprint size={20} aria-hidden="true" />
          Test Verified Voice + Device Biometric Check
        </button>
        {passkeyStatus && (
          <p aria-live="polite" style={{ margin: 0, color: '#4ADE80', fontWeight: 600 }}>
            {passkeyStatus}
          </p>
        )}
      </div>

      <div className="card">
        <h3 style={{ margin: 0, color: '#FFD60A', display: 'flex', alignItems: 'center', gap: '8px' }}>
          <Lock size={22} aria-hidden="true" />
          Browser Privacy &amp; Speech Adapter Architecture
        </h3>
        <ul style={{ margin: 0, paddingLeft: '20px', color: '#E4E4E7' }}>
          <li>
            <strong>No Background Listening:</strong> Wake phrases containing &quot;Suno Chai&quot; or &quot;Chai&quot; work only while this browser tab is open — never when closed or suspended.
          </li>
          <li>
            <strong>No Continuous Ambient Streaming:</strong> ChaiPe never streams continuous ambient audio to remote servers.
          </li>
          <li>
            <strong>Active STT Adapter:</strong> {adapterNames.stt}
          </li>
          <li>
            <strong>Active TTS Adapter:</strong> {adapterNames.tts}
          </li>
        </ul>
      </div>
    </section>
  );
};

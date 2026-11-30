import jsQR from 'jsqr';
import { DemoQrPreset, FraudStatus } from '../types';

export function playRadarSearchingPulse(): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(520, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(640, ctx.currentTime + 0.08);
    gain.gain.setValueAtTime(0.035, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.11);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.11);
    setTimeout(() => void ctx.close(), 180);
  } catch {
    // Ignore audio context restriction in headless or locked browsers
  }
}

export function playQrDetectedTone(status?: FraudStatus): void {
  if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
  try {
    const ctx = new AudioContext();
    const scheduleTone = (
      freqStart: number,
      freqEnd: number,
      startOffset: number,
      duration: number,
      type: OscillatorType = 'sine',
      peakGain = 0.08
    ) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = type;
      const t0 = ctx.currentTime + startOffset;
      osc.frequency.setValueAtTime(freqStart, t0);
      osc.frequency.exponentialRampToValueAtTime(freqEnd, t0 + duration);
      gain.gain.setValueAtTime(peakGain, t0);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + duration + 0.02);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0);
      osc.stop(t0 + duration + 0.03);
    };

    if (status === 'VERIFIED') {
      scheduleTone(660, 740, 0, 0.09);
      scheduleTone(880, 1046, 0.1, 0.14);
    } else if (status === 'UNVERIFIED') {
      scheduleTone(540, 540, 0, 0.09);
      scheduleTone(540, 540, 0.13, 0.09);
    } else if (status === 'WARNING') {
      scheduleTone(780, 560, 0, 0.11, 'triangle', 0.09);
      scheduleTone(780, 560, 0.15, 0.13, 'triangle', 0.09);
    } else if (status === 'BLOCKED') {
      scheduleTone(320, 180, 0, 0.22, 'sawtooth', 0.06);
    } else {
      scheduleTone(740, 980, 0, 0.12);
    }

    setTimeout(() => void ctx.close(), 450);
  } catch {
    // Ignore audio context restriction
  }
}

export const DEMO_QR_PRESETS: DemoQrPreset[] = [
  {
    id: 'verified_shop',
    label: '1. Verified Shop QR (Laxmi Kirana Stores)',
    shortDesc: 'Trusted merchant — great for testing voice renaming after paying',
    payload: 'upi://pay?pa=laxmikirana@okaxis&pn=M/S%20LAXMI%20KIRANA%20STORES&cu=INR',
    expectedBadge: 'VERIFIED',
  },
  {
    id: 'unverified_personal',
    label: '2. Unverified Personal QR (Ramesh Kumar)',
    shortDesc: 'Valid UPI URI, not in trusted registry (discloses limitation)',
    payload: 'upi://pay?pa=ramesh9821@okicici&pn=Ramesh%20Kumar&cu=INR',
    expectedBadge: 'UNVERIFIED',
  },
  {
    id: 'suspicious_prefilled',
    label: '3. High-Value / Suspicious Pre-Filled QR (₹2,500)',
    shortDesc: 'Triggers Fraud Warning + Guardian Approval (> ₹500 / ₹1,000)',
    payload: 'upi://pay?pa=unknown123@upi&pn=Quick%20Electronics&am=2500&cu=INR',
    expectedBadge: 'WARNING',
  },
  {
    id: 'malformed_invalid',
    label: '4. Malformed / Invalid QR Payload',
    shortDesc: 'Blocked immediately with spoken error explanation',
    payload: 'http://fake-qr-link.invalid/pay?account=bad_data',
    expectedBadge: 'BLOCKED',
  },
];

export interface CameraScannerHandle {
  stop: () => void;
}

export async function startCameraQrScanner(params: {
  videoEl: HTMLVideoElement;
  canvasEl: HTMLCanvasElement;
  acousticRadarEnabled?: boolean;
  onDetected: (payload: string) => void;
  onError: (message: string) => void;
}): Promise<CameraScannerHandle> {
  if (
    typeof navigator === 'undefined' ||
    !navigator.mediaDevices ||
    !navigator.mediaDevices.getUserMedia
  ) {
    params.onError(
      'Camera access is unavailable in this browser context. You can use the Demo QR Simulator presets below.'
    );
    return { stop: () => undefined };
  }

  let stream: MediaStream | null = null;
  let rafId = 0;
  let stopped = false;
  let lastRadarPulseAt = 0;
  const radarAudio = params.acousticRadarEnabled ?? true;

  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
  } catch (err) {
    const msg =
      err instanceof Error
        ? `Camera permission denied or unavailable (${err.message}). Use the Demo QR Simulator presets below.`
        : 'Could not open camera. Use the Demo QR Simulator presets below.';
    params.onError(msg);
    return { stop: () => undefined };
  }

  params.videoEl.srcObject = stream;
  params.videoEl.setAttribute('playsinline', 'true');

  try {
    await params.videoEl.play();
  } catch {
    // Some browsers auto-play on metadata
  }

  const ctx = params.canvasEl.getContext('2d', { willReadFrequently: true });

  const tick = () => {
    if (stopped) return;
    if (
      ctx &&
      params.videoEl.readyState >= HTMLMediaElement.HAVE_ENOUGH_DATA &&
      params.videoEl.videoWidth > 0 &&
      params.videoEl.videoHeight > 0
    ) {
      if (radarAudio && Date.now() - lastRadarPulseAt >= 1200) {
        lastRadarPulseAt = Date.now();
        playRadarSearchingPulse();
      }
      params.canvasEl.width = params.videoEl.videoWidth;
      params.canvasEl.height = params.videoEl.videoHeight;
      ctx.drawImage(params.videoEl, 0, 0, params.canvasEl.width, params.canvasEl.height);
      const imageData = ctx.getImageData(0, 0, params.canvasEl.width, params.canvasEl.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height, {
        inversionAttempts: 'attemptBoth',
      });
      if (code && code.data) {
        stopped = true;
        stream?.getTracks().forEach((t) => t.stop());
        if (radarAudio) {
          playQrDetectedTone();
        }
        params.onDetected(code.data);
        return;
      }
    }
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);

  return {
    stop: () => {
      stopped = true;
      if (rafId) cancelAnimationFrame(rafId);
      stream?.getTracks().forEach((t) => t.stop());
      if (params.videoEl.srcObject) {
        params.videoEl.srcObject = null;
      }
    },
  };
}

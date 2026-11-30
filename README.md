# ChaiPe — Bilingual Voice-First UPI Financial Co-Pilot ("Suno Chai")

ChaiPe is an accessibility-first Progressive Web App (PWA) built for **Build for Bharat** to empower **blind, visually impaired, and elderly users in India** to make safe, independent UPI payments by voice in **English, Hinglish, and Hindi**.

> **Zero-Key Demo Ready:** ChaiPe runs end-to-end with **zero `.env` files and zero API keys**. All simulated wallet balances (seeded at ₹3,500), passbook ledgers, QR checks, and Guardian approvals run locally in your browser via ChaiPe's built-in deterministic & fuzzy NLP engine. ChaiPe never collects or stores bank UPI PINs.

---

## Quick Start (Zero-Key Docker Setup)

Start the entire production app in a single command (no `.env` or Gemini key required):

```bash
docker compose up --build
```

Then open **`http://localhost:3000`** in Chrome or any modern browser.

- Container port `3000:3000` serves the compiled Nginx production bundle directly.
- Without `VITE_GEMINI_API_KEY`, the UI clearly shows **`Key not set — Running in Zero-Key Local NLP Backup Mode`** and routes all commands through the built-in local NLP engine automatically.
- To stop and clean up the container:
  ```bash
  docker compose down
  ```

---

## Key Features

- **`"Suno Chai"` Active Voice Session:** Say `"Suno Chai"` (or `"Hey Chai"`) once to unlock an active listening session (`Chai Active — Listening`) across multi-turn disambiguation, amount entry, QR scanning, and confirmation—ending only on `"Go to sleep"`, `"Bye Chai"`, `"Stop listening"`, or 30 seconds of inactivity.
- **Strict Two-Step Confirmation & Safety Invariants:** Every outgoing payment resolves exact vs. ambiguous contacts cleanly, enters an explicit `AWAITING_CONFIRMATION` gate with a 30-second timeout, verifies identity via an in-app **Verified Voice + Device Biometric Check** (no browser passkey popups), and enforces an Accidental Payment Guard against future-tense statements (`"Kal 500 dunga"`).
- **QR Fraud & Tampering Shield:** Live camera QR scanner (`getUserMedia` + `jsQR`) plus demo QR presets with risk verification (`VERIFIED`, `UNVERIFIED`, `WARNING`, `BLOCKED`) and mid-session recipient-switch detection.
- **Private Earphone vs. Public Receipt Audio Modes:** Redacts sensitive balances and UPI IDs in speaker mode when Private Earphone Mode is off, speaks non-interruptible critical confirmations/receipts cleanly without speaker self-cancellation, and includes Passbook **Read Last 5** + explicit **Stop Reading** button/voice stop controls.
- **Family Guardian Co-Sign Safety Net:** Payments exceeding a configurable rupee threshold pause cleanly in `AWAITING_GUARDIAN_APPROVAL` until approved or declined by the designated Family Guardian.
- **Hybrid Gemini 3.5 Flash-Lite + Zero-Key Local NLP Router:** Uses `gemini-3.5-flash-lite` structured NLU with rolling 6-turn context when an API key is configured, and seamlessly operates offline/zero-key via ChaiPe's deterministic phonetic fuzzy matcher (`routeWithLocalFuzzyFallback`).

---

## Optional: Local Node.js Development & Gemini Key Setup

**Prerequisites:** Node.js `18+` and `npm`.

```bash
npm install
npm test        # Runs Vitest suite (58 tests)
npm run build   # Type-checks (tsc) and builds production bundle
npm run dev     # Starts local Vite dev server (http://localhost:5173)
```

If you want to enable optional `gemini-3.5-flash-lite` NLU enhancements:
1. Copy `.env.example` to `.env` and replace `your_gemini_api_key_here` with a Gemini API key, **or**
2. Paste your key directly in the in-app **AI NLU Router -> Settings Drawer** at runtime.

---

## Architecture (`src/`)

- `src/App.tsx` — Main accessible Soundbox UI, voice session orchestration, and multi-tab navigation (`Home`, `Contacts`, `Scan QR`, `Passbook`, `Settings`).
- `src/modules/voiceEngine.ts` — `WebSpeechSTTAdapter`, `WisprFlowSTTAdapter`, and `WebSpeechTTSAdapter` lifecycle management with `utterance.onstart` / `onend` / `onerror` recognition locking, `UtteranceBuffer`, and session wake-word gating.
- `src/modules/stateMachine.ts` — Deterministic payment, disambiguation, QR, Passbook, and Guardian Co-Sign state transitions with mandatory `AUTHENTICATING_BIOMETRIC` debit invariant.
- `src/modules/aiNluService.ts` — Hybrid Gemini 3.5 Flash-Lite + local fuzzy/deterministic NLU router with 6-turn rolling history and zero-key fallback.
- `src/modules/contactResolver.ts` & `src/modules/contactDirectory.ts` — Phonetic/typo Hinglish contact resolution and `"Apni Dukaan"` nickname persistence.
- `src/modules/fraudShield.ts`, `src/modules/qrScanner.ts`, `src/modules/guardianService.ts`, `src/modules/walletStore.ts`, `src/modules/paymentService.ts`, `src/modules/expenseAnalytics.ts` — Domain modules & WCAG 2.2 AA components in `src/components/`.
- `src/test/pipopay.test.ts` — 58 automated Vitest tests covering intents, state machine invariants, STT/TTS lifecycle, multi-turn memory, wake sessions, and zero-key startup.

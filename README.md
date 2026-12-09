# YouTubeLiveTranslator (LEO) — Real-Time Subtitle Translation & AI Voice Dubbing

**YouTubeLiveTranslator (LEO)** is a real-time subtitle translation and optional voice dubbing system for **YouTube videos and live streams**. It combines a **Chrome Manifest V3 extension** (with an in-player LEO menu, transparent high-contrast subtitle overlay, and searchable bilingual transcript panel) with an optional **local NVIDIA CUDA GPU server** powered by Faster-Whisper and neural translation models.

No accounts, no paid API keys, and no cloud subscriptions required—works out of the box directly in Chrome, or pairs automatically with your local GPU for ultra-low-latency live stream translation.

---

## Privacy & Local-First Execution

- **No Accounts or API Keys:** Works immediately after loading the extension in Chrome—no login, no telemetry, and no third-party developer server in the middle.
- **100% Local Audio Processing:** In **Local GPU** mode, tab audio is streamed only to `127.0.0.1:8095` on your own machine (`Faster-Whisper` + `Helsinki-NLP/opus-mt`). In **Browser AI** mode, speech recognition runs completely inside Chrome's `offscreen` document via WebGPU / WebAssembly (`onnx-community/whisper-base` / `whisper-tiny`).
- **Open Source:** Every line of extension and backend code is transparent and verifiable in this repository.

---

## Architecture & Three Translation Modes

```mermaid
flowchart LR
    YT["YouTube Video / Live Stream"] -->|"Standard Video (Smart Auto)"| TRK["Timestamped Transcript + 8-Cue Lookahead"]
    YT -->|"Live Stream / No Captions"| CAP["Chrome tabCapture (16 kHz Mono PCM)"]
    CAP -->|"Local GPU Mode"| WS["FastAPI WebSocket (127.0.0.1:8095)"]
    WS --> VAD["Silero VAD + LocalAgreement-2 Sliding Window"]
    VAD --> STT["Faster-Whisper Turbo (CUDA int8_float16)"]
    STT --> NMT["Helsinki-NLP opus-mt (CUDA FP16)"]
    CAP -->|"Browser AI Mode"| WGPU["Transformers.js Whisper (WebGPU / WASM)"]
    TRK --> UI["Transparent Subtitle Overlay + Optional TTS Dubbing"]
    NMT --> UI
    WGPU --> UI
```

1. **Smart Auto (`Akıllı Otomatik`):** Automatically fetches timestamped transcripts on standard YouTube videos and pre-translates the next 8 cues ahead of playback for near-zero lag. On live streams or uncaptioned videos, seamlessly switches to `tabCapture` audio translation (automatically using your local GPU server if running, otherwise falling back to Browser AI).
2. **Browser AI (`Tarayıcı İçi — Ses`):** Runs Whisper speech recognition right inside Chrome using WebGPU (with WASM `q8` fallback) and overlapping VAD chunks—no Python installation needed.
3. **Local GPU (`Yerel GPU`):** Streams 16 kHz mono PCM16 audio over localhost WebSocket to a FastAPI server running `Faster-Whisper` + Silero VAD + LocalAgreement-2 hybrid streaming + `Helsinki-NLP/opus-mt` FP16 on CUDA for ~150–260 ms live translation.

---

## Features & Interface Walkthrough

### 1. Clean Transparent Live Subtitle Overlay
High-contrast bold subtitles sit cleanly above the YouTube control bar with a transparent background (`bgOpacity: 0%` by default), automatic reaction/hallucination filtering (`[Music]`, `[Applause]`, `(laughter)`, `*sighs*`, `♪`), native YouTube CC hiding while active, and automatic silence fade-out as soon as the speaker stops talking.

![Live Subtitle Overlay on YouTube Stream](screenshots/01-live-overlay.png)

### 2. In-Player LEO Control Button & Quick Settings Menu
A dedicated **LEO** icon integrates directly into the YouTube player control bar. Clicking it opens an in-player glassmorphic popover with quick on/off toggle, live target language switching, collapsible **Appearance & Full Transcript** controls, and **Voice Dubbing (TTS)** with automatic original-video volume ducking and adaptive speech rate.

![In-Player LEO Settings Menu](screenshots/02-player-menu.png)

### 3. Extension Popup with Collapsible Categories
The toolbar popup lets you choose the translation engine (`Akıllı Otomatik`, `Tarayıcı İçi`, `Yerel GPU`), search/pick source and target languages across 19 languages, customize font family, size, color, position, background opacity, dual-language display, and voice dubbing—all synced live to the active YouTube tab.

<img src="screenshots/03-extension-popup.png" width="360" alt="LEO Extension Popup" />

### 4. Searchable Bilingual Transcript Side Panel
Open **Altyazı Tam Metni** to browse the full timestamped transcript right next to the video. Filter by keyword, switch between **Translation**, **Original**, or **Both**, and click any line to jump directly to that exact second in the video.

![Searchable Bilingual Transcript Side Panel](screenshots/04-transcript-panel.png)

---

## Project Structure

- `extension/manifest.json` — Chrome Manifest V3 configuration (`tabCapture`, `offscreen`, `storage`, `scripting`, `activeTab`).
- `extension/background.js` — Service worker orchestrating tab audio capture, offscreen lifecycle, translation caching, and config syncing across tabs.
- `extension/content.js` — YouTube player integration: transparent subtitle overlay, LEO control-bar menu, live-stream detection, Android Player / Watch-page transcript extractor, 8-cue lookahead sync, Web Speech TTS dubbing with volume ducking, and searchable transcript side panel.
- `extension/offscreen.js` & `extension/offscreen.html` — In-browser WebGPU/WASM Whisper STT with adaptive RMS VAD + overlap word deduplication, plus localhost WebSocket bridge for Local GPU mode.
- `extension/popup.html` & `extension/popup.js` — Collapsible toolbar popup UI with live engine health check and style customization.
- `extension/overlay.css` — Styling for the subtitle overlay, pseudo-fullscreen `tabCapture` support, in-player LEO menu, and transcript side panel.
- `backend/server.py` — Local FastAPI + WebSocket server (`127.0.0.1:8095`) exposing `/api/health`, `/api/warmup`, and `/ws/translate`.
- `backend/gpu_translator.py` — `LiveTranslatorEngine` & `StreamingSession` implementing Silero VAD, LocalAgreement-2 + interim streaming, hallucination filtering, and CUDA FP16 MarianMT translation.
- `tests/test_backend.py` — Automated unit and FastAPI WebSocket protocol tests.

---

## How to Install & Run

### Option 1: Chrome Extension Only (No Python Setup Required)
1. Clone or download this repository:
   ```bash
   git clone https://github.com/EmreOuzouns/YouTubeLiveTranslator.git
   ```
2. Open Chrome and go to `chrome://extensions`.
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the `extension/` folder inside this repository.
5. Open any YouTube video or live stream, click the **LEO** icon on the video control bar (or the toolbar extension icon), and press **Başlat**.

### Option 2: Enable Local NVIDIA GPU Server (Lowest Latency)
For ~150–260 ms live stream translation on a local CUDA GPU:

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# Install PyTorch matching your CUDA version (https://pytorch.org/get-started/locally/)
pip install torch --index-url https://download.pytorch.org/whl/cu124

# Install server and model dependencies
pip install -r requirements.txt

# Start the local WebSocket server on http://127.0.0.1:8095
python backend/server.py
```

Once running, the extension automatically detects `http://127.0.0.1:8095/api/health` in **Smart Auto** or **Local GPU** mode.

### Running Automated Tests
```powershell
python -m unittest discover -s tests -v
```

---

## Latency & Accuracy Notes

- **Standard Videos:** Because YouTube provides timestamped captions/transcripts, **Smart Auto** pre-translates upcoming sentences with a `+0.12s` lookahead offset, keeping subtitles synchronized with speech.
- **Live Streams (Local GPU):** `StreamingSession` evaluates a sliding audio window every `0.50s` with Silero VAD (`threshold=0.5`, `beam_size=2`, `condition_on_previous_text=False`) and flushes/clears subtitles cleanly on `0.45s` of silence to prevent stale lines or Whisper repetition loops.
- **Live Streams (Browser AI):** Uses overlapping `0.8s` audio tails (`OVERLAP_SAMPLES = 12800`) and word-boundary deduplication so sentences split mid-utterance don't drop or repeat words.

---

## License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.

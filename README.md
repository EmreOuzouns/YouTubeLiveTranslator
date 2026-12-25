[English](README.md) | [Türkçe](README.tr.md)

# YouTubeLiveTranslator (LEO)

![CI](https://github.com/EmreOuzouns/YouTubeLiveTranslator/actions/workflows/ci.yml/badge.svg)

Real-time subtitle translation and optional voice dubbing for YouTube videos and live streams. The project has two parts: a Chrome Manifest V3 extension that runs directly in the browser, and an optional local FastAPI server that uses CUDA (`faster-whisper` and `Helsinki-NLP/opus-mt`) for lower latency on live streams.

No account or paid API key is needed.

## How it works

```mermaid
flowchart LR
    YT["YouTube Video / Live Stream"] -->|"Standard Video"| TRK["Timestamped Transcript + 8-Cue Lookahead"]
    YT -->|"Live Stream / No Captions"| CAP["Chrome tabCapture (16 kHz Mono PCM)"]
    CAP -->|"Local GPU"| WS["FastAPI WebSocket (127.0.0.1:8095)"]
    WS --> VAD["Silero VAD + LocalAgreement-2"]
    VAD --> STT["Faster-Whisper Turbo (CUDA)"]
    STT --> NMT["Helsinki-NLP opus-mt (CUDA FP16)"]
    CAP -->|"Browser AI"| WGPU["Transformers.js Whisper (WebGPU / WASM)"]
    TRK --> UI["Subtitle Overlay + Optional TTS"]
    NMT --> UI
    WGPU --> UI
```

Smart Auto (`Akıllı Otomatik`) fetches timestamped transcripts on normal videos and translates 8 cues ahead of playback. On live streams or videos without captions, it uses `tabCapture` audio translation and picks the local GPU server if running, falling back to Browser AI.

Browser AI (`Tarayıcı İçi`) runs Whisper inside Chrome's `offscreen` document via WebGPU or WASM `q8`. It needs no Python setup.

Local GPU (`Yerel GPU`) streams 16 kHz mono PCM16 audio over localhost WebSocket (`127.0.0.1:8095`) to a FastAPI server with Silero VAD, LocalAgreement-2 streaming, and CUDA FP16 translation (~150 to 260 ms latency on supported GPUs).

## Privacy

In Local GPU mode, audio only goes to `127.0.0.1:8095` on your own machine. In Browser AI mode, speech recognition runs locally inside Chrome. Nothing is sent to a third-party backend operated by this repository.

## Screenshots

### Subtitle overlay on a live stream
High-contrast subtitles above the YouTube control bar. Filters common sound cues (`[Music]`, `[Applause]`, `(laughter)`), hides native CC while active, and clears on silence.

![Live Subtitle Overlay on YouTube Stream](screenshots/01-live-overlay.png)

### Player menu
Clicking the LEO button inside the YouTube control bar opens quick settings for on/off toggle, target language, appearance, full transcript, and voice dubbing (TTS) with volume ducking.

![In-Player LEO Settings Menu](screenshots/02-player-menu.png)

### Extension popup
Engine selector, 19 languages with search, font/size/color/position/opacity controls, dual-language toggle, and TTS settings synced live to the active tab.

<img src="screenshots/03-extension-popup.png" width="360" alt="LEO Extension Popup" />

### Transcript side panel
Searchable timestamped transcript next to the video with Translation, Original, or Both views. Clicking a line seeks to that second.

![Searchable Bilingual Transcript Side Panel](screenshots/04-transcript-panel.png)

## Project structure

```text
extension/
  manifest.json        Chrome Manifest V3 config
  background.js        Tab audio capture, offscreen lifecycle, cache, config sync
  content.js           YouTube overlay, player menu, transcript extractor, TTS, side panel
  offscreen.js / .html Browser WebGPU/WASM Whisper and localhost WebSocket bridge
  popup.html / .js     Toolbar popup UI and engine health check
  overlay.css          Overlay, player menu, fullscreen and side panel styles
backend/
  server.py            Local FastAPI + WebSocket server (/api/health, /api/warmup, /ws/translate)
  gpu_translator.py    Silero VAD, LocalAgreement-2 streaming, MarianMT CUDA translation
tests/
  test_backend.py      Unit and WebSocket protocol tests
```

## Setup

### Extension only (no Python)
1. Clone the repository:
   ```bash
   git clone https://github.com/EmreOuzouns/YouTubeLiveTranslator.git
   ```
2. Open `chrome://extensions` in Chrome and turn on Developer mode.
3. Click Load unpacked and choose the `extension/` folder.
4. Open a YouTube video or live stream, click the LEO icon, and press Başlat.

### With local NVIDIA GPU server
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# Install PyTorch for your CUDA version (https://pytorch.org/get-started/locally/)
pip install torch --index-url https://download.pytorch.org/whl/cu124

pip install -r requirements.txt
python backend/server.py
```

The extension detects `http://127.0.0.1:8095/api/health` automatically in Smart Auto and Local GPU modes.

### Tests
```powershell
python -m unittest discover -s tests -v
```

## Technical notes

- Normal videos use a `+0.12s` lookahead offset for translated cues.
- `StreamingSession` checks a sliding window every `0.50s` with Silero VAD (`threshold=0.5`, `beam_size=2`, `condition_on_previous_text=False`) and clears text after `0.45s` of silence.
- Browser AI keeps a `0.8s` audio overlap (`OVERLAP_SAMPLES = 12800`) and drops repeated words at chunk boundaries.

## License

MIT License. See [LICENSE](LICENSE).

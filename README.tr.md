[English](README.md) | [Türkçe](README.tr.md)

# YouTubeLiveTranslator (LEO)

![CI](https://github.com/EmreOuzouns/YouTubeLiveTranslator/actions/workflows/ci.yml/badge.svg)

YouTube videoları ve canlı yayınları için gerçek zamanlı altyazı çevirisi ve isteğe bağlı seslendirme aracı. Doğrudan tarayıcıda çalışan Chrome Manifest V3 eklentisi ve canlı yayınlarda daha düşük gecikme için isteğe bağlı yerel FastAPI + CUDA (`faster-whisper` ve `Helsinki-NLP/opus-mt`) sunucusundan oluşur.

Hesap veya ücretli API anahtarı gerektirmez.

## Çalışma şekli

```mermaid
flowchart LR
    YT["YouTube Video / Canlı Yayın"] -->|"Normal Video"| TRK["Zaman Damgalı Altyazı + 8 Satır Ön Çeviri"]
    YT -->|"Canlı Yayın / Altyazısız"| CAP["Chrome tabCapture (16 kHz Mono PCM)"]
    CAP -->|"Yerel GPU"| WS["FastAPI WebSocket (127.0.0.1:8095)"]
    WS --> VAD["Silero VAD + LocalAgreement-2"]
    VAD --> STT["Faster-Whisper Turbo (CUDA)"]
    STT --> NMT["Helsinki-NLP opus-mt (CUDA FP16)"]
    CAP -->|"Tarayıcı İçi"| WGPU["Transformers.js Whisper (WebGPU / WASM)"]
    TRK --> UI["Altyazı Katmanı + İsteğe Bağlı TTS"]
    NMT --> UI
    WGPU --> UI
```

**Akıllı Otomatik** modu normal videolarda zaman damgalı altyazıları çekip oynatma konumunun 8 satır önünden çevirir. Canlı yayınlarda veya altyazısız videolarda `tabCapture` ile sesi yakalar; yerel GPU sunucusu açıksa onu, değilse tarayıcı içi modeli kullanır.

**Tarayıcı İçi** modu Python kurulumu gerektirmeden Chrome'un `offscreen` belgesinde WebGPU veya WASM `q8` üzerinden Whisper çalıştırır.

**Yerel GPU** modu 16 kHz mono PCM16 sesi `127.0.0.1:8095` üzerinden yerel FastAPI sunucusuna aktarır. Silero VAD, LocalAgreement-2 ve CUDA FP16 çevirisiyle desteklenen ekran kartlarında yaklaşık 150 - 260 ms gecikmeyle çalışır.

## Gizlilik

Yerel GPU modunda ses yalnızca bilgisayarınızdaki `127.0.0.1:8095` adresine gider. Tarayıcı içi modda konuşma tanıma tamamen Chrome içinde çalışır.

## Ekran görüntüleri

### Canlı yayında altyazı katmanı
YouTube kontrol çubuğunun üstünde yüksek kontrastlı altyazı; `[Music]`, `[Applause]` gibi ses etiketlerini filtreler.

![Canlı Altyazı Katmanı](screenshots/01-live-overlay.png)

### Oynatıcı menüsü
YouTube kontrol çubuğundaki LEO düğmesi açma/kapama, hedef dil, görünüm, tam metin ve seslendirme (TTS) ayarlarını açar.

![Oynatıcı Menüsü](screenshots/02-player-menu.png)

### Eklenti penceresi
Motor seçimi, aramalı 19 dil listesi, yazı tipi/boyut/renk/konum/saydamlık ayarları ve çift dil geçişi.

<img src="screenshots/03-extension-popup.png" width="360" alt="LEO Eklenti Penceresi" />

### Altyazı yan paneli
Videonun yanında aranabilir, zaman damgalı metin paneli. Bir satıra tıklamak videoyu o saniyeye sarar.

![Altyazı Yan Paneli](screenshots/04-transcript-panel.png)

## Kurulum

### Yalnızca eklenti (Python olmadan)
1. Depoyu klonlayın:
   ```bash
   git clone https://github.com/EmreOuzouns/YouTubeLiveTranslator.git
   ```
2. Chrome'da `chrome://extensions` adresini açıp Geliştirici modunu etkinleştirin.
3. Paketlenmemiş öğe yükle seçeneğiyle `extension/` klasörünü seçin.
4. Bir YouTube videosu veya canlı yayın açıp LEO simgesinden **Başlat**'a basın.

### Yerel NVIDIA GPU sunucusu ile
```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1

# CUDA sürümünüze göre PyTorch kurun (https://pytorch.org/get-started/locally/)
pip install torch --index-url https://download.pytorch.org/whl/cu124

pip install -r requirements.txt
python backend/server.py
```

## Testler

```powershell
python -m unittest discover -s tests -v
```

## Lisans

MIT Lisansı. Ayrıntılar için [LICENSE](LICENSE) dosyasına bakabilirsiniz.

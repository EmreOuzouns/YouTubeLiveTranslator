"""Yerel RTX 4070 (CUDA) YouTube Canlı Çeviri Motoru.

Boru hattı:
1. Faster-Whisper turbo (CUDA int8_float16, beam_size=1) -> ~90-160 ms
2. Helsinki-NLP/opus-mt-tc-big-en-tr (CUDA FP16) -> ~35-80 ms
Toplam hedef gecikme: ~150-260 ms (cümle/parça bazlı canlı altyazı)
"""
from __future__ import annotations

import os
import re
import threading
import time
from typing import Any

os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")

try:
    import truststore  # type: ignore

    truststore.inject_into_ssl()
except Exception:
    pass

try:
    import huggingface_hub.file_download as _hf_fd  # type: ignore

    _hf_fd.are_symlinks_supported = lambda cache_dir=None: False
except Exception:
    pass

import numpy as np  # type: ignore

try:
    import torch  # type: ignore

    HAS_TORCH = True
    HAS_CUDA = bool(torch.cuda.is_available())
    GPU_NAME = torch.cuda.get_device_name(0) if HAS_CUDA else ""
except Exception:
    torch = None  # type: ignore
    HAS_TORCH = False
    HAS_CUDA = False
    GPU_NAME = ""

EN_TGT_MODELS = {
    "tr": "Helsinki-NLP/opus-mt-tc-big-en-tr",
    "de": "Helsinki-NLP/opus-mt-en-de",
    "fr": "Helsinki-NLP/opus-mt-en-fr",
    "es": "Helsinki-NLP/opus-mt-en-es",
    "it": "Helsinki-NLP/opus-mt-en-it",
    "ru": "Helsinki-NLP/opus-mt-en-ru",
    "ar": "Helsinki-NLP/opus-mt-en-ar",
}

HALLUCINATION_SUBSTRINGS = (
    "thank you for watching",
    "thanks for watching",
    "please subscribe",
    "like and subscribe",
    "see you in the next",
    "amara.org",
    "subtitles by",
    "captions by",
    "altyazi",
    "abone ol",
    "♪",
    "[music]",
    "(music)",
)

HALLUCINATION_EXACT = {
    "you",
    "thank you",
    "thanks",
    "bye",
    "ok",
    "okay",
    "yes",
    "no",
    "uh",
    "um",
    "hmm",
    "...",
}


class LiveTranslatorEngine:
    def __init__(self) -> None:
        self.device = "cuda" if HAS_CUDA else "cpu"
        self.available = HAS_TORCH and HAS_CUDA
        self.gpu_name = GPU_NAME
        self.loading = False
        self.load_error = ""

        self._stt_lock = threading.Lock()
        self._trans_lock = threading.Lock()
        self._whisper: Any = None
        self._translators: dict[str, tuple[Any, Any]] = {}

    def status(self) -> dict[str, Any]:
        return {
            "gpuAvailable": self.available,
            "gpuName": self.gpu_name or None,
            "loading": self.loading,
            "loadError": self.load_error or None,
            "sttReady": self._whisper is not None,
            "translateReady": "tr" in self._translators,
        }

    def _ensure_whisper(self) -> Any:
        if self._whisper is not None:
            return self._whisper
        with self._stt_lock:
            if self._whisper is not None:
                return self._whisper
            from faster_whisper import WhisperModel  # type: ignore

            model_name = os.getenv("WHISPER_MODEL", "turbo").strip() or "turbo"
            ctype = "int8_float16" if HAS_CUDA else "int8"
            print(f"[YT-Live] Faster-Whisper ({model_name}, {ctype}) yükleniyor...", flush=True)
            t0 = time.perf_counter()
            try:
                mdl = WhisperModel(model_name, device=self.device, compute_type=ctype, local_files_only=True)
            except Exception:
                mdl = WhisperModel(model_name, device=self.device, compute_type=ctype)
            # CUDA kernel ısıtma
            dummy = np.zeros(8000, dtype=np.float32)
            list(mdl.transcribe(dummy, language="en", vad_filter=False, beam_size=1)[0])
            self._whisper = mdl
            print(f"[YT-Live] Faster-Whisper hazır ({int((time.perf_counter() - t0) * 1000)}ms)", flush=True)
            return self._whisper

    def _ensure_translator(self, target_lang: str = "tr") -> tuple[Any, Any] | None:
        tgt = target_lang.split("-")[0].lower().strip() or "tr"
        if tgt in self._translators:
            return self._translators[tgt]
        model_id = EN_TGT_MODELS.get(tgt)
        if not model_id:
            return None
        with self._trans_lock:
            if tgt in self._translators:
                return self._translators[tgt]
            from transformers import MarianMTModel, MarianTokenizer  # type: ignore

            print(f"[YT-Live] Çeviri modeli yükleniyor: {model_id} ...", flush=True)
            t0 = time.perf_counter()
            try:
                tok = MarianTokenizer.from_pretrained(model_id, local_files_only=True)
                dtype = torch.float16 if HAS_CUDA else torch.float32
                mdl = MarianMTModel.from_pretrained(model_id, dtype=dtype, local_files_only=True).to(self.device)
            except Exception:
                tok = MarianTokenizer.from_pretrained(model_id)
                dtype = torch.float16 if HAS_CUDA else torch.float32
                mdl = MarianMTModel.from_pretrained(model_id, dtype=dtype).to(self.device)
            mdl.eval()
            with torch.inference_mode():
                inp = tok(["Hello world."], return_tensors="pt", padding=True).to(self.device)
                mdl.generate(**inp, max_new_tokens=16, num_beams=1)
            if HAS_CUDA:
                torch.cuda.empty_cache()
            self._translators[tgt] = (tok, mdl)
            print(f"[YT-Live] Çeviri modeli hazır ({int((time.perf_counter() - t0) * 1000)}ms): {tgt}", flush=True)
            return self._translators[tgt]

    def warmup_async(self) -> None:
        if self.loading or (self._whisper is not None and "tr" in self._translators):
            return

        def _bg() -> None:
            self.loading = True
            self.load_error = ""
            try:
                self._ensure_translator("tr")
                self._ensure_whisper()
            except Exception as exc:
                self.load_error = str(exc)
                print(f"[YT-Live] Isıtma hatası: {exc}", flush=True)
            finally:
                self.loading = False

        threading.Thread(target=_bg, daemon=True, name="yt-gpu-warmup").start()

    @staticmethod
    def _clean_text(txt: str) -> str:
        cleaned = re.sub(r"\[[^\]]*\]", " ", txt)
        cleaned = re.sub(r"\*[^*]+\*", " ", cleaned)
        cleaned = re.sub(r"♪[^♪]*♪", " ", cleaned)
        cleaned = re.sub(r"[♪♫🎵🎶]+", " ", cleaned)
        cleaned = re.sub(
            r"\([^)]*(?:music|applause|laughter|laugh|cheering|cheer|sigh|gasp|scream|groan|cry|snicker|chuckle|pant|cough|clap|blank_audio|müzik|alkış|kahkaha|gülüş|nefes)[^)]*\)",
            " ",
            cleaned,
            flags=re.IGNORECASE,
        )
        cleaned = " ".join(cleaned.split()).strip()
        if re.fullmatch(r"\([^)]+\)", cleaned):
            return ""
        low = cleaned.lower()
        stripped = low.strip(".,!?;:\"'()[] ")
        if not stripped or len(stripped) < 2:
            return ""
        if stripped in HALLUCINATION_EXACT:
            return ""
        if any(bad in low for bad in HALLUCINATION_SUBSTRINGS):
            return ""
        return cleaned

    def process_pcm16(
        self, pcm_bytes: bytes, source_lang: str = "auto", target_lang: str = "tr"
    ) -> dict[str, Any] | None:
        """16 kHz mono Int16 PCM -> Whisper STT -> opus-mt EN->target -> altyazı."""
        if len(pcm_bytes) < 3200:
            return None
        audio_np = np.frombuffer(pcm_bytes, dtype="<i2").astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(audio_np * audio_np)))
        active_samples = int(np.sum(np.abs(audio_np) > 0.015))
        if rms < 0.008 or active_samples < 1600:
            return None

        whisper = self._ensure_whisper()
        src = source_lang.split("-")[0].lower().strip()
        tgt = target_lang.split("-")[0].lower().strip() or "tr"
        lang_arg = None if src in ("", "auto") else src
        whisper_task = "transcribe" if lang_arg in ("en", tgt) else "translate"

        t0 = time.perf_counter()
        kept: list[str] = []
        with self._stt_lock:
            segments, info = whisper.transcribe(
                audio_np,
                language=lang_arg,
                task=whisper_task,
                vad_filter=True,
                vad_parameters={
                    "threshold": 0.5,
                    "min_speech_duration_ms": 200,
                    "min_silence_duration_ms": 350,
                    "speech_pad_ms": 300,
                },
                beam_size=2,
                best_of=2,
                temperature=(0.0, 0.2),
                condition_on_previous_text=False,
                compression_ratio_threshold=2.4,
                no_speech_threshold=0.5,
                log_prob_threshold=-0.85,
            )
            for seg in segments:
                t = (seg.text or "").strip()
                if not t:
                    continue
                if getattr(seg, "no_speech_prob", 0.0) > 0.5 or getattr(seg, "avg_logprob", 0.0) < -0.85:
                    continue
                kept.append(t)

        stt_ms = max(1, int((time.perf_counter() - t0) * 1000))
        orig_text = self._clean_text(" ".join(kept))
        if not orig_text:
            return None

        detected_lang = getattr(info, "language", lang_arg or "en")
        return self.translate_text(orig_text, detected_lang, target_lang, stt_ms, whisper_task)

    def translate_text(
        self,
        orig_text: str,
        detected_lang: str,
        target_lang: str = "tr",
        stt_ms: int = 0,
        whisper_task: str = "transcribe",
    ) -> dict[str, Any]:
        """İngilizce (veya hedef dildeki) metni hedef dile çevirir."""
        tgt = target_lang.split("-")[0].lower().strip() or "tr"
        if (
            (detected_lang == tgt and whisper_task == "transcribe")
            or (tgt == "en" and whisper_task == "translate")
            or (detected_lang == "en" and tgt == "en")
        ):
            return {
                "orig": orig_text,
                "trans": orig_text,
                "lang": detected_lang,
                "targetLang": tgt,
                "sttMs": stt_ms,
                "trMs": 0,
                "totalMs": stt_ms,
            }

        bundle = self._ensure_translator(tgt)
        if bundle is None:
            return {
                "orig": orig_text,
                "trans": orig_text,
                "lang": detected_lang,
                "targetLang": tgt,
                "sttMs": stt_ms,
                "trMs": 0,
                "totalMs": stt_ms,
            }
        tok, mdl = bundle
        t1 = time.perf_counter()
        with self._trans_lock, torch.inference_mode():
            inp = tok([orig_text[:450]], return_tensors="pt", padding=True, truncation=True, max_length=256).to(
                self.device
            )
            out = mdl.generate(
                **inp,
                max_new_tokens=96,
                num_beams=2,
                do_sample=False,
                repetition_penalty=1.25,
                no_repeat_ngram_size=3,
            )
            tr_text = tok.decode(out[0], skip_special_tokens=True).strip()
        tr_ms = max(1, int((time.perf_counter() - t1) * 1000))

        return {
            "orig": orig_text,
            "trans": tr_text or orig_text,
            "lang": detected_lang,
            "targetLang": tgt,
            "sttMs": stt_ms,
            "trMs": tr_ms,
            "totalMs": stt_ms + tr_ms,
        }


class StreamingSession:
    """LocalAgreement-2 + kayan pencere + Silero VAD tabanlı düşük gecikmeli canlı akış oturumu."""

    SAMPLE_RATE = 16000
    STEP_SAMPLES = 8000        # ~0.50 sn yeni ses geldikçe analiz et
    MIN_AUDIO_SAMPLES = 9600   # İlk analiz için min 0.60 sn
    MAX_BUFFER_SAMPLES = 112000  # Maks 7.0 sn kayan pencere
    OVERLAP_TAIL_SAMPLES = 6400  # Cümle kesiminde 0.40 sn örtüşme koru
    SILENCE_FLUSH_SAMPLES = 7200 # 0.45 sn sessizlikte kalan metni kesinleştir

    def __init__(self, eng: LiveTranslatorEngine) -> None:
        self.engine = eng
        self.audio = np.zeros(0, dtype=np.float32)
        self.samples_since_infer = 0
        self.silent_samples = 0
        self.noise_floor = 0.008
        self.prev_words: list[str] = []
        self.committed_count = 0
        self.last_emitted_norm = ""
        self.has_active_subtitle = False

    def should_clear_subtitle(self) -> bool:
        if self.has_active_subtitle and self.audio.size == 0 and self.silent_samples >= self.SILENCE_FLUSH_SAMPLES:
            self.has_active_subtitle = False
            return True
        return False

    @staticmethod
    def _norm(w: str) -> str:
        return re.sub(r"[^\w']", "", w.lower())

    def push_pcm16(self, pcm_bytes: bytes) -> bool:
        """PCM16 ses verisini tampona ekler; çıkarım zamanı geldiyse True döner."""
        even = len(pcm_bytes) - (len(pcm_bytes) % 2)
        if even <= 0:
            return False
        arr = np.frombuffer(pcm_bytes[:even], dtype="<i2").astype(np.float32) / 32768.0
        rms = float(np.sqrt(np.mean(arr * arr)))
        thr = max(0.012, self.noise_floor * 2.4)

        if rms > thr:
            self.silent_samples = 0
        else:
            self.noise_floor = self.noise_floor * 0.96 + rms * 0.04
            self.silent_samples += int(arr.size)

        # Tampon boşsa ve sadece sessizlik geliyorsa biriktirme
        if self.audio.size == 0 and rms <= thr:
            return False

        self.audio = np.concatenate([self.audio, arr])
        if self.audio.size > self.MAX_BUFFER_SAMPLES:
            drop = self.audio.size - self.MAX_BUFFER_SAMPLES
            self.audio = self.audio[drop:]
            self.prev_words = []
            self.committed_count = 0

        self.samples_since_infer += int(arr.size)

        if self.silent_samples >= self.SILENCE_FLUSH_SAMPLES and self.audio.size >= 6400:
            return True
        if self.audio.size >= self.MIN_AUDIO_SAMPLES and self.samples_since_infer >= self.STEP_SAMPLES:
            return True
        return False

    def step(self, source_lang: str = "auto", target_lang: str = "tr") -> dict[str, Any] | None:
        """Mevcut kayan pencere üzerinde LocalAgreement-2 çalıştırıp kesinleşen metni çevirir."""
        self.samples_since_infer = 0
        if self.audio.size < 6400:
            return None

        is_silence_flush = self.silent_samples >= self.SILENCE_FLUSH_SAMPLES
        whisper = self.engine._ensure_whisper()
        src = source_lang.split("-")[0].lower().strip()
        tgt = target_lang.split("-")[0].lower().strip() or "tr"
        lang_arg = None if src in ("", "auto") else src
        whisper_task = "transcribe" if lang_arg in ("en", tgt) else "translate"

        t0 = time.perf_counter()
        kept: list[str] = []
        last_end_sec = 0.0
        with self.engine._stt_lock:
            segments, info = whisper.transcribe(
                self.audio,
                language=lang_arg,
                task=whisper_task,
                vad_filter=True,
                vad_parameters={
                    "threshold": 0.5,
                    "min_speech_duration_ms": 200,
                    "min_silence_duration_ms": 350,
                    "speech_pad_ms": 300,
                },
                beam_size=2,
                best_of=2,
                temperature=(0.0, 0.2),
                condition_on_previous_text=False,
                compression_ratio_threshold=2.4,
                no_speech_threshold=0.5,
                log_prob_threshold=-0.85,
            )
            for seg in segments:
                t = (seg.text or "").strip()
                if not t:
                    continue
                if getattr(seg, "no_speech_prob", 0.0) > 0.5 or getattr(seg, "avg_logprob", 0.0) < -0.85:
                    continue
                kept.append(t)
                last_end_sec = max(last_end_sec, float(getattr(seg, "end", 0.0)))

        stt_ms = max(1, int((time.perf_counter() - t0) * 1000))
        cleaned = self.engine._clean_text(" ".join(kept))
        curr_words = cleaned.split() if cleaned else []

        if is_silence_flush:
            # Sessizlikte kalan tüm yeni kelimeleri kesinleştir ve tamponu sıfırla
            tail = curr_words[max(0, self.committed_count - 2) :] if curr_words else []
            phrase_str = " ".join(tail).strip()
            self.audio = np.zeros(0, dtype=np.float32)
            self.prev_words = []
            self.committed_count = 0
            self.silent_samples = 0
            norm_out = self._norm(phrase_str)
            if not phrase_str or norm_out == self.last_emitted_norm:
                self.last_emitted_norm = ""
                return None
            self.last_emitted_norm = ""
        else:
            # LocalAgreement-2 + Anlık (Interim) Önizleme Hibriti:
            # Kararlı öneki ilerletirken henüz kesinleşmemiş son kelimeleri de gecikmesiz göster
            lcp = 0
            limit = min(len(self.prev_words), len(curr_words))
            while lcp < limit and self._norm(self.prev_words[lcp]) == self._norm(curr_words[lcp]):
                lcp += 1

            self.prev_words = curr_words
            if lcp > self.committed_count:
                self.committed_count = lcp

            # Tampon uzadıysa ve cümle sonu varsa güvenli noktadan kırp
            if self.audio.size >= int(4.5 * self.SAMPLE_RATE) and lcp > 0 and re.search(r"[.!?]$", curr_words[lcp - 1]):
                keep_samples = min(self.OVERLAP_TAIL_SAMPLES, self.audio.size)
                self.audio = self.audio[-keep_samples:] if keep_samples > 0 else np.zeros(0, dtype=np.float32)
                self.prev_words = []
                self.committed_count = 0
                self.last_emitted_norm = ""

            if len(curr_words) < 2:
                return None

            # Aktif penceredeki son cümleyi/öbeği (en fazla son 12 kelime) anında çevir
            display_slice = curr_words[-12:]
            phrase_str = " ".join(display_slice).strip()
            norm_out = self._norm(phrase_str)
            if not phrase_str or norm_out == self.last_emitted_norm:
                return None
            self.last_emitted_norm = norm_out

        phrase_clean = self.engine._clean_text(phrase_str)
        if not phrase_clean:
            return None

        detected_lang = getattr(info, "language", lang_arg or "en")
        self.has_active_subtitle = True
        return self.engine.translate_text(phrase_clean, detected_lang, target_lang, stt_ms, whisper_task)


engine = LiveTranslatorEngine()

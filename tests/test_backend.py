"""Backend unit and WebSocket protocol tests for YouTube Live Translator."""
from __future__ import annotations

import json
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
BACKEND_DIR = ROOT / "backend"
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

import gpu_translator  # noqa: E402
import server  # noqa: E402


class _FakeWhisper:
    """Deterministic stub for faster-whisper WhisperModel."""

    def __init__(self, script: list[str], detected_lang: str = "en") -> None:
        self._script = list(script)
        self._idx = 0
        self._lang = detected_lang

    def transcribe(self, audio, **kwargs):
        text = self._script[min(self._idx, len(self._script) - 1)]
        self._idx += 1
        seg = SimpleNamespace(text=text, no_speech_prob=0.05, avg_logprob=-0.2, end=1.0)
        info = SimpleNamespace(language=self._lang)
        return [seg], info


class _StubEngine(gpu_translator.LiveTranslatorEngine):
    def __init__(self, script: list[str], detected_lang: str = "en") -> None:
        super().__init__()
        self._whisper = _FakeWhisper(script, detected_lang=detected_lang)

    def translate_text(
        self,
        orig_text: str,
        detected_lang: str,
        target_lang: str = "tr",
        stt_ms: int = 0,
        whisper_task: str = "transcribe",
    ):
        return {
            "orig": orig_text,
            "trans": f"[{target_lang}] {orig_text}",
            "lang": detected_lang,
            "targetLang": target_lang,
            "sttMs": stt_ms,
            "trMs": 5,
            "totalMs": stt_ms + 5,
        }


def _pcm16_tone(samples: int, amplitude: float = 0.2) -> bytes:
    t = np.arange(samples, dtype=np.float32)
    wave = (amplitude * np.sin(2.0 * np.pi * 440.0 * t / 16000.0) * 32767.0).astype("<i2")
    return wave.tobytes()


def _pcm16_silence(samples: int) -> bytes:
    return np.zeros(samples, dtype="<i2").tobytes()


class TestTextCleaning(unittest.TestCase):
    def test_strips_reaction_tags_and_music(self):
        clean = gpu_translator.LiveTranslatorEngine._clean_text
        self.assertEqual(clean("[Music] Hello everyone [Applause]"), "Hello everyone")
        self.assertEqual(clean("(laughter) That was funny *sighs*"), "That was funny")
        self.assertEqual(clean("♪ la la la ♪ Let's start now"), "Let's start now")
        self.assertEqual(clean("(alkışlar)"), "")

    def test_filters_whisper_hallucinations(self):
        clean = gpu_translator.LiveTranslatorEngine._clean_text
        self.assertEqual(clean("Thank you for watching!"), "")
        self.assertEqual(clean("Please subscribe to my channel"), "")
        self.assertEqual(clean("you"), "")
        self.assertEqual(clean("..."), "")
        self.assertEqual(clean("Welcome back to the stream"), "Welcome back to the stream")


class TestStreamingSession(unittest.TestCase):
    def test_ignores_leading_silence(self):
        eng = _StubEngine(["Hello world"])
        session = gpu_translator.StreamingSession(eng)
        self.assertFalse(session.push_pcm16(_pcm16_silence(16000)))
        self.assertEqual(session.audio.size, 0)
        self.assertFalse(session.should_clear_subtitle())

    def test_emits_interim_then_flushes_and_clears_on_silence(self):
        eng = _StubEngine(
            [
                "Hello everyone welcome",
                "Hello everyone welcome back",
                "Hello everyone welcome back",
            ]
        )
        session = gpu_translator.StreamingSession(eng)

        # Push enough active audio to trigger inference (>= 9600 samples)
        ready = session.push_pcm16(_pcm16_tone(10000))
        self.assertTrue(ready)

        first = session.step("en", "tr")
        self.assertIsNotNone(first)
        self.assertEqual(first["orig"], "Hello everyone welcome")
        self.assertEqual(first["trans"], "[tr] Hello everyone welcome")

        # Push additional speech step (>= 8000 samples)
        self.assertTrue(session.push_pcm16(_pcm16_tone(8000)))
        second = session.step("en", "tr")
        self.assertIsNotNone(second)
        self.assertEqual(second["orig"], "Hello everyone welcome back")

        # Silence flush (>= 7200 samples of silence)
        self.assertTrue(session.push_pcm16(_pcm16_silence(8000)))
        flushed = session.step("en", "tr")
        # Audio buffer must be reset after silence flush
        self.assertEqual(session.audio.size, 0)
        self.assertTrue(flushed is None or isinstance(flushed, dict))

        # Continued silence should trigger subtitle clear once
        self.assertFalse(session.push_pcm16(_pcm16_silence(8000)))
        self.assertTrue(session.should_clear_subtitle())
        self.assertFalse(session.should_clear_subtitle())


class TestFastApiEndpoints(unittest.TestCase):
    def test_health_and_websocket_flow(self):
        from fastapi.testclient import TestClient

        stub = _StubEngine(["Good morning chat", "Good morning chat"])
        with patch.object(server, "engine", stub), patch.object(stub, "warmup_async"):
            with TestClient(server.app) as client:
                resp = client.get("/api/health")
                self.assertEqual(resp.status_code, 200)
                body = resp.json()
                self.assertTrue(body["ok"])
                self.assertTrue(body["sttReady"])

                with client.websocket_connect("/ws/translate?lang=en&target=tr") as ws:
                    ready_msg = json.loads(ws.receive_text())
                    self.assertEqual(ready_msg["type"], "ready")

                    ws.send_text(json.dumps({"type": "config", "lang": "en", "target": "de"}))
                    ws.send_bytes(_pcm16_tone(10000))
                    sub_msg = json.loads(ws.receive_text())
                    self.assertEqual(sub_msg["type"], "subtitle")
                    self.assertEqual(sub_msg["trans"], "[de] Good morning chat")

                    # Flush and then trigger silence clear
                    ws.send_bytes(_pcm16_silence(8000))
                    ws.send_bytes(_pcm16_silence(8000))
                    clear_msg = json.loads(ws.receive_text())
                    self.assertEqual(clear_msg["type"], "clear")


if __name__ == "__main__":
    unittest.main()

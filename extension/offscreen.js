let tfModule = null;
async function loadTransformers() {
  if (tfModule) return tfModule;
  tfModule = await import('./lib/transformers.min.js');
  const { env } = tfModule;
  env.allowLocalModels = false;
  env.useBrowserCache = true;
  env.backends.onnx.wasm.wasmPaths = chrome.runtime.getURL('lib/');
  if (typeof SharedArrayBuffer === 'undefined') {
    env.backends.onnx.wasm.numThreads = 1;
  }
  return tfModule;
}

let mediaStream = null;
let audioCtx = null;
let sourceNode = null;
let procNode = null;
let ws = null;
let currentMode = 'browser-ai';
let currentLang = 'auto';
let targetLang = 'tr';
let videoTitle = '';
const recentOrig = [];

let whisperPipe = null;
let whisperLoading = null;
let lmSession = null;
const chromeTranslators = new Map();
const translateCache = new Map();

// Ses VAD tamponu (16 kHz Float32)
const PRE_ROLL_MAX = 4000; // 250 ms
const MIN_SPEECH = 6400;   // 400 ms
const MAX_SPEECH = 38400;  // 2.4 sn (düşük gecikme için)
const OVERLAP_SAMPLES = 12800; // 0.8 sn örtüşme (kelime kesilmesini önler)
const SILENCE_MS = 260;
let preRoll = new Float32Array(0);
let speechChunks = [];
let speechLen = 0;
let voicedFrames = 0;
let speaking = false;
let lastVoiceTs = 0;
let noiseFloor = 0.008;
let audioBusy = false;
const audioQueue = [];
let prevTailWords = [];
let chunkStartsWithOverlap = false;
let captureGen = 0;
let silenceClearTimer = null;

function scheduleSilenceClear() {
  clearTimeout(silenceClearTimer);
  silenceClearTimer = setTimeout(() => {
    if (!speaking && !audioBusy && audioQueue.length === 0) {
      chrome.runtime.sendMessage({ type: 'offscreen-clear' }).catch(() => {});
    }
  }, 800);
}

function sendStatus(text) {
  chrome.runtime.sendMessage({ type: 'offscreen-status', text }).catch(() => {});
}

async function getLanguageModelSession() {
  if (lmSession) return lmSession;
  if (!('LanguageModel' in self)) return null;
  try {
    const avail = await self.LanguageModel.availability();
    if (avail !== 'available' && avail !== 'readily') return null;
    lmSession = await self.LanguageModel.create({
      systemPrompt:
        'You are a precise real-time subtitle translator. ' +
        'Use the provided video title and previous context to disambiguate homonyms accurately and translate naturally into the requested target language code. ' +
        'Output ONLY the translation, nothing else.',
    });
    return lmSession;
  } catch {
    return null;
  }
}

async function translateViaGtx(text, src, tgt) {
  const sl = !src || src === 'auto' ? 'auto' : src;
  const url =
    `https://translate.googleapis.com/translate_a/single?client=gtx` +
    `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tgt)}&dt=t&q=${encodeURIComponent(text)}`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const data = await r.json();
  const translated = Array.isArray(data && data[0])
    ? data[0].map((part) => (part && part[0]) || '').join('').trim()
    : '';
  const detected = typeof data[2] === 'string' ? data[2] : '';
  return { trans: translated || text, detected };
}

async function translateText(text, srcLang = 'auto', tgtLang = 'tr', title = '', context = '') {
  const clean = (text || '').trim();
  if (!clean) return { trans: '', trMs: 0, detected: '' };
  const src = (srcLang || 'auto').split('-')[0].toLowerCase();
  const tgt = (tgtLang || 'tr').split('-')[0].toLowerCase();
  if (src !== 'auto' && src === tgt) return { trans: clean, trMs: 1, detected: src };

  const key = `${src}->${tgt}:${clean.toLowerCase()}`;
  if (translateCache.has(key)) return { trans: translateCache.get(key), trMs: 1, detected: '' };

  const t0 = performance.now();
  let out = '';
  let detected = '';

  const lm = await getLanguageModelSession();
  if (lm && (title || context)) {
    try {
      const prompt = `Title: ${title || '-'}\nContext: ${context || '-'}\nTranslate to language code "${tgt}": ${clean}`;
      const ans = await lm.prompt(prompt);
      if (ans && ans.trim()) out = ans.trim();
    } catch {
      out = '';
    }
  }

  if (!out && src !== 'auto' && 'Translator' in self && typeof self.Translator.create === 'function') {
    try {
      const tKey = `${src}->${tgt}`;
      let inst = chromeTranslators.get(tKey);
      if (!inst) {
        const avail = await self.Translator.availability({ sourceLanguage: src, targetLanguage: tgt });
        if (avail !== 'unavailable') {
          inst = await self.Translator.create({ sourceLanguage: src, targetLanguage: tgt });
          chromeTranslators.set(tKey, inst);
        }
      }
      if (inst) out = (await inst.translate(clean)).trim();
    } catch {
      out = '';
    }
  }

  if (!out) {
    try {
      const gtx = await translateViaGtx(clean, src, tgt);
      out = gtx.trans;
      detected = gtx.detected;
    } catch {
      out = clean;
    }
  }

  if (translateCache.size > 600) translateCache.clear();
  translateCache.set(key, out);
  return { trans: out, trMs: Math.max(1, Math.round(performance.now() - t0)), detected };
}

async function getWhisper() {
  if (whisperPipe) return whisperPipe;
  if (!whisperLoading) {
    const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator;
    sendStatus('Ses modeli hazırlanıyor...');
    whisperLoading = loadTransformers()
      .then(async ({ pipeline }) => {
        const onProg = (p) => {
          if (p && p.status === 'progress' && typeof p.progress === 'number') {
            sendStatus(`Ses modeli yükleniyor: %${Math.round(p.progress)}`);
          }
        };
        if (hasGpu) {
          try {
            return await pipeline('automatic-speech-recognition', 'onnx-community/whisper-base', {
              device: 'webgpu',
              dtype: 'fp32',
              progress_callback: onProg,
            });
          } catch {}
          try {
            return await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
              device: 'webgpu',
              dtype: 'fp32',
              progress_callback: onProg,
            });
          } catch {}
        }
        return await pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny', {
          device: 'wasm',
          dtype: 'q8',
          progress_callback: onProg,
        });
      })
      .then((p) => {
        whisperPipe = p;
        sendStatus('Dinleniyor...');
        return p;
      })
      .finally(() => { whisperLoading = null; });
  }
  return whisperLoading;
}

function downsampleTo16kFloat32(float32, inputRate) {
  if (inputRate === 16000) return new Float32Array(float32);
  const ratio = inputRate / 16000;
  const newLen = Math.floor(float32.length / ratio);
  const out = new Float32Array(newLen);
  for (let i = 0; i < newLen; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let cnt = 0;
    for (let j = start; j < end; j++) { sum += float32[j]; cnt++; }
    out[i] = cnt > 0 ? sum / cnt : 0;
  }
  return out;
}

function float32ToInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return out;
}

function concatFloat32(chunks, total) {
  const out = new Float32Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}

function dedupeOverlapWords(prevWords, nextText) {
  const words = nextText.split(/\s+/).filter(Boolean);
  if (!prevWords.length || !words.length) return words;
  const norm = (w) => w.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
  const maxCheck = Math.min(prevWords.length, words.length, 8);
  let bestOverlap = 0;
  for (let k = maxCheck; k >= 1; k--) {
    let match = true;
    for (let i = 0; i < k; i++) {
      if (norm(prevWords[prevWords.length - k + i]) !== norm(words[i])) {
        match = false;
        break;
      }
    }
    if (match) {
      bestOverlap = k;
      break;
    }
  }
  return words.slice(bestOverlap);
}

async function drainAudioQueue() {
  if (audioBusy) return;
  audioBusy = true;
  const myGen = captureGen;
  try {
    while (audioQueue.length > 0) {
      if (myGen !== captureGen) return;
      const item = audioQueue.shift();
      const audio = item && item.audio;
      const hadOverlap = Boolean(item && item.hasOverlap);
      if (!audio) continue;
      const t0 = performance.now();
      const asr = await getWhisper();
      if (myGen !== captureGen) return;
      const langOpt = currentLang === 'auto' ? undefined : currentLang;
      const taskMode = !langOpt || langOpt === 'en' ? 'transcribe' : 'translate';
      const res = await asr(audio, {
        language: langOpt,
        task: taskMode,
      });
      if (myGen !== captureGen) return;
      const sttMs = Math.max(1, Math.round(performance.now() - t0));
      let orig = (res && res.text ? res.text : '').trim();
      orig = orig
        .replace(/\[[^\]]*\]/g, ' ')
        .replace(/\*[^*]+\*/g, ' ')
        .replace(/♪[^♪]*♪/g, ' ')
        .replace(/[♪♫🎵🎶]+/g, ' ')
        .replace(/\([^)]*(?:music|applause|laughter|laugh|cheering|cheer|sigh|gasp|scream|groan|cry|snicker|chuckle|pant|cough|clap|blank_audio|müzik|alkış|kahkaha|gülüş|nefes)[^)]*\)/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (!orig || orig.length < 2 || /^(you|thank you|thanks|bye|\.\.\.|\([^)]+\))$/i.test(orig)) continue;

      if (hadOverlap && prevTailWords.length > 0) {
        const deduped = dedupeOverlapWords(prevTailWords, orig);
        orig = deduped.join(' ').trim();
      }
      if (!orig || orig.length < 2) continue;

      prevTailWords = orig.split(/\s+/).slice(-10);
      const ctxStr = recentOrig.slice(-2).join(' ');
      recentOrig.push(orig);
      if (recentOrig.length > 5) recentOrig.shift();

      const srcForTranslate = taskMode === 'translate' ? 'en' : (langOpt || 'auto');
      const { trans, trMs, detected } = await translateText(orig, srcForTranslate, targetLang, videoTitle, ctxStr);
      if (myGen !== captureGen) return;
      chrome.runtime.sendMessage({
        type: 'offscreen-subtitle',
        payload: {
          orig,
          trans,
          lang: detected || (currentLang === 'auto' ? 'en' : currentLang),
          sttMs,
          trMs,
          totalMs: sttMs + trMs,
        },
      }).catch(() => {});
      scheduleSilenceClear();
    }
  } catch (err) {
    chrome.runtime.sendMessage({
      type: 'offscreen-error',
      error: err.message || String(err),
    }).catch(() => {});
  } finally {
    audioBusy = false;
  }
}

function pushVadFloat32(f32) {
  let sum = 0;
  for (let i = 0; i < f32.length; i++) sum += f32[i] * f32[i];
  const rms = Math.sqrt(sum / f32.length);
  const thr = Math.max(0.014, noiseFloor * 2.6);
  const now = performance.now();

  const flush = (keepOverlap = false) => {
    const chunks = speechChunks;
    const len = speechLen;
    const vf = voicedFrames;
    const hadOverlap = chunkStartsWithOverlap;
    if (len < MIN_SPEECH || vf < 3) {
      speechChunks = [];
      speechLen = 0;
      voicedFrames = 0;
      speaking = false;
      chunkStartsWithOverlap = false;
      return;
    }
    const merged = concatFloat32(chunks, len);
    if (keepOverlap && merged.length > OVERLAP_SAMPLES) {
      const tail = merged.slice(merged.length - OVERLAP_SAMPLES);
      speechChunks = [tail];
      speechLen = tail.length;
      voicedFrames = 3;
      speaking = true;
      chunkStartsWithOverlap = true;
    } else {
      speechChunks = [];
      speechLen = 0;
      voicedFrames = 0;
      speaking = false;
      chunkStartsWithOverlap = false;
    }
    while (audioQueue.length >= 2) audioQueue.shift();
    audioQueue.push({ audio: merged, hasOverlap: hadOverlap });
    void drainAudioQueue();
  };

  if (rms > thr) {
    clearTimeout(silenceClearTimer);
    if (!speaking) {
      speaking = true;
      voicedFrames = 0;
      speechChunks = preRoll.length > 0 ? [preRoll] : [];
      speechLen = preRoll.length;
    }
    voicedFrames++;
    lastVoiceTs = now;
    speechChunks.push(f32);
    speechLen += f32.length;
    if (speechLen >= MAX_SPEECH) flush(true);
    return;
  }

  noiseFloor = noiseFloor * 0.96 + rms * 0.04;
  if (speaking) {
    speechChunks.push(f32);
    speechLen += f32.length;
    if (now - lastVoiceTs >= SILENCE_MS) flush();
    return;
  }

  const nextPre = new Float32Array(Math.min(PRE_ROLL_MAX, preRoll.length + f32.length));
  const keep = Math.max(0, nextPre.length - f32.length);
  if (keep > 0) nextPre.set(preRoll.subarray(preRoll.length - keep), 0);
  nextPre.set(f32.subarray(Math.max(0, f32.length - nextPre.length)), keep);
  preRoll = nextPre;
}

function stopCapture() {
  captureGen++;
  clearTimeout(silenceClearTimer);
  if (procNode) { try { procNode.disconnect(); } catch {} procNode = null; }
  if (sourceNode) { try { sourceNode.disconnect(); } catch {} sourceNode = null; }
  if (audioCtx) { try { audioCtx.close(); } catch {} audioCtx = null; }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
  if (ws) { try { ws.close(); } catch {} ws = null; }
  speechChunks = [];
  speechLen = 0;
  voicedFrames = 0;
  speaking = false;
  audioQueue.length = 0;
  recentOrig.length = 0;
  prevTailWords = [];
  chunkStartsWithOverlap = false;
}

async function startCapture(streamId, lang, target, mode, title) {
  stopCapture();
  currentLang = lang || 'auto';
  targetLang = target || 'tr';
  currentMode = mode || 'browser-ai';
  videoTitle = title || '';
  if (!streamId) return;

  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  audioCtx = new AudioContext();
  if (audioCtx.state === 'suspended') {
    await audioCtx.resume();
  }
  sourceNode = audioCtx.createMediaStreamSource(mediaStream);
  sourceNode.connect(audioCtx.destination);

  procNode = audioCtx.createScriptProcessor(2048, 1, 1);
  sourceNode.connect(procNode);
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;
  procNode.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  if (currentMode === 'local-gpu') {
    ws = new WebSocket(
      `ws://127.0.0.1:8095/ws/translate?lang=${encodeURIComponent(currentLang)}&target=${encodeURIComponent(targetLang)}`
    );
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      sendStatus('Ses dinleniyor (Yerel GPU)...');
    };
    ws.onmessage = (ev) => {
      try {
        const data = JSON.parse(ev.data);
        if (data.type === 'subtitle') {
          chrome.runtime.sendMessage({ type: 'offscreen-subtitle', payload: data }).catch(() => {});
        } else if (data.type === 'clear') {
          chrome.runtime.sendMessage({ type: 'offscreen-clear' }).catch(() => {});
        }
      } catch {}
    };
    ws.onerror = () => {
      chrome.runtime.sendMessage({
        type: 'offscreen-error',
        error: 'Yerel GPU (127.0.0.1:8095) kapalı.',
      }).catch(() => {});
    };
    procNode.onaudioprocess = (ev) => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const f16 = downsampleTo16kFloat32(ev.inputBuffer.getChannelData(0), audioCtx.sampleRate);
      ws.send(float32ToInt16(f16).buffer);
    };
  } else {
    sendStatus('Ses dinleniyor (Tarayıcı AI)...');
    void getWhisper();
    procNode.onaudioprocess = (ev) => {
      const f16 = downsampleTo16kFloat32(ev.inputBuffer.getChannelData(0), audioCtx.sampleRate);
      pushVadFloat32(f16);
    };
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== 'offscreen') return;

  if (msg.type === 'ping') {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'start-capture') {
    startCapture(msg.streamId, msg.lang, msg.target, msg.mode, msg.title)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'stop-capture') {
    stopCapture();
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'translate-with-context') {
    translateText(msg.text, msg.lang || currentLang, msg.target || targetLang, msg.title || videoTitle, msg.context || '')
      .then(({ trans, trMs, detected }) => sendResponse({ ok: true, trans, trMs, detected }))
      .catch((err) => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  if (msg.type === 'update-config') {
    if (msg.lang) currentLang = msg.lang;
    if (msg.target) targetLang = msg.target;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'config', lang: currentLang, target: targetLang }));
    }
    sendResponse({ ok: true });
    return false;
  }
});

let activeTabId = null;
let isRunning = false;
let currentMode = 'smart-auto';
let detectedLang = '';

async function ensureOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen.html')],
  });
  if (contexts.length === 0) {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['USER_MEDIA'],
      justification: 'YouTube video ve ses çevirisini tarayıcı içinde çalıştırmak için.',
    });
  }
  for (let i = 0; i < 20; i++) {
    try {
      const pong = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'ping' });
      if (pong && pong.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function stopTranslation() {
  isRunning = false;
  try {
    await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop-capture' });
  } catch {}
  if (activeTabId !== null) {
    chrome.tabs.sendMessage(activeTabId, { type: 'yt-tr-status', active: false }).catch(() => {});
  }
  activeTabId = null;
}

const bgTranslateCache = new Map();
const bgInFlight = new Map();

async function translateTextFast(text, srcLang = 'auto', tgtLang = 'tr') {
  const clean = String(text || '').trim();
  if (!clean) return { trans: '', detected: '' };
  const src = String(srcLang || 'auto').split('-')[0].toLowerCase();
  const tgt = String(tgtLang || 'tr').split('-')[0].toLowerCase();
  if (src !== 'auto' && src === tgt) return { trans: clean, detected: src };

  const key = `${src}->${tgt}:${clean}`;
  if (bgTranslateCache.has(key)) return { trans: bgTranslateCache.get(key), detected: src };
  if (bgInFlight.has(key)) return bgInFlight.get(key);

  const task = (async () => {
    const sl = !src || src === 'auto' ? 'auto' : src;
    const url =
      `https://translate.googleapis.com/translate_a/single?client=gtx` +
      `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tgt)}&dt=t&q=${encodeURIComponent(clean)}`;
    const r = await fetch(url);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const translated = Array.isArray(data && data[0])
      ? data[0].map((part) => (part && part[0]) || '').join('').trim()
      : '';
    const detected = typeof data[2] === 'string' ? data[2] : '';
    const out = translated || clean;
    if (bgTranslateCache.size > 1500) bgTranslateCache.clear();
    bgTranslateCache.set(key, out);
    return { trans: out, detected };
  })();

  bgInFlight.set(key, task);
  try {
    return await task;
  } finally {
    bgInFlight.delete(key);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'popup-start' || msg.type === 'player-start') {
    (async () => {
      try {
        let tab = sender.tab;
        if (!tab) {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          tab = activeTab;
        }
        if (!tab || !tab.id) throw new Error('Aktif YouTube sekmesi bulunamadı.');
        if (isRunning && activeTabId !== tab.id) {
          await stopTranslation();
        } else if (isRunning) {
          // Aynı sekmede yeni videoya geçildiyse önceki ses yakalamayı mutlaka durdur
          await chrome.runtime.sendMessage({ target: 'offscreen', type: 'stop-capture' }).catch(() => {});
        }

        currentMode = msg.mode || 'smart-auto';
        activeTabId = tab.id;
        isRunning = true;

        // İçerik betiği açık sekmede henüz yüklü değilse (F5 atılmadıysa) otomatik enjekte et
        let contentReady = false;
        try {
          const pingRes = await chrome.tabs.sendMessage(tab.id, { type: 'content-ping' });
          if (pingRes && pingRes.ok) contentReady = true;
        } catch {}
        if (!contentReady) {
          await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ['overlay.css'] }).catch(() => {});
          await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }).catch(() => {});
        }

        const prep = await chrome.tabs.sendMessage(tab.id, {
          type: 'yt-tr-prepare',
          mode: currentMode,
          lang: msg.lang || 'auto',
          target: msg.target || 'tr',
          style: msg.style || null,
          dubbing: msg.dubbing,
        }).catch(() => ({ ok: false, usedTranscript: false, title: '' }));

        if (prep && prep.detectedLang) {
          detectedLang = prep.detectedLang;
          chrome.storage.local.set({ detectedLang });
          chrome.runtime.sendMessage({ type: 'detected-lang', lang: detectedLang }).catch(() => {});
        }

        // 2) Transkript yoksa (veya Ses modu seçildiyse) tabCapture ile sesi başlat
        if (!prep || !prep.usedTranscript) {
          await ensureOffscreen();
          const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
          let audioMode = currentMode === 'local-gpu' ? 'local-gpu' : 'browser-ai';
          if (currentMode === 'smart-auto') {
            try {
              const ctrl = new AbortController();
              setTimeout(() => ctrl.abort(), 350);
              const h = await fetch('http://127.0.0.1:8095/api/health', { signal: ctrl.signal }).then((r) => r.json());
              if (h && h.sttReady && h.translateReady) audioMode = 'local-gpu';
            } catch {}
          }
          const offRes = await chrome.runtime.sendMessage({
            target: 'offscreen',
            type: 'start-capture',
            streamId,
            lang: msg.lang || 'auto',
            target: msg.target || 'tr',
            mode: audioMode,
            title: (prep && prep.title) || '',
          });
          if (offRes && !offRes.ok) throw new Error(offRes.error || 'Ses yakalama başlatılamadı.');
        }

        sendResponse({ ok: true, usedTranscript: Boolean(prep && prep.usedTranscript) });
      } catch (err) {
        await stopTranslation();
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'popup-stop' || msg.type === 'player-stop') {
    stopTranslation().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg.type === 'popup-state') {
    sendResponse({ isRunning, activeTabId, mode: currentMode, detectedLang });
    return false;
  }

  if (msg.type === 'popup-config') {
    if (msg.mode) currentMode = msg.mode;
    if (isRunning) {
      chrome.runtime.sendMessage({
        target: 'offscreen',
        type: 'update-config',
        lang: msg.lang,
        target: msg.target,
      }).catch(() => {});
    }
    if (activeTabId !== null && (!sender.tab || sender.tab.id !== activeTabId)) {
      chrome.tabs.sendMessage(activeTabId, {
        type: 'yt-tr-config',
        mode: msg.mode,
        lang: msg.lang,
        target: msg.target,
        style: msg.style || null,
        dubbing: msg.dubbing,
      }).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === 'translate-with-context') {
    (async () => {
      try {
        const res = await translateTextFast(msg.text, msg.lang || 'auto', msg.target || 'tr');
        sendResponse({ ok: true, trans: res.trans, detected: res.detected });
      } catch (err) {
        sendResponse({ ok: false, error: err.message || String(err) });
      }
    })();
    return true;
  }

  if (msg.type === 'offscreen-subtitle' && activeTabId !== null) {
    if (msg.payload && msg.payload.lang) {
      detectedLang = msg.payload.lang;
      chrome.storage.local.set({ detectedLang });
      chrome.runtime.sendMessage({ type: 'detected-lang', lang: detectedLang }).catch(() => {});
    }
    chrome.tabs.sendMessage(activeTabId, {
      type: 'yt-tr-subtitle',
      payload: msg.payload,
    }).catch(() => {});
    return false;
  }

  if (msg.type === 'offscreen-status' && activeTabId !== null) {
    chrome.tabs.sendMessage(activeTabId, {
      type: 'yt-tr-info',
      text: msg.text,
    }).catch(() => {});
    return false;
  }

  if (msg.type === 'offscreen-clear' && activeTabId !== null) {
    chrome.tabs.sendMessage(activeTabId, {
      type: 'yt-tr-clear',
    }).catch(() => {});
    return false;
  }

  if (msg.type === 'offscreen-error' && activeTabId !== null) {
    chrome.tabs.sendMessage(activeTabId, {
      type: 'yt-tr-error',
      error: msg.error,
    }).catch(() => {});
    return false;
  }

  if (sender.tab && msg.type === 'toggle-fullscreen') {
    chrome.windows.get(sender.tab.windowId, (win) => {
      const nextState = msg.enable ? 'fullscreen' : 'normal';
      if (win && win.state !== nextState) {
        chrome.windows.update(sender.tab.windowId, { state: nextState }).catch(() => {});
      }
    });
    sendResponse({ ok: true });
    return false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === activeTabId && isRunning) {
    void stopTranslation();
  }
});

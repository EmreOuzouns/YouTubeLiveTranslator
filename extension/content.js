(() => {
  if (window.__ytLiveTrLoaded) return;
  window.__ytLiveTrLoaded = true;

  const FONT_MAP = {
    modern: "'Segoe UI', system-ui, -apple-system, sans-serif",
    classic: "Arial, Helvetica, sans-serif",
    cinema: "Georgia, 'Times New Roman', serif",
    bold: "Impact, 'Arial Black', sans-serif",
  };

  const TARGET_LANGS = [
    { code: 'tr', name: 'Türkçe' },
    { code: 'en', name: 'İngilizce' },
    { code: 'de', name: 'Almanca' },
    { code: 'fr', name: 'Fransızca' },
    { code: 'es', name: 'İspanyolca' },
    { code: 'it', name: 'İtalyanca' },
    { code: 'pt', name: 'Portekizce' },
    { code: 'ru', name: 'Rusça' },
    { code: 'ar', name: 'Arapça' },
    { code: 'ja', name: 'Japonca' },
    { code: 'ko', name: 'Korece' },
  ];

  let overlayEl = null;
  let boxEl = null;
  let origEl = null;
  let transEl = null;
  let hideTimer = null;

  let playerBtn = null;
  let playerMenu = null;
  let sidePanel = null;
  let panelListEl = null;
  let panelCountEl = null;
  let panelSearchEl = null;

  let active = false;
  let mode = 'smart-auto';
  let currentLang = 'auto';
  let targetLang = 'tr';
  let pseudoFs = false;

  // Transkript zaman senkronu state
  let cues = []; // { startSec, endSec, orig, trans, translating }
  let trackLangCode = 'en';
  let syncRaf = null;
  let lastCueIdx = -1;
  let videoTitle = '';
  let lastVideoId = '';
  let navGen = 0;
  let clearTimer = null;

  // Yan panel state
  let panelOpen = false;
  let panelView = 'both'; // 'trans' | 'orig' | 'both'
  let panelSearch = '';
  let userScrollingUntil = 0;

  // Dublaj state
  let dubCfg = {
    enabled: false,
    rate: 1.08,
    origVolume: 0.2,
  };
  let lastSpokenIdx = -1;
  let pendingDubIdx = -1;
  let savedVideoVol = null;
  let duckRestoreTimer = null;
  let activeUtterance = null;

  let styleCfg = {
    fontFamily: 'modern',
    fontSize: 24,
    textColor: '#ffffff',
    position: 'bottom',
    bgOpacity: 0,
    showOrig: false,
  };

  function stripReactions(text) {
    let s = String(text || '');
    // [Music], [Applause], [Müzik], [Alkış], (music), (laughter), *sighs*, ♪ ... ♪ vb. tepkileri temizle
    s = s.replace(/\[[^\]]*\]/g, ' ');
    s = s.replace(/\*[^*]+\*/g, ' ');
    s = s.replace(/♪[^♪]*♪/g, ' ');
    s = s.replace(/[♪♫🎵🎶]+/g, ' ');
    s = s.replace(/\([^)]*(?:music|applause|laughter|laugh|cheering|cheer|sigh|gasp|scream|groan|cry|snicker|chuckle|pant|cough|clap|groan|müzik|alkış|kahkaha|gülüş|gülme|nefes|bağır|ağla|sessiz|tepki)[^)]*\)/gi, ' ');
    // Tamamı parantez içi bir ifade ise (ör. "(alkışlar)") onu da kaldır
    if (/^\s*\([^)]+\)\s*$/.test(s)) s = '';
    s = s.replace(/^>>+\s*/g, '').replace(/\s+/g, ' ').trim();
    if (!s || /^[\s.,!?;:\-–—…'"]+$/.test(s)) return '';
    return s;
  }

  function syncNativeCaptionsVisibility() {
    const player = document.querySelector('.html5-video-player');
    if (player) {
      player.classList.toggle('yt-tr-hide-native', Boolean(active));
    }
  }

  function getVideoId() {
    try {
      const u = new URL(location.href);
      const v = u.searchParams.get('v');
      if (v) return v;
      const m = u.pathname.match(/\/(?:shorts|live|embed)\/([a-zA-Z0-9_-]{11})/);
      if (m) return m[1];
    } catch {}
    return '';
  }

  function getVideoTitle() {
    const h1 = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.ytd-watch-metadata');
    const raw = (h1 && h1.textContent) || document.title || '';
    return raw.replace(/\s*-\s*YouTube\s*$/i, '').trim();
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const mm = String(m).padStart(2, '0');
    const rr = String(r).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${rr}` : `${mm}:${rr}`;
  }

  function saveSettings() {
    chrome.storage.local.set({
      srcLang: currentLang,
      tgtLang: targetLang,
      ...styleCfg,
      dubEnabled: dubCfg.enabled,
      dubRate: dubCfg.rate,
      dubOrigVol: dubCfg.origVolume,
    });
  }

  // =========================================================
  // Overlay (Video Üzeri Altyazı)
  // =========================================================
  function applyStyle() {
    if (!overlayEl || !boxEl || !transEl || !origEl) return;
    const fontCss = FONT_MAP[styleCfg.fontFamily] || FONT_MAP.modern;
    transEl.style.fontFamily = fontCss;
    origEl.style.fontFamily = fontCss;
    transEl.style.fontSize = `${styleCfg.fontSize}px`;
    transEl.style.color = styleCfg.textColor;

    const op = Math.max(0, Math.min(0.95, Number(styleCfg.bgOpacity ?? 0)));
    boxEl.style.background = op > 0.02 ? `rgba(10, 15, 28, ${op})` : 'transparent';
    boxEl.style.borderColor = op > 0.15 ? 'rgba(255, 255, 255, 0.16)' : 'transparent';
    boxEl.style.backdropFilter = op > 0.15 ? 'blur(6px)' : 'none';
    boxEl.style.boxShadow = op > 0.15 ? '0 8px 24px rgba(0, 0, 0, 0.4)' : 'none';
    origEl.style.display = styleCfg.showOrig && origEl.textContent ? 'block' : 'none';

    overlayEl.classList.remove('pos-top', 'pos-middle', 'pos-bottom');
    overlayEl.classList.add(`pos-${styleCfg.position || 'bottom'}`);
  }

  function ensureOverlay() {
    const player = document.querySelector('.html5-video-player') || document.body;
    if (!player) return null;
    if (overlayEl && overlayEl.parentElement === player) return overlayEl;
    if (overlayEl) overlayEl.remove();

    overlayEl = document.createElement('div');
    overlayEl.id = 'yt-live-tr-overlay';
    overlayEl.innerHTML = `
      <div class="yt-tr-box">
        <div class="yt-tr-orig" id="yt-tr-orig"></div>
        <div class="yt-tr-trans" id="yt-tr-trans"></div>
      </div>
    `;
    player.appendChild(overlayEl);
    boxEl = overlayEl.querySelector('.yt-tr-box');
    origEl = overlayEl.querySelector('#yt-tr-orig');
    transEl = overlayEl.querySelector('#yt-tr-trans');
    applyStyle();
    return overlayEl;
  }

  function showSubtitle(orig, trans, autoFade = true, customDurationMs = 0) {
    const cleanOrig = stripReactions(orig);
    const cleanTrans = stripReactions(trans);
    if (!cleanTrans && !(styleCfg.showOrig && cleanOrig)) {
      hideOverlay();
      return;
    }
    const el = ensureOverlay();
    if (!el) return;
    syncNativeCaptionsVisibility();
    el.classList.add('active');
    el.classList.remove('faded');
    if (origEl) origEl.textContent = cleanOrig || '';
    if (transEl) transEl.textContent = cleanTrans || '';
    applyStyle();

    clearTimeout(hideTimer);
    clearTimeout(clearTimer);
    if (autoFade) {
      const ttl = customDurationMs > 0
        ? customDurationMs
        : Math.max(2400, Math.min(4800, cleanTrans.length * 65));
      hideTimer = setTimeout(() => {
        hideOverlay();
      }, ttl);
    }
  }

  function hideOverlay() {
    clearTimeout(hideTimer);
    clearTimeout(clearTimer);
    if (overlayEl) {
      overlayEl.classList.remove('active');
      overlayEl.classList.remove('faded');
    }
  }

  // =========================================================
  // Tam ekran desteği (tabCapture aktifken de çalışır)
  // =========================================================
  function setPseudoFullscreen(enable) {
    pseudoFs = Boolean(enable);
    document.documentElement.classList.toggle('yt-tr-fs', pseudoFs);
    document.body.classList.toggle('yt-tr-fs', pseudoFs);
    chrome.runtime.sendMessage({ type: 'toggle-fullscreen', enable: pseudoFs }).catch(() => {});
    window.dispatchEvent(new Event('resize'));
  }

  document.addEventListener(
    'click',
    (ev) => {
      if (!active || cues.length > 0) return;
      const btn = ev.target && ev.target.closest ? ev.target.closest('.ytp-fullscreen-button') : null;
      if (!btn) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setPseudoFullscreen(!pseudoFs);
    },
    true
  );

  document.addEventListener(
    'keydown',
    (ev) => {
      if (!active || cues.length > 0) return;
      const tag = ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : '';
      if (tag === 'input' || tag === 'textarea' || ev.target.isContentEditable) return;
      if (ev.key === 'f' || ev.key === 'F') {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        setPseudoFullscreen(!pseudoFs);
      } else if (ev.key === 'Escape' && pseudoFs) {
        ev.preventDefault();
        ev.stopImmediatePropagation();
        setPseudoFullscreen(false);
      }
    },
    true
  );

  // =========================================================
  // Dublaj (Web Speech API + Akıllı Ses Kısma / Ducking)
  // =========================================================
  function restoreVideoVolume() {
    clearTimeout(duckRestoreTimer);
    duckRestoreTimer = null;
    const video = document.querySelector('video');
    if (video && savedVideoVol !== null) {
      video.volume = savedVideoVol;
    }
    savedVideoVol = null;
  }

  function stopDubbing() {
    pendingDubIdx = -1;
    activeUtterance = null;
    if ('speechSynthesis' in window) {
      try { window.speechSynthesis.cancel(); } catch {}
    }
    restoreVideoVolume();
  }

  function pickVoiceForLang(langCode) {
    if (!('speechSynthesis' in window)) return null;
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) return null;
    const base = String(langCode || 'tr').split('-')[0].toLowerCase();
    const exact = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(base));
    return exact || null;
  }

  function speakCue(cue, idx) {
    if (!dubCfg.enabled || !active || !('speechSynthesis' in window)) return;
    const video = document.querySelector('video');
    if (!video || video.paused) return;

    const text = (cue.trans || cue.orig || '').trim();
    if (!text) return;

    try { window.speechSynthesis.cancel(); } catch {}
    clearTimeout(duckRestoreTimer);

    if (savedVideoVol === null) {
      savedVideoVol = video.volume;
    }
    const targetDuck = Math.max(0, Math.min(1, Number(dubCfg.origVolume ?? 0.2)));
    if (video.volume > targetDuck) {
      video.volume = targetDuck;
    }

    const utt = new SpeechSynthesisUtterance(text);
    const voice = pickVoiceForLang(targetLang);
    if (voice) utt.voice = voice;
    utt.lang = (voice && voice.lang) || (targetLang === 'tr' ? 'tr-TR' : targetLang);

    // Uzun cümlelerde videodan geri kalmamak için hafif hız uyarlaması
    const durSec = Math.max(1.2, (cue.endSec || 0) - (cue.startSec || 0));
    const estSec = text.length / 13.5;
    let rate = Number(dubCfg.rate) || 1.08;
    if (estSec > durSec * 1.15) {
      rate = Math.min(1.5, Math.max(rate, estSec / durSec));
    }
    utt.rate = Math.max(0.7, Math.min(1.7, rate));
    utt.volume = 1.0;

    activeUtterance = utt;
    const onDone = () => {
      if (activeUtterance === utt) {
        activeUtterance = null;
        duckRestoreTimer = setTimeout(restoreVideoVolume, 250);
      }
    };
    utt.onend = onDone;
    utt.onerror = onDone;

    // Güvenlik zamanlayıcısı (bazı tarayıcılarda onend tetiklenmezse)
    duckRestoreTimer = setTimeout(restoreVideoVolume, Math.max(4000, Math.round(durSec * 1500)));

    lastSpokenIdx = idx;
    pendingDubIdx = -1;
    window.speechSynthesis.speak(utt);
  }

  // =========================================================
  // YouTube Transkript Çekme (ANDROID Player API + Watch Page Fallback)
  // =========================================================
  function isLiveStream() {
    const liveBadge = document.querySelector('.ytp-live-badge');
    if (liveBadge && liveBadge.offsetParent !== null) return true;
    if (document.querySelector('.ytp-time-display.ytp-live')) return true;
    const video = document.querySelector('video');
    if (video && video.readyState > 0 && !Number.isFinite(video.duration)) return true;
    return false;
  }

  function extractCaptionTracksFromHtml(html) {
    const marker = '"captionTracks":';
    const idx = html.indexOf(marker);
    if (idx === -1) return null;
    const start = html.indexOf('[', idx);
    if (start === -1) return null;
    let depth = 0;
    for (let i = start; i < html.length; i++) {
      if (html[i] === '[') depth++;
      else if (html[i] === ']') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(html.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }

  async function fetchTracksViaAndroidPlayer(videoId) {
    if (!videoId) return null;
    try {
      const res = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'ANDROID',
              clientVersion: '20.10.38',
              hl: 'en',
              gl: 'US',
            },
          },
          videoId,
        }),
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data?.videoDetails?.isLive) return { isLive: true, tracks: null };
      const tracks = data?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      return Array.isArray(tracks) && tracks.length > 0 ? { isLive: false, tracks } : null;
    } catch {
      return null;
    }
  }

  async function fetchTracksViaWatchPage() {
    try {
      const pageHtml = await fetch(location.href, { credentials: 'include' }).then((r) => r.text());
      if (pageHtml.includes('"isLive":true') || pageHtml.includes('"isLiveNow":true')) {
        return { isLive: true, tracks: null };
      }
      const tracks = extractCaptionTracksFromHtml(pageHtml);
      return Array.isArray(tracks) && tracks.length > 0 ? { isLive: false, tracks } : null;
    } catch {
      return null;
    }
  }

  function parseTimedTextPayload(rawText) {
    const trimmed = (rawText || '').trim();
    if (!trimmed) return [];

    // 1) JSON3 formatı
    if (trimmed.startsWith('{')) {
      try {
        const json3 = JSON.parse(trimmed);
        const events = (json3 && json3.events) || [];
        const rawSegs = [];
        for (const ev of events) {
          if (!ev.segs || typeof ev.tStartMs !== 'number') continue;
          const txt = stripReactions(ev.segs.map((s) => s.utf8 || '').join('').replace(/\s+/g, ' ').trim());
          if (!txt) continue;
          rawSegs.push({
            startSec: ev.tStartMs / 1000,
            endSec: (ev.tStartMs + (ev.dDurationMs || 2500)) / 1000,
            text: txt,
          });
        }
        return rawSegs;
      } catch {
        return [];
      }
    }

    // 2) XML formatı (<timedtext format="3"><body><p t="..." d="...">...</p></body></timedtext> veya <transcript><text start="..." dur="...">)
    try {
      const doc = new DOMParser().parseFromString(trimmed, 'text/xml');
      const rawSegs = [];
      const pNodes = doc.querySelectorAll('p');
      if (pNodes.length > 0) {
        for (const p of pNodes) {
          const tMs = Number(p.getAttribute('t'));
          const dMs = Number(p.getAttribute('d')) || 2500;
          if (!Number.isFinite(tMs)) continue;
          const txt = stripReactions((p.textContent || '').replace(/\s+/g, ' ').trim());
          if (!txt) continue;
          rawSegs.push({
            startSec: tMs / 1000,
            endSec: (tMs + dMs) / 1000,
            text: txt,
          });
        }
        return rawSegs;
      }

      const textNodes = doc.querySelectorAll('text');
      for (const node of textNodes) {
        const start = Number(node.getAttribute('start'));
        const dur = Number(node.getAttribute('dur')) || 2.5;
        if (!Number.isFinite(start)) continue;
        const txt = stripReactions((node.textContent || '').replace(/\s+/g, ' ').trim());
        if (!txt) continue;
        rawSegs.push({
          startSec: start,
          endSec: start + dur,
          text: txt,
        });
      }
      return rawSegs;
    } catch {
      return [];
    }
  }

  function buildSentenceCues(rawSegs) {
    if (!rawSegs || rawSegs.length === 0) return [];
    const merged = [];
    let cur = null;
    for (const seg of rawSegs) {
      if (!cur) {
        cur = { startSec: seg.startSec, endSec: seg.endSec, orig: seg.text, trans: '', translating: false };
        continue;
      }
      const gap = seg.startSec - cur.endSec;
      const endsSentence = /[.!?]$/.test(cur.orig);
      const tooLong = cur.orig.length + seg.text.length > 110;
      if (endsSentence || gap > 1.1 || tooLong) {
        merged.push(cur);
        cur = { startSec: seg.startSec, endSec: seg.endSec, orig: seg.text, trans: '', translating: false };
      } else {
        cur.orig = `${cur.orig} ${seg.text}`;
        cur.endSec = Math.max(cur.endSec, seg.endSec);
      }
    }
    if (cur) merged.push(cur);
    return merged;
  }

  async function tryFetchTranscriptCues() {
    if (isLiveStream()) return null;
    const videoId = getVideoId();
    let res = await fetchTracksViaAndroidPlayer(videoId);
    if (res && res.isLive) return null;
    let tracks = res ? res.tracks : null;
    if (!tracks || tracks.length === 0) {
      res = await fetchTracksViaWatchPage();
      if (res && res.isLive) return null;
      tracks = res ? res.tracks : null;
    }
    if (!tracks || tracks.length === 0) return null;

    const preferred =
      (currentLang !== 'auto' && tracks.find((t) => t.languageCode === currentLang && t.kind !== 'asr')) ||
      (currentLang !== 'auto' && tracks.find((t) => t.languageCode === currentLang)) ||
      tracks.find((t) => t.languageCode === 'en' && t.kind !== 'asr') ||
      tracks.find((t) => t.kind !== 'asr') ||
      tracks.find((t) => t.languageCode === 'en') ||
      tracks[0];

    if (!preferred || !preferred.baseUrl) return null;

    const candidates = [
      preferred.baseUrl,
      preferred.baseUrl + (preferred.baseUrl.includes('?') ? '&' : '?') + 'fmt=json3',
    ];

    const video = document.querySelector('video');
    for (const url of candidates) {
      try {
        const raw = await fetch(url).then((r) => r.text());
        const segs = parseTimedTextPayload(raw);
        if (segs.length > 0) {
          segs.sort((a, b) => a.startSec - b.startSec);
          const built = buildSentenceCues(segs);
          if (built.length === 0) continue;
          // Oynatma konumu mevcut transkriptin sonunu çoktan geçtiyse (ör. canlı/DVR akış) ses moduna düş
          if (video && video.currentTime > built[built.length - 1].endSec + 10) {
            return null;
          }
          return {
            cues: built,
            lang: preferred.languageCode || 'en',
          };
        }
      } catch {}
    }
    return null;
  }

  function translateCueAt(idx, trackLang) {
    if (idx < 0 || idx >= cues.length) return;
    const cue = cues[idx];
    if (cue.trans || cue.translating) return;
    cue.translating = true;

    const prevCtx = cues
      .slice(Math.max(0, idx - 2), idx)
      .map((c) => c.orig)
      .join(' ');

    const myNav = navGen;
    chrome.runtime.sendMessage(
      {
        type: 'translate-with-context',
        text: cue.orig,
        lang: trackLang,
        target: targetLang,
        title: videoTitle,
        context: prevCtx,
      },
      (res) => {
        cue.translating = false;
        if (myNav !== navGen) return;
        if (chrome.runtime.lastError || !res || !res.ok) {
          if (active && idx === lastCueIdx) {
            showSubtitle('', cue.orig, false);
          }
          return;
        }
        cue.trans = res.trans || cue.orig;
        updatePanelCueRow(idx);
        if (active && idx === lastCueIdx) {
          showSubtitle(cue.orig, cue.trans, false);
        }
        if (active && dubCfg.enabled && idx === pendingDubIdx) {
          speakCue(cue, idx);
        }
      }
    );
  }

  function stopTranscriptSync() {
    navGen++;
    if (syncRaf) {
      cancelAnimationFrame(syncRaf);
      syncRaf = null;
    }
    stopDubbing();
    cues = [];
    lastCueIdx = -1;
    lastSpokenIdx = -1;
  }

  function startTranscriptSync(builtCues, trackLang) {
    stopTranscriptSync();
    cues = builtCues;
    trackLangCode = trackLang || 'en';
    videoTitle = getVideoTitle();
    renderTranscriptPanelList();

    // İlk 12 cümleyi hemen ön-çevir
    for (let k = 0; k < Math.min(cues.length, 12); k++) {
      translateCueAt(k, trackLangCode);
    }

    const tick = () => {
      if (!active || cues.length === 0) return;
      const video = document.querySelector('video');
      if (video) {
        if (video.paused && activeUtterance && 'speechSynthesis' in window) {
          try { window.speechSynthesis.cancel(); } catch {}
          activeUtterance = null;
          restoreVideoVolume();
        }

        const t = video.currentTime + 0.12;
        let found = -1;
        for (let i = 0; i < cues.length; i++) {
          if (t >= cues[i].startSec && t <= cues[i].endSec + 0.35) {
            found = i;
            break;
          }
          if (cues[i].startSec > t) break;
        }

        // Ön-çeviri (Lookahead): sıradaki 8 cümleyi önceden çevir
        const baseIdx = found >= 0 ? found : cues.findIndex((c) => c.startSec >= t);
        if (baseIdx >= 0) {
          for (let k = baseIdx; k < Math.min(cues.length, baseIdx + 8); k++) {
            translateCueAt(k, trackLangCode);
          }
        }

        if (found !== lastCueIdx) {
          lastCueIdx = found;
          highlightPanelCue(found);
          if (found >= 0) {
            const c = cues[found];
            if (c.trans) {
              showSubtitle(c.orig, c.trans, false);
              if (dubCfg.enabled && found !== lastSpokenIdx && !video.paused) {
                speakCue(c, found);
              }
            } else {
              pendingDubIdx = dubCfg.enabled ? found : -1;
              translateCueAt(found, trackLangCode);
            }
          } else {
            hideOverlay();
          }
        }
      }
      syncRaf = requestAnimationFrame(tick);
    };
    syncRaf = requestAnimationFrame(tick);
  }

  // =========================================================
  // YouTube Player Bar Butonu & Ayar Menüsü (CCDub Tarzı)
  // =========================================================
  function updatePlayerBtnState() {
    if (!playerBtn) return;
    playerBtn.classList.toggle('is-active', active);
    playerBtn.classList.toggle('is-dubbing', active && dubCfg.enabled);
    playerBtn.title = active
      ? `YouTube Canlı Çeviri Açık${dubCfg.enabled ? ' + Dublaj' : ''} (Ayarlar için tıkla)`
      : 'YouTube Canlı Çeviri & Dublaj';

    if (playerMenu) {
      const subChk = playerMenu.querySelector('#yt-tr-m-active');
      const dubChk = playerMenu.querySelector('#yt-tr-m-dub');
      const panelChk = playerMenu.querySelector('#yt-tr-m-panel');
      const toggleActionBtn = playerMenu.querySelector('#yt-tr-m-toggle');
      if (subChk) subChk.checked = active;
      if (dubChk) dubChk.checked = dubCfg.enabled;
      if (panelChk) panelChk.checked = panelOpen;
      if (toggleActionBtn) toggleActionBtn.textContent = active ? 'Durdur' : 'Başlat';
    }
  }

  async function startFromPlayer() {
    const res = await chrome.runtime.sendMessage({
      type: 'player-start',
      mode,
      lang: currentLang,
      target: targetLang,
      style: styleCfg,
      dubbing: dubCfg.enabled,
    }).catch(() => null);
    if (res && res.ok) {
      active = true;
      updatePlayerBtnState();
    }
  }

  async function stopFromPlayer() {
    await chrome.runtime.sendMessage({ type: 'player-stop' }).catch(() => {});
    active = false;
    stopTranscriptSync();
    syncNativeCaptionsVisibility();
    hideOverlay();
    updatePlayerBtnState();
  }

  function ensurePlayerMenu() {
    const player = document.querySelector('.html5-video-player');
    if (!player) return null;
    if (playerMenu && playerMenu.parentElement === player) return playerMenu;
    if (playerMenu) playerMenu.remove();

    playerMenu = document.createElement('div');
    playerMenu.id = 'yt-tr-player-menu';
    playerMenu.innerHTML = `
      <div class="yt-tr-menu-head">
        <div class="yt-tr-menu-title">
          <img class="yt-tr-menu-logo" src="${chrome.runtime.getURL('icons/icon48.png')}" alt="LEO" />
          <span>LEO Canlı Çeviri</span>
        </div>
        <button type="button" class="yt-tr-menu-close" id="yt-tr-m-close" title="Kapat">×</button>
      </div>
      <div class="yt-tr-menu-row">
        <label for="yt-tr-m-active">Altyazı Çevirisi</label>
        <label class="yt-tr-switch">
          <input type="checkbox" id="yt-tr-m-active" />
          <span class="yt-tr-slider"></span>
        </label>
      </div>
      <div class="yt-tr-menu-row">
        <label for="yt-tr-m-tgt">Hedef Dil</label>
        <select id="yt-tr-m-tgt" class="yt-tr-menu-select">
          ${TARGET_LANGS.map((l) => `<option value="${l.code}">${l.name}</option>`).join('')}
        </select>
      </div>
      <details class="yt-tr-menu-cat">
        <summary>Görünüm &amp; Tam Metin</summary>
        <div class="yt-tr-menu-cat-body">
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-size">Altyazı Boyutu (<span id="yt-tr-m-size-v">${styleCfg.fontSize}px</span>)</label>
            <input id="yt-tr-m-size" class="yt-tr-menu-range" type="range" min="16" max="42" step="2" value="${styleCfg.fontSize}" />
          </div>
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-orig">Orijinal Metni Göster</label>
            <label class="yt-tr-switch">
              <input type="checkbox" id="yt-tr-m-orig" />
              <span class="yt-tr-slider"></span>
            </label>
          </div>
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-panel">Altyazı Tam Metni Paneli</label>
            <label class="yt-tr-switch">
              <input type="checkbox" id="yt-tr-m-panel" />
              <span class="yt-tr-slider"></span>
            </label>
          </div>
        </div>
      </details>
      <details class="yt-tr-menu-cat">
        <summary>Sesli Dublaj</summary>
        <div class="yt-tr-menu-cat-body">
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-dub">Sesli Dublaj</label>
            <label class="yt-tr-switch">
              <input type="checkbox" id="yt-tr-m-dub" />
              <span class="yt-tr-slider"></span>
            </label>
          </div>
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-rate">Dublaj Hızı (<span id="yt-tr-m-rate-v">1.1x</span>)</label>
            <input id="yt-tr-m-rate" class="yt-tr-menu-range" type="range" min="0.8" max="1.6" step="0.05" value="${dubCfg.rate}" />
          </div>
          <div class="yt-tr-menu-row">
            <label for="yt-tr-m-duck">Video Sesi (<span id="yt-tr-m-duck-v">%20</span>)</label>
            <input id="yt-tr-m-duck" class="yt-tr-menu-range" type="range" min="0" max="100" step="5" value="${Math.round(dubCfg.origVolume * 100)}" />
          </div>
        </div>
      </details>
      <div class="yt-tr-menu-actions">
        <button type="button" class="yt-tr-btn-primary" id="yt-tr-m-toggle">Başlat</button>
        <button type="button" class="yt-tr-btn-secondary" id="yt-tr-m-open-panel">Tam Metin</button>
      </div>
    `;

    // Video oynatıcı tıklamalarının menüyü kapatmasını veya videoyu duraklatmasını engelle
    playerMenu.addEventListener('click', (e) => e.stopPropagation());
    playerMenu.addEventListener('keydown', (e) => e.stopPropagation());
    player.appendChild(playerMenu);

    const subChk = playerMenu.querySelector('#yt-tr-m-active');
    const dubChk = playerMenu.querySelector('#yt-tr-m-dub');
    const panelChk = playerMenu.querySelector('#yt-tr-m-panel');
    const tgtSel = playerMenu.querySelector('#yt-tr-m-tgt');
    const rateIn = playerMenu.querySelector('#yt-tr-m-rate');
    const rateVal = playerMenu.querySelector('#yt-tr-m-rate-v');
    const duckIn = playerMenu.querySelector('#yt-tr-m-duck');
    const duckVal = playerMenu.querySelector('#yt-tr-m-duck-v');
    const sizeIn = playerMenu.querySelector('#yt-tr-m-size');
    const sizeVal = playerMenu.querySelector('#yt-tr-m-size-v');
    const origChk = playerMenu.querySelector('#yt-tr-m-orig');
    const closeBtn = playerMenu.querySelector('#yt-tr-m-close');
    const toggleBtn = playerMenu.querySelector('#yt-tr-m-toggle');
    const openPanelBtn = playerMenu.querySelector('#yt-tr-m-open-panel');

    tgtSel.value = targetLang;
    origChk.checked = Boolean(styleCfg.showOrig);
    rateVal.textContent = `${Number(dubCfg.rate).toFixed(2)}x`;
    duckVal.textContent = `%${Math.round(dubCfg.origVolume * 100)}`;

    closeBtn.addEventListener('click', () => playerMenu.classList.remove('open'));

    subChk.addEventListener('change', () => {
      if (subChk.checked) void startFromPlayer();
      else void stopFromPlayer();
    });

    toggleBtn.addEventListener('click', () => {
      if (active) void stopFromPlayer();
      else void startFromPlayer();
    });

    dubChk.addEventListener('change', async () => {
      dubCfg.enabled = dubChk.checked;
      saveSettings();
      if (!dubCfg.enabled) {
        stopDubbing();
      } else if (!active) {
        await startFromPlayer();
      } else if (lastCueIdx >= 0 && cues[lastCueIdx] && cues[lastCueIdx].trans) {
        speakCue(cues[lastCueIdx], lastCueIdx);
      }
      updatePlayerBtnState();
    });

    panelChk.addEventListener('change', () => {
      void toggleSidePanel(panelChk.checked);
    });

    openPanelBtn.addEventListener('click', () => {
      void toggleSidePanel(!panelOpen);
      playerMenu.classList.remove('open');
    });

    tgtSel.addEventListener('change', () => {
      targetLang = tgtSel.value;
      for (const c of cues) { c.trans = ''; c.translating = false; }
      lastCueIdx = -1;
      lastSpokenIdx = -1;
      saveSettings();
      chrome.runtime.sendMessage({
        type: 'popup-config',
        mode,
        lang: currentLang,
        target: targetLang,
        dubbing: dubCfg.enabled,
        style: styleCfg,
      }).catch(() => {});
      renderTranscriptPanelList();
    });

    rateIn.addEventListener('input', () => {
      dubCfg.rate = Number(rateIn.value);
      rateVal.textContent = `${dubCfg.rate.toFixed(2)}x`;
      saveSettings();
    });

    duckIn.addEventListener('input', () => {
      dubCfg.origVolume = Number(duckIn.value) / 100;
      duckVal.textContent = `%${duckIn.value}`;
      saveSettings();
    });

    sizeIn.addEventListener('input', () => {
      styleCfg.fontSize = Number(sizeIn.value);
      sizeVal.textContent = `${styleCfg.fontSize}px`;
      applyStyle();
      saveSettings();
    });

    origChk.addEventListener('change', () => {
      styleCfg.showOrig = origChk.checked;
      applyStyle();
      saveSettings();
    });

    updatePlayerBtnState();
    return playerMenu;
  }

  function ensurePlayerControls() {
    if (playerBtn && playerBtn.isConnected) return;
    const rightControls = document.querySelector('.ytp-right-controls');
    if (!rightControls) return;
    if (playerBtn) playerBtn.remove();

    playerBtn = document.createElement('button');
    playerBtn.type = 'button';
    playerBtn.id = 'yt-tr-player-btn';
    playerBtn.className = 'ytp-button yt-tr-player-btn';
    playerBtn.innerHTML = `<img class="yt-tr-logo-icon" src="${chrome.runtime.getURL('icons/icon48.png')}" alt="LEO" />`;
    playerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const menu = ensurePlayerMenu();
      if (menu) {
        menu.classList.toggle('open');
        updatePlayerBtnState();
      }
    });

    rightControls.prepend(playerBtn);
    updatePlayerBtnState();
  }

  // =========================================================
  // Altyazı Tam Metni Yan Paneli (Screenshot Sağ Panel)
  // =========================================================
  function ensureSidePanel() {
    const container = document.querySelector('#secondary-inner') || document.querySelector('#secondary');
    if (!container) return null;
    if (sidePanel && sidePanel.parentElement === container) return sidePanel;
    if (sidePanel) sidePanel.remove();

    sidePanel = document.createElement('div');
    sidePanel.id = 'yt-tr-side-panel';
    sidePanel.innerHTML = `
      <div class="yt-tr-panel-head">
        <div class="yt-tr-panel-title-wrap">
          <img class="yt-tr-menu-logo" src="${chrome.runtime.getURL('icons/icon48.png')}" alt="LEO" />
          <span>LEO Altyazı Tam Metni</span>
          <span class="yt-tr-panel-count" id="yt-tr-p-count">0 madde</span>
        </div>
        <button type="button" class="yt-tr-menu-close" id="yt-tr-p-close" title="Kapat">×</button>
      </div>
      <div class="yt-tr-panel-toolbar">
        <input type="text" class="yt-tr-panel-search" id="yt-tr-p-search" placeholder="Altyazı Ara..." />
        <button type="button" class="yt-tr-pill-btn ${panelView === 'trans' ? 'active' : ''}" data-view="trans">Çeviri</button>
        <button type="button" class="yt-tr-pill-btn ${panelView === 'orig' ? 'active' : ''}" data-view="orig">Orijinal</button>
        <button type="button" class="yt-tr-pill-btn ${panelView === 'both' ? 'active' : ''}" data-view="both">İkisi</button>
      </div>
      <div class="yt-tr-panel-list" id="yt-tr-p-list"></div>
    `;

    container.prepend(sidePanel);
    panelListEl = sidePanel.querySelector('#yt-tr-p-list');
    panelCountEl = sidePanel.querySelector('#yt-tr-p-count');
    panelSearchEl = sidePanel.querySelector('#yt-tr-p-search');

    sidePanel.querySelector('#yt-tr-p-close').addEventListener('click', () => {
      void toggleSidePanel(false);
    });

    panelSearchEl.addEventListener('input', () => {
      panelSearch = panelSearchEl.value.trim().toLowerCase();
      renderTranscriptPanelList();
    });

    sidePanel.querySelectorAll('.yt-tr-pill-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        panelView = btn.getAttribute('data-view') || 'both';
        sidePanel.querySelectorAll('.yt-tr-pill-btn').forEach((b) => b.classList.toggle('active', b === btn));
        renderTranscriptPanelList();
      });
    });

    panelListEl.addEventListener('scroll', () => {
      userScrollingUntil = Date.now() + 3500;
    });

    return sidePanel;
  }

  async function toggleSidePanel(open) {
    panelOpen = Boolean(open);
    const panel = ensureSidePanel();
    if (!panel) return;
    panel.classList.toggle('open', panelOpen);
    updatePlayerBtnState();

    if (panelOpen && cues.length === 0) {
      if (panelListEl) {
        panelListEl.innerHTML = `<div class="yt-tr-panel-empty">Transkript yükleniyor...</div>`;
      }
      if (!active) {
        await startFromPlayer();
      } else {
        const res = await tryFetchTranscriptCues();
        if (res && res.cues && res.cues.length > 0) {
          startTranscriptSync(res.cues, res.lang);
        } else if (panelListEl) {
          panelListEl.innerHTML = `<div class="yt-tr-panel-empty">Bu video için transkript bulunamadı.</div>`;
        }
      }
    } else if (panelOpen) {
      renderTranscriptPanelList();
      // Açıkken ilk 25 cümleyi hızlıca çevir
      for (let k = 0; k < Math.min(cues.length, 25); k++) {
        translateCueAt(k, trackLangCode);
      }
    }
  }

  function renderCueRowHtml(cue, idx) {
    const showT = panelView === 'trans' || panelView === 'both';
    const showO = panelView === 'orig' || panelView === 'both';
    const primary = showT ? (cue.trans || cue.orig) : cue.orig;
    const secondary = showT && showO && cue.trans ? cue.orig : '';
    return `
      <div class="yt-tr-panel-time">${formatTime(cue.startSec)}</div>
      <div class="yt-tr-panel-body">
        <div class="yt-tr-panel-text"></div>
        ${secondary ? '<div class="yt-tr-panel-sub"></div>' : ''}
      </div>
    `;
  }

  function updatePanelCueRow(idx) {
    if (!panelOpen || !panelListEl) return;
    const row = panelListEl.querySelector(`.yt-tr-panel-item[data-idx="${idx}"]`);
    if (!row) return;
    const cue = cues[idx];
    if (!cue) return;
    row.innerHTML = renderCueRowHtml(cue, idx);
    const showT = panelView === 'trans' || panelView === 'both';
    const showO = panelView === 'orig' || panelView === 'both';
    const primary = showT ? (cue.trans || cue.orig) : cue.orig;
    const secondary = showT && showO && cue.trans ? cue.orig : '';
    const tEl = row.querySelector('.yt-tr-panel-text');
    const sEl = row.querySelector('.yt-tr-panel-sub');
    if (tEl) tEl.textContent = primary;
    if (sEl) sEl.textContent = secondary;
  }

  function renderTranscriptPanelList() {
    if (!panelOpen || !panelListEl) return;
    if (panelCountEl) panelCountEl.textContent = `${cues.length} madde`;
    if (cues.length === 0) {
      panelListEl.innerHTML = `<div class="yt-tr-panel-empty">Transkript bulunamadı.</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    let shown = 0;
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (panelSearch) {
        const hay = `${cue.orig} ${cue.trans}`.toLowerCase();
        if (!hay.includes(panelSearch)) continue;
      }
      const row = document.createElement('div');
      row.className = 'yt-tr-panel-item' + (i === lastCueIdx ? ' active' : '');
      row.setAttribute('data-idx', String(i));
      row.innerHTML = renderCueRowHtml(cue, i);
      const showT = panelView === 'trans' || panelView === 'both';
      const showO = panelView === 'orig' || panelView === 'both';
      const primary = showT ? (cue.trans || cue.orig) : cue.orig;
      const secondary = showT && showO && cue.trans ? cue.orig : '';
      const tEl = row.querySelector('.yt-tr-panel-text');
      const sEl = row.querySelector('.yt-tr-panel-sub');
      if (tEl) tEl.textContent = primary;
      if (sEl) sEl.textContent = secondary;

      row.addEventListener('click', () => {
        const video = document.querySelector('video');
        if (video) {
          video.currentTime = cue.startSec + 0.05;
          if (video.paused) void video.play().catch(() => {});
        }
        translateCueAt(i, trackLangCode);
      });
      frag.appendChild(row);
      shown++;
    }

    panelListEl.innerHTML = '';
    if (shown === 0) {
      panelListEl.innerHTML = `<div class="yt-tr-panel-empty">Aramayla eşleşen satır yok.</div>`;
    } else {
      panelListEl.appendChild(frag);
    }
  }

  function highlightPanelCue(idx) {
    if (!panelOpen || !panelListEl) return;
    const prev = panelListEl.querySelector('.yt-tr-panel-item.active');
    if (prev) prev.classList.remove('active');
    if (idx < 0) return;
    const cur = panelListEl.querySelector(`.yt-tr-panel-item[data-idx="${idx}"]`);
    if (cur) {
      cur.classList.add('active');
      if (Date.now() > userScrollingUntil) {
        cur.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      }
    }
  }

  // =========================================================
  // Ayarları Yükle & YouTube SPA Gezinmesini Takip Et
  // =========================================================
  chrome.storage.local.get(
    [
      'engineMode', 'srcLang', 'tgtLang', 'fontFamily', 'fontSize', 'textColor',
      'position', 'bgOpacity', 'showOrig', 'dubEnabled', 'dubRate', 'dubOrigVol', 'v2SimpleStyleApplied',
    ],
    (res) => {
      if (res.engineMode) mode = res.engineMode;
      if (res.srcLang) currentLang = res.srcLang;
      if (res.tgtLang) targetLang = res.tgtLang;
      if (res.fontFamily) styleCfg.fontFamily = res.fontFamily;
      if (res.fontSize) styleCfg.fontSize = Number(res.fontSize);
      if (res.textColor) styleCfg.textColor = res.textColor;
      if (res.position) styleCfg.position = res.position;
      if (!res.v2SimpleStyleApplied) {
        styleCfg.bgOpacity = 0;
        styleCfg.showOrig = false;
        chrome.storage.local.set({ bgOpacity: 0, showOrig: false, v2SimpleStyleApplied: true });
      } else {
        if (typeof res.bgOpacity === 'number') styleCfg.bgOpacity = res.bgOpacity;
        if (typeof res.showOrig === 'boolean') styleCfg.showOrig = res.showOrig;
      }
      if (typeof res.dubEnabled === 'boolean') dubCfg.enabled = res.dubEnabled;
      if (typeof res.dubRate === 'number') dubCfg.rate = res.dubRate;
      if (typeof res.dubOrigVol === 'number') dubCfg.origVolume = res.dubOrigVol;
      applyStyle();
      updatePlayerBtnState();
    }
  );

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.engineMode && changes.engineMode.newValue) {
      mode = changes.engineMode.newValue;
    }
  });

  function onYouTubeNavigate() {
    ensurePlayerControls();
    const vid = getVideoId();
    if (!vid) {
      lastVideoId = '';
      if (active) {
        void stopFromPlayer();
      }
      return;
    }
    if (vid === lastVideoId) return;
    lastVideoId = vid;
    stopTranscriptSync();
    hideOverlay();
    if (panelOpen) {
      renderTranscriptPanelList();
    }
    if (active) {
      void startFromPlayer();
    }
  }

  window.addEventListener('yt-navigate-finish', onYouTubeNavigate);
  const domObserver = new MutationObserver(() => {
    ensurePlayerControls();
  });
  domObserver.observe(document.documentElement, { childList: true, subtree: true });
  setTimeout(onYouTubeNavigate, 600);

  document.addEventListener('click', (e) => {
    if (playerMenu && playerMenu.classList.contains('open')) {
      if (!playerMenu.contains(e.target) && (!playerBtn || !playerBtn.contains(e.target))) {
        playerMenu.classList.remove('open');
      }
    }
  });

  // =========================================================
  // Mesaj Dinleyici (Background & Popup)
  // =========================================================
  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg.type === 'content-ping') {
      sendResponse({ ok: true });
      return false;
    }

    if (msg.type === 'yt-tr-prepare') {
      active = true;
      mode = msg.mode || 'smart-auto';
      currentLang = msg.lang || 'auto';
      targetLang = msg.target || 'tr';
      if (typeof msg.dubbing === 'boolean') dubCfg.enabled = msg.dubbing;
      if (msg.style) styleCfg = { ...styleCfg, ...msg.style };
      videoTitle = getVideoTitle();
      lastVideoId = getVideoId();
      syncNativeCaptionsVisibility();
      updatePlayerBtnState();

      if (mode === 'smart-auto') {
        const myNav = navGen;
        tryFetchTranscriptCues().catch(() => null).then((res) => {
          if (myNav !== navGen || !active) {
            sendResponse({ ok: false, error: 'Video değişti' });
            return;
          }
          if (res && res.cues && res.cues.length > 0) {
            showSubtitle('', 'Hazır', true, 1500);
            startTranscriptSync(res.cues, res.lang);
            sendResponse({ ok: true, usedTranscript: true, detectedLang: res.lang, title: videoTitle });
          } else {
            stopTranscriptSync();
            showSubtitle('', 'Dinleniyor...', true, 2500);
            sendResponse({ ok: true, usedTranscript: false, detectedLang: '', title: videoTitle });
          }
        });
        return true;
      }

      stopTranscriptSync();
      showSubtitle('', 'Dinleniyor...', true, 2500);
      sendResponse({ ok: true, usedTranscript: false, detectedLang: '', title: videoTitle });
      return false;
    }

    if (msg.type === 'yt-tr-status') {
      active = Boolean(msg.active);
      syncNativeCaptionsVisibility();
      if (!active) {
        stopTranscriptSync();
        if (pseudoFs) setPseudoFullscreen(false);
        hideOverlay();
      }
      updatePlayerBtnState();
      return false;
    }

    if (msg.type === 'yt-tr-config') {
      if (msg.mode) mode = msg.mode;
      if (msg.lang) currentLang = msg.lang;
      if (msg.target && msg.target !== targetLang) {
        targetLang = msg.target;
        for (const c of cues) { c.trans = ''; c.translating = false; }
        lastCueIdx = -1;
        lastSpokenIdx = -1;
        renderTranscriptPanelList();
      }
      if (typeof msg.dubbing === 'boolean') {
        dubCfg.enabled = msg.dubbing;
        if (!dubCfg.enabled) stopDubbing();
      }
      if (msg.style) styleCfg = { ...styleCfg, ...msg.style };
      applyStyle();
      updatePlayerBtnState();
      return false;
    }

    if (msg.type === 'yt-tr-info') {
      showSubtitle('', msg.text);
      return false;
    }

    if (msg.type === 'yt-tr-error') {
      showSubtitle('', msg.error || 'Çeviri hatası');
      return false;
    }

    if (msg.type === 'yt-tr-clear') {
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => {
        if (cues.length === 0) hideOverlay();
      }, 900);
      return false;
    }

    if (msg.type === 'yt-tr-subtitle' && msg.payload) {
      const ttl = Math.max(2400, Math.min(4800, String(msg.payload.trans || '').length * 65));
      showSubtitle(msg.payload.orig, msg.payload.trans, true, ttl);
      if (dubCfg.enabled && msg.payload.trans) {
        speakCue({ orig: msg.payload.orig, trans: msg.payload.trans, startSec: 0, endSec: 4 }, -999);
      }
      return false;
    }
  });
})();

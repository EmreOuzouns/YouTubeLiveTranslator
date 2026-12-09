const LANGUAGES = [
  { code: 'auto', name: 'Otomatik' },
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
  { code: 'zh', name: 'Çince' },
  { code: 'hi', name: 'Hintçe' },
  { code: 'nl', name: 'Hollandaca' },
  { code: 'pl', name: 'Lehçe' },
  { code: 'sv', name: 'İsveççe' },
  { code: 'uk', name: 'Ukraynaca' },
  { code: 'az', name: 'Azerice' },
];

const statusBadge = document.getElementById('statusBadge');
const langFlow = document.getElementById('langFlow');
const engineMode = document.getElementById('engineMode');
const srcLangInput = document.getElementById('srcLangInput');
const tgtLangInput = document.getElementById('tgtLangInput');
const srcLangList = document.getElementById('srcLangList');
const tgtLangList = document.getElementById('tgtLangList');
const fontFamily = document.getElementById('fontFamily');
const fontSize = document.getElementById('fontSize');
const fontSizeVal = document.getElementById('fontSizeVal');
const textColor = document.getElementById('textColor');
const position = document.getElementById('position');
const bgOpacity = document.getElementById('bgOpacity');
const bgOpacityVal = document.getElementById('bgOpacityVal');
const showOrig = document.getElementById('showOrig');
const dubEnabled = document.getElementById('dubEnabled');
const toggleBtn = document.getElementById('toggleBtn');

let running = false;
let srcLangCode = 'auto';
let tgtLangCode = 'tr';
let detectedLangCode = '';

function foldTr(s) {
  return String(s || '')
    .replace(/İ/g, 'i')
    .replace(/I/g, 'ı')
    .toLowerCase()
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ı/g, 'i')
    .replace(/ö/g, 'o')
    .replace(/ş/g, 's')
    .replace(/ü/g, 'u')
    .trim();
}

function langName(code) {
  const c = String(code || '').split('-')[0].toLowerCase();
  const hit = LANGUAGES.find((l) => l.code === c);
  return hit ? hit.name : (c ? c.toUpperCase() : 'Otomatik');
}

function resolveLangInput(text, allowAuto) {
  const raw = foldTr(text);
  if (!raw) return allowAuto ? 'auto' : 'tr';
  for (const l of LANGUAGES) {
    if (!allowAuto && l.code === 'auto') continue;
    if (foldTr(l.name) === raw || l.code === raw) return l.code;
  }
  for (const l of LANGUAGES) {
    if (!allowAuto && l.code === 'auto') continue;
    if (foldTr(l.name).startsWith(raw)) return l.code;
  }
  return null;
}

for (const l of LANGUAGES) {
  const o1 = document.createElement('option');
  o1.value = l.name;
  srcLangList.appendChild(o1);
  if (l.code !== 'auto') {
    const o2 = document.createElement('option');
    o2.value = l.name;
    tgtLangList.appendChild(o2);
  }
}

function renderLangFlow() {
  const srcLabel =
    srcLangCode === 'auto'
      ? (detectedLangCode ? `Videonun Dili: ${langName(detectedLangCode)}` : 'Videonun Dili: Otomatik')
      : `Videonun Dili: ${langName(srcLangCode)}`;
  langFlow.textContent = `${srcLabel} → Çevirisi: ${langName(tgtLangCode)}`;
}

function getStyleConfig() {
  return {
    fontFamily: fontFamily.value || 'modern',
    fontSize: Number(fontSize.value) || 24,
    textColor: textColor.value || '#ffffff',
    position: position.value || 'bottom',
    bgOpacity: Number(bgOpacity.value) / 100,
    showOrig: showOrig.checked,
  };
}

function renderBtn() {
  toggleBtn.textContent = running ? 'Durdur' : 'Başlat';
  toggleBtn.classList.toggle('stop', running);
}

async function checkHealth() {
  if (engineMode.value === 'local-gpu') {
    try {
      const r = await fetch('http://127.0.0.1:8095/api/health');
      const data = await r.json();
      if (data.sttReady && data.translateReady) {
        statusBadge.textContent = running ? 'Çalışıyor' : 'Hazır';
        statusBadge.className = 'badge ok';
      } else {
        statusBadge.textContent = data.loading ? 'Yükleniyor' : 'Bağlı';
        statusBadge.className = 'badge';
      }
    } catch {
      statusBadge.textContent = 'Sunucu kapalı';
      statusBadge.className = 'badge err';
    }
    return;
  }
  statusBadge.textContent = running ? 'Çalışıyor' : 'Hazır';
  statusBadge.className = 'badge ok';
}

function saveAndPushConfig() {
  const style = getStyleConfig();
  fontSizeVal.textContent = `${fontSize.value}px`;
  bgOpacityVal.textContent = `%${bgOpacity.value}`;
  renderLangFlow();
  chrome.storage.local.set({
    engineMode: engineMode.value,
    srcLang: srcLangCode,
    tgtLang: tgtLangCode,
    dubEnabled: dubEnabled.checked,
    ...style,
  });
  chrome.runtime.sendMessage({
    type: 'popup-config',
    mode: engineMode.value,
    lang: srcLangCode,
    target: tgtLangCode,
    dubbing: dubEnabled.checked,
    style,
  }).catch(() => {});
}

// Arama kutusuna tıklandığında tüm dillerin kolay seçilebilmesi için temizle
srcLangInput.addEventListener('focus', () => { srcLangInput.select(); });
tgtLangInput.addEventListener('focus', () => { tgtLangInput.select(); });

srcLangInput.addEventListener('input', () => {
  const code = resolveLangInput(srcLangInput.value, true);
  if (code) {
    srcLangCode = code;
    saveAndPushConfig();
  }
});
srcLangInput.addEventListener('change', () => {
  const code = resolveLangInput(srcLangInput.value, true);
  if (code) srcLangCode = code;
  srcLangInput.value = langName(srcLangCode);
  saveAndPushConfig();
});

tgtLangInput.addEventListener('input', () => {
  const code = resolveLangInput(tgtLangInput.value, false);
  if (code) {
    tgtLangCode = code;
    saveAndPushConfig();
  }
});
tgtLangInput.addEventListener('change', () => {
  const code = resolveLangInput(tgtLangInput.value, false);
  if (code) tgtLangCode = code;
  tgtLangInput.value = langName(tgtLangCode);
  saveAndPushConfig();
});

chrome.storage.local.get(
  ['engineMode', 'srcLang', 'tgtLang', 'detectedLang', 'fontFamily', 'fontSize', 'textColor', 'position', 'bgOpacity', 'showOrig', 'dubEnabled', 'v2SimpleStyleApplied'],
  (res) => {
    engineMode.value = res.engineMode || 'smart-auto';
    if (res.srcLang) srcLangCode = res.srcLang;
    if (res.tgtLang) tgtLangCode = res.tgtLang;
    if (res.detectedLang) detectedLangCode = res.detectedLang;
    srcLangInput.value = langName(srcLangCode);
    tgtLangInput.value = langName(tgtLangCode);
    if (res.fontFamily) fontFamily.value = res.fontFamily;
    if (res.fontSize) {
      fontSize.value = String(res.fontSize);
      fontSizeVal.textContent = `${res.fontSize}px`;
    }
    if (res.textColor) textColor.value = res.textColor;
    if (res.position) position.value = res.position;

    if (!res.v2SimpleStyleApplied) {
      bgOpacity.value = '0';
      bgOpacityVal.textContent = '%0';
      showOrig.checked = false;
      chrome.storage.local.set({ bgOpacity: 0, showOrig: false, v2SimpleStyleApplied: true });
    } else {
      if (typeof res.bgOpacity === 'number') {
        const pct = Math.round(res.bgOpacity * 100);
        bgOpacity.value = String(pct);
        bgOpacityVal.textContent = `%${pct}`;
      }
      if (typeof res.showOrig === 'boolean') showOrig.checked = res.showOrig;
    }
    if (typeof res.dubEnabled === 'boolean') dubEnabled.checked = res.dubEnabled;
    renderLangFlow();
    void checkHealth();
  }
);

chrome.runtime.sendMessage({ type: 'popup-state' }, (res) => {
  running = Boolean(res && res.isRunning);
  if (res && res.detectedLang) detectedLangCode = res.detectedLang;
  renderLangFlow();
  renderBtn();
  void checkHealth();
});

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === 'detected-lang' && msg.lang) {
    detectedLangCode = msg.lang;
    renderLangFlow();
  }
});

engineMode.addEventListener('change', () => {
  saveAndPushConfig();
  void checkHealth();
});
fontFamily.addEventListener('change', saveAndPushConfig);
fontSize.addEventListener('input', saveAndPushConfig);
textColor.addEventListener('change', saveAndPushConfig);
position.addEventListener('change', saveAndPushConfig);
bgOpacity.addEventListener('input', saveAndPushConfig);
showOrig.addEventListener('change', saveAndPushConfig);
dubEnabled.addEventListener('change', saveAndPushConfig);

toggleBtn.addEventListener('click', () => {
  if (running) {
    chrome.runtime.sendMessage({ type: 'popup-stop' }, () => {
      running = false;
      renderBtn();
      void checkHealth();
    });
  } else {
    chrome.runtime.sendMessage(
      {
        type: 'popup-start',
        mode: engineMode.value,
        lang: srcLangCode,
        target: tgtLangCode,
        dubbing: dubEnabled.checked,
        style: getStyleConfig(),
      },
      (res) => {
        if (res && res.ok) {
          running = true;
          renderBtn();
          void checkHealth();
        } else {
          statusBadge.textContent = (res && res.error) || 'Başlatılamadı';
          statusBadge.className = 'badge err';
        }
      }
    );
  }
});

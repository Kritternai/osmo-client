'use strict';

// ---- Theme toggle
(function () {
  const btn = document.getElementById('themeBtn');
  const KEY = 'osmo-client.theme';
  const light = matchMedia('(prefers-color-scheme: light)');
  const label = () => {
    const day = document.documentElement.dataset.theme === 'light';
    btn.title = day ? 'Switch to night mode' : 'Switch to day mode';
    btn.setAttribute('aria-label', btn.title);
  };
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem(KEY, next); } catch (e) {}
    label();
  });
  light.addEventListener('change', () => {
    let saved = null;
    try { saved = localStorage.getItem(KEY); } catch (e) {}
    if (saved) return;
    document.documentElement.dataset.theme = light.matches ? 'light' : 'dark';
    label();
  });
  label();
})();

// ---- Constants & State
const LOCALE = 'en-US';
const ICON = {
  photo: '<path d="M4 8h3l2-2.5h6L17 8h3v11H4z"/><circle cx="12" cy="13.5" r="3.5"/>',
  video: '<rect x="3" y="7" width="12" height="10" rx="2"/><path d="M15 11l6-3v8l-6-3z"/>',
  night: '<path d="M19.5 14.5A7.5 7.5 0 1 1 9.5 4.5a6 6 0 0 0 10 10z"/><path d="M17 3.5v3M15.5 5h3"/>',
  slow: '<path d="M4 17a8 8 0 1 1 16 0"/><path d="M12 17l-4.5-4.5"/><circle cx="12" cy="17" r="1"/>',
  lapse: '<path d="M6 3h12M6 21h12M8 3c0 6 8 6 8 9s-8 3-8 9M16 3c0 6-8 6-8 9s8 3 8 9"/>',
  hyper: '<path d="M3 12h8M8 7l5 5-5 5M14 7l5 5-5 5"/>',
};
const MODES = [
  { p: 0x05, name: 'Photo', icon: ICON.photo },
  { p: 0x01, name: 'Video', icon: ICON.video },
  { p: 0x28, name: 'Super Night', icon: ICON.night },
  { p: 0x00, name: 'Slow-mo', icon: ICON.slow },
  { p: 0x02, name: 'Timelapse', icon: ICON.lapse },
  { p: 0x0a, name: 'Hyperlapse', icon: ICON.hyper },
];
const FIELDS = [
  [0, 4, 'state (bits)', '#5eb1ff'], [4, 5, 'camera mode', '#bf5af2'], [5, 9, 'total MB', '#64d2ff'],
  [9, 13, 'free MB', '#30d158'], [13, 17, 'photos left', '#ffd60a'], [17, 21, 'seconds left', '#ff9f0a'],
  [29, 33, 'seconds recorded', '#ff453a'], [57, 58, 'capture mode', '#ff6482'],
];

const $ = id => document.getElementById(id);
const nf = new Intl.NumberFormat(LOCALE);
let S = null;
let busy = false;
let linkBusy = false;
let pendingMode = null;
let lastCommand = 0;
let prev = { rec: null, mode: null, photoBusy: false };
let tab = 'cam';
let userPickedTab = location.hash === '#usb';
let usbAutoChecked = location.hash === '#usb';

// ---- Helpers
const pad = n => String(n).padStart(2, '0');
function clock(s) {
  s = Math.max(0, s | 0);
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60;
  return (h ? h + ':' + pad(m) : pad(m)) + ':' + pad(s % 60);
}
function duration(s) {
  if (s == null) return '—';
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60);
  if (h) return `${h} h ${pad(m)} min`;
  return m ? `${m} min` : `${s} s`;
}
const gb = mb => (mb / 1024).toLocaleString(LOCALE, { maximumFractionDigits: mb < 10240 ? 1 : 0 }) + ' GB';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmtSize = b => b >= 1e9 ? (b / 1e9).toLocaleString(LOCALE, { maximumFractionDigits: 2 }) + ' GB'
  : b >= 1e6 ? Math.round(b / 1e6) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const fmtDur = s => s == null ? '' : Math.floor(s / 60) + ':' + pad(s % 60);
const fmtDay = d => new Date(d + 'T12:00:00').toLocaleDateString(LOCALE, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const ICON_DL = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 4v11M7 10l5 5 5-5M5 20h14"/></svg>';

function setHTML(el, html) {
  if (el.dataset.html !== html) {
    el.dataset.html = html;
    el.innerHTML = html;
  }
}

// ---- Activity log + Toast
const logEl = $('log');
function activity(text, kind = 'info') {
  if (logEl.querySelector('.empty')) logEl.innerHTML = '';
  const li = document.createElement('li');
  const now = new Date();
  li.innerHTML = `<time>${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}</time><span class="${kind}">${esc(text)}</span>`;
  logEl.prepend(li);
  while (logEl.children.length > 40) logEl.lastChild.remove();
}
let toastTimer;
function toast(text, err = false) {
  const t = $('toast');
  t.textContent = text;
  t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast' + (err ? ' err' : ''); }, 2600);
}

// ---- Capture Modes & Shutter
const modesEl = $('modes');
MODES.forEach((m, i) => {
  const b = document.createElement('button');
  b.className = 'mode';
  b.dataset.p = m.p;
  b.setAttribute('aria-pressed', 'false');
  b.setAttribute('aria-label', m.name);
  b.title = `${m.name} (key ${i + 1})`;
  b.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${m.icon}</svg><span>${m.name}</span><kbd>${i + 1}</kbd>`;
  b.onclick = () => setMode(m);
  modesEl.appendChild(b);
});

function nameModes() {
  MODES.forEach((m, i) => {
    m.name = (OPTS && OPTS.mode_names && OPTS.mode_names[m.p]) || m.name;
    const b = modesEl.children[i];
    if (b.querySelector('span').textContent === m.name) return;
    b.querySelector('span').textContent = m.name;
    b.setAttribute('aria-label', m.name);
    b.title = `${m.name} (key ${i + 1})`;
  });
}

async function command(path, label) {
  busy = true; lastCommand = Date.now(); render();
  try {
    const r = await (await fetch(path, { method: 'POST' })).json();
    lastCommand = Date.now();
    if (r.ok) activity(label, 'ok');
    else { activity(`${label}: ${r.error}`, 'err'); toast(`${label}: ${r.error}`, true); }
    return r;
  } catch (e) {
    activity(`${label}: the app did not respond`, 'err');
    return { ok: false };
  } finally {
    busy = false; render();
  }
}

const modeCode = m => m.p === 0x05 && OPTS && OPTS.capture_modes && !OPTS.capture_modes.includes(0x05)
  && OPTS.capture_modes.includes(0x17) ? 0x17 : m.p;

async function setMode(m) {
  const p = modeCode(m);
  if (!ready() || busy || S.capture_mode === p || isRecording() || !modeAvailable(p)) return;
  pendingMode = p; render();
  await command('/api/mode/' + p, `Mode → ${m.name}`);
  pendingMode = null; render();
}

async function shutter() {
  if (!ready() || busy) return;
  const st = S.record ? S.record.state : 'idle';
  if (st === 'stopping') return;
  if (st === 'recording' || st === 'starting') return command('/api/record/stop', 'Stop recording');
  if (S.photo_mode) {
    const r = await command('/api/photo', 'Photo');
    if (r.ok) { const f = $('flash'); f.classList.remove('go'); void f.offsetWidth; f.classList.add('go'); }
    return;
  }
  return command('/api/record/start', 'Record');
}
$('shutter').onclick = shutter;

document.addEventListener('keydown', e => {
  if (e.target.closest('input, textarea, select, summary') || e.ctrlKey || e.metaKey || e.altKey) return;
  if (tab !== 'cam' || !$('lightbox').hidden || !$('camPanel').hidden) return;
  if (e.code === 'Space') { e.preventDefault(); shutter(); }
  const n = parseInt(e.key, 10);
  if (n >= 1 && n <= MODES.length) setMode(MODES[n - 1]);
  if (pocketKey(e, true)) return;
  if (e.key.toLowerCase() === 'm' && !e.repeat) { toggleMirror(); return; }
  const tool = TOOL_KEYS[e.key.toLowerCase()];
  if (tool) toggleTool(tool);
});
document.addEventListener('keyup', e => pocketKey(e, false));
window.addEventListener('blur', () => { keysHeld.clear(); updateStick(); zoomHold(null); });

// ---- Osmo Pocket Gimbal & Zoom
const STICK = { up: [1, 0], down: [-1, 0], left: [0, -1], right: [0, 1] };
const KEY_DIRS = { ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right' };
const keysHeld = new Set(), padHeld = new Set();
let stickGain = 0.6, stickTimer = null, zoomDir = null, zoomTimer = null;
const isPocket = () => !!(S && S.pocket && ready());

function stickVector() {
  let tilt = 0, pan = 0;
  for (const d of [...keysHeld, ...padHeld]) { tilt += STICK[d][0]; pan += STICK[d][1]; }
  const side = mirrored(S && S.active && S.active.address) ? -1 : 1;
  return [Math.max(-1, Math.min(1, tilt)) * stickGain, Math.max(-1, Math.min(1, pan)) * stickGain * side];
}
function updateStick() {
  const [tilt, pan] = stickVector();
  const send = () => fetch('/api/gimbal/stick', { method: 'POST', body: JSON.stringify({ tilt, pan }) }).catch(() => {});
  clearInterval(stickTimer); stickTimer = null;
  send();
  if (tilt || pan) stickTimer = setInterval(send, 150);
  for (const b of document.querySelectorAll('.pad [data-dir]')) b.classList.toggle('held', keysHeld.has(b.dataset.dir) || padHeld.has(b.dataset.dir));
}
function zoomHold(dir) {
  if (dir === zoomDir) return;
  zoomDir = dir;
  clearInterval(zoomTimer); zoomTimer = null;
  const send = () => fetch('/api/zoom', { method: 'POST', body: JSON.stringify({ move: zoomDir || 'stop' }) }).catch(() => {});
  send();
  if (dir) zoomTimer = setInterval(send, 300);
  for (const b of document.querySelectorAll('[data-zoom]')) b.classList.toggle('held', b.dataset.zoom === dir);
}
function pocketKey(e, down) {
  if (!isPocket() || e.target.closest('input, textarea, select') || e.ctrlKey || e.metaKey || e.altKey) return false;
  const dir = KEY_DIRS[e.key];
  if (dir) {
    e.preventDefault();
    if (e.repeat) return true;
    stickGain = e.shiftKey ? 1 : 0.6;
    down ? keysHeld.add(dir) : keysHeld.delete(dir);
    updateStick();
    return true;
  }
  if (e.key === '+' || e.key === '=' || e.key === '-') {
    if (!e.repeat) zoomHold(down ? (e.key === '-' ? 'out' : 'in') : null);
    return true;
  }
  if (down && (e.key === 'c' || e.key === 'C') && !e.repeat) { gimbal('recenter'); return true; }
  return false;
}
async function gimbal(action, value) {
  const label = { recenter: 'Gimbal recentered', flip: 'Gimbal turned 180°' }[action] || `Gimbal ${action} → ${value}`;
  return postJSON('/api/gimbal', { action, value }, label);
}
for (const b of document.querySelectorAll('.pad [data-dir]')) {
  const press = e => { e.preventDefault(); b.setPointerCapture(e.pointerId); stickGain = e.shiftKey ? 1 : 0.6; padHeld.add(b.dataset.dir); updateStick(); };
  const release = () => { if (padHeld.delete(b.dataset.dir)) updateStick(); };
  b.addEventListener('pointerdown', press);
  b.addEventListener('pointerup', release);
  b.addEventListener('pointercancel', release);
  b.addEventListener('lostpointercapture', release);
}
for (const b of document.querySelectorAll('[data-g]')) b.onclick = () => gimbal(b.dataset.g);
$('gMode').onchange = e => { e.target.blur(); gimbal('mode', e.target.value); };
$('gSpeed').onchange = e => { e.target.blur(); gimbal('speed', e.target.value); };
for (const b of document.querySelectorAll('[data-zoom]')) {
  b.addEventListener('pointerdown', e => { e.preventDefault(); b.setPointerCapture(e.pointerId); zoomHold(b.dataset.zoom); });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) b.addEventListener(ev, () => zoomHold(null));
}
$('zoomStops').addEventListener('click', e => {
  const b = e.target.closest('[data-factor]');
  if (b) postJSON('/api/zoom', { factor: +b.dataset.factor }, `Zoom → ${b.dataset.factor}×`);
});
function renderPocket(s) {
  const pk = s && s.pocket, on = !!pk && ready();
  $('pocketCard').hidden = !pk;
  if (!pk) return;
  for (const b of $('pocketCard').querySelectorAll('button')) b.disabled = !on;
  $('gMode').disabled = $('gSpeed').disabled = !on;
  const g = pk.gimbal;
  $('gRead').textContent = (g ? `· pan ${g.pan.toFixed(0)}° · tilt ${g.tilt.toFixed(0)}°` : '')
    + (pk.facing === 'you' ? ' · facing you' : '')
    + (pk.selfie_flip == null ? '' : ` · Selfie Flip ${pk.selfie_flip ? 'on' : 'off'}`);
  if (g && g.mode && document.activeElement !== $('gMode') && $('gMode').value !== 'tilt_lock') $('gMode').value = g.mode;
  const stops = pk.zoom_stops || [];
  setHTML($('zoomStops'), stops.map(f => `<button data-factor="${f}" title="Zoom ${f}×">${f}×</button>`).join(''));
  for (const b of $('zoomStops').children) {
    b.disabled = !on;
    b.setAttribute('aria-pressed', String(pk.zoom != null && Math.abs(pk.zoom - +b.dataset.factor) < 0.15));
  }
  $('zoomRow').hidden = !stops.length;
  $('zoomNow').textContent = pk.zoom != null ? pk.zoom.toFixed(1) + '×' : '';
  const dlog2 = pk.model_id === 0x22 && s.image && s.image.color === 0x41;
  $('pocketNote').textContent = dlog2 ? 'Zoom unavailable in D-Log2: switch color profile to D-Log.'
    : 'Hold arrows (or arrow keys; Shift: faster) to move gimbal, C recenters.';
  if (!on) { if (keysHeld.size || padHeld.size) { keysHeld.clear(); padHeld.clear(); updateStick(); } zoomHold(null); }
}

// ---- Monitor.js Hooks
const viewer = $('view').parentElement;
Monitor.init(viewer, $('view'));
const MIRROR_KEY = 'osmo-client.mirror';
let mirrors = {};
try { mirrors = JSON.parse(localStorage.getItem(MIRROR_KEY)) || {}; } catch (e) { mirrors = {}; }
const mirrored = address => !!(address && mirrors[address]);
function applyMirror() {
  const on = mirrored(S && S.active && S.active.address);
  viewer.classList.toggle('mirrored', on);
  $('monMirror').setAttribute('aria-pressed', String(on));
}
function toggleMirror() {
  const address = S && S.active && S.active.address;
  if (!address) return;
  if (mirrors[address]) delete mirrors[address]; else mirrors[address] = true;
  try { localStorage.setItem(MIRROR_KEY, JSON.stringify(mirrors)); } catch (e) {}
  applyMirror();
  activity(mirrors[address] ? 'Picture mirrored locally' : 'Mirror off', 'info');
}
$('monMirror').onclick = toggleMirror;

const WB_LIGHTS = { 2800: 'Tungsten', 4000: 'Fluorescent', 5600: 'Daylight', 6500: 'Cloudy', 7500: 'Shade' };
const wbLabel = k => nf.format(k) + ' K' + (WB_LIGHTS[k] ? ' · ' + WB_LIGHTS[k] : '');
const TOOL_KEYS = { h: 'histogram', w: 'waveform', r: 'parade', v: 'vectorscope', f: 'falseColor', z: 'zebras', p: 'peaking', g: 'guides', l: 'lut' };
const GL_TOOLS = ['falseColor', 'zebras', 'peaking', 'lut'];

function toggleTool(tool) {
  if (GL_TOOLS.includes(tool) && !Monitor.glReady()) return;
  if (Monitor.toggle(tool) === 'no-lut') { showMonPanel(true); toast('Load a .cube LUT first (Settings → Load .cube…)'); }
}
for (const b of $('assists').querySelectorAll('[data-tool]')) b.onclick = () => toggleTool(b.dataset.tool);
function showMonPanel(open) {
  $('monPanel').hidden = !open;
  $('monMore').setAttribute('aria-expanded', String(open));
}
$('monMore').onclick = () => showMonPanel($('monPanel').hidden);
function toggleFullScreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else viewer.requestFullscreen().catch(() => toast('Full screen unavailable', true));
}
$('fullView').onclick = toggleFullScreen;
$('monStill').onclick = async () => {
  const url = await Monitor.still();
  if (!url) { toast('No picture to save yet', true); return; }
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  a.href = url; a.download = `still-${stamp}.png`;
  a.click();
  activity(`Still saved (${a.download})`, 'ok');
};
viewer.addEventListener('dblclick', toggleFullScreen);
const MON_SELECTS = { mZebra: ['zebraLevel', Number], mZebraStyle: ['zebraStyle', String], mPeak: ['peakLevel', String], mPeakColor: ['peakColor', String], mGrid: ['grid', String], mFrame: ['frame', String], mLutMode: ['lutMode', String] };
for (const [id, [key, type]] of Object.entries(MON_SELECTS)) $(id).onchange = e => Monitor.set(key, type(e.target.value));
$('mMask').onchange = e => Monitor.set('mask', e.target.checked);
$('mCenter').onchange = e => Monitor.set('center', e.target.checked);
$('mLutLoad').onclick = () => $('mLutFile').click();
$('mLutFile').onchange = async e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const problem = await Monitor.loadLut(file);
  if (problem && !Monitor.lutName()) toast(`LUT not loaded: ${problem}`, true);
  else activity(`LUT loaded: ${Monitor.lutName()}` + (problem ? ` (${problem})` : ''), 'ok');
};
$('mLutClear').onclick = () => Monitor.clearLut();
$('mScopesBack').onclick = () => Monitor.resetScopes();

function renderAssists() {
  const gl = Monitor.glReady();
  for (const b of $('assists').querySelectorAll('[data-tool]')) {
    const tool = b.dataset.tool;
    b.setAttribute('aria-pressed', String(!!Monitor.get(tool)));
    if (GL_TOOLS.includes(tool) && !gl) { b.disabled = true; b.title = 'Needs WebGL 2'; }
  }
  const lutButton = $('assists').querySelector('[data-tool=lut]');
  lutButton.classList.toggle('waiting', !!Monitor.get('lut') && !Monitor.lutActive());
  lutButton.textContent = Monitor.get('lut') && Monitor.lutName() ? `LUT · ${Monitor.lutName()}` : 'LUT';
  $('mLutName').textContent = Monitor.lutName() || 'None loaded';
  $('mLutName').title = Monitor.lutName() || '';
  $('mLutClear').disabled = !Monitor.lutName();
  for (const [id, [key]] of Object.entries(MON_SELECTS)) if (document.activeElement !== $(id)) $(id).value = String(Monitor.get(key));
  $('mMask').checked = !!Monitor.get('mask');
  $('mCenter').checked = !!Monitor.get('center');
  $('mScopesBack').disabled = !Monitor.movedScopes();
}
document.addEventListener('monitorchange', renderAssists);
renderAssists();

// ---- Connect / Disconnect
async function setLink(on) {
  if (linkBusy) return;
  const extra = (S && S.multiview) || { cameras: 0, recording: 0 };
  const recording = (isRecording() ? 1 : 0) + extra.recording;
  if (!on && recording && !confirm(`${recording > 1 ? `${recording} cameras are` : 'A camera is'} recording. Disconnect anyway?`)) return;
  linkBusy = true; render();
  try {
    await fetch('/api/link/' + (on ? 'on' : 'off'), { method: 'POST' });
    activity(on ? 'Connecting to camera' : 'Disconnected: camera released', 'info');
  } finally { linkBusy = false; render(); }
}
$('power').onclick = () => setLink(S && S.link === 'off');
$('veilBtn').onclick = () => (S && S.link === 'select') ? openCams() : setLink(true);
$('veilUsbBtn').onclick = () => setTab('usb');

// ---- Exposure / Format / Image
let OPTS = null;
let optsFor = null, optsLoading = false, optsAgain = false;
const optsKey = s => `${s.caps_version}:${s.capture_mode == null ? '' : s.capture_mode}:${s.active ? s.active.address : ''}`;
async function loadOptions() {
  if (optsLoading) { optsAgain = true; return; }
  optsLoading = true; optsAgain = false;
  let ok = true;
  try { OPTS = await (await fetch('/api/exposure/options', { cache: 'no-store' })).json(); } catch (e) { ok = false; }
  optsLoading = false;
  if (!ok) setTimeout(loadOptions, 1000);
  else if (optsAgain) loadOptions();
  else { nameModes(); render(); }
}
const isoLabel = o => o.value ? nf.format(o.value) : 'code ' + o.code;
const secs = label => label.endsWith('"') ? label : label + ' s';
const modeAvailable = p => !(OPTS && OPTS.capture_modes) || OPTS.capture_modes.includes(p);
const fpsFor = res => { const f = OPTS && OPTS.formats.find(([r]) => r === res); return f ? f[1] : []; };
function fillSelect(sel, items, key) {
  if (sel.dataset.key === key || document.activeElement === sel) return;
  sel.dataset.key = key;
  sel.innerHTML = '<option value="" hidden>—</option>' + items.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('');
}
const fpsLabel = c => { const o = OPTS && OPTS.fps.find(o => o.code === +c); return o ? o.value + ' fps' : 'code ' + c; };
function postJSON(path, body, label) {
  busy = true; lastCommand = Date.now(); render();
  return fetch(path, { method: 'POST', body: JSON.stringify(body) }).then(r => r.json()).then(r => {
    if (r.ok) activity(label, 'ok'); else { activity(`${label}: ${r.error}`, 'err'); toast(`${label}: ${r.error}`, true); }
    return r;
  }).catch(() => activity(`${label}: the app did not respond`, 'err')).finally(() => { busy = false; lastCommand = Date.now(); render(); });
}

$('vRes').onchange = e => {
  e.target.blur();
  const res = +e.target.value, set = S && S.settings, fpsList = fpsFor(res);
  if (!fpsList.length || !set) return;
  const rate = c => { const o = OPTS.fps.find(o => o.code === c); return o ? o.value : c; };
  const below = fpsList.filter(c => rate(c) <= rate(set.fps_code || 2));
  const fps = fpsList.includes(set.fps_code) ? set.fps_code : below.length ? below[below.length - 1] : fpsList[0];
  postJSON('/api/video-format', { res, fps }, `Resolution → ${OPTS.resolutions[res]} · ${fpsLabel(fps)}`);
};
$('vFps').onchange = e => {
  e.target.blur();
  const set = S && S.settings;
  if (set && set.resolution_code != null) postJSON('/api/video-format', { res: set.resolution_code, fps: +e.target.value }, `FPS → ${fpsLabel(e.target.value)}`);
};
$('vSlow').onchange = e => {
  e.target.blur();
  const [res, fps] = e.target.value.split(':').map(Number);
  const o = OPTS.slowmo.find(o => o.res === res && o.fps === fps);
  postJSON('/api/video-format', { res, fps }, `Slow motion → ${o ? o.label : e.target.value}`);
};
$('pFmt').onchange = e => {
  e.target.blur();
  const [size, ratio] = e.target.value.split(':').map(Number);
  const o = OPTS.photo_formats.find(o => o.size === size && o.ratio === ratio);
  postJSON('/api/photo-format', { size, ratio }, `Photo → ${o ? o.label : e.target.value}`);
};
$('eWb').onchange = e => {
  e.target.blur();
  const v = e.target.value;
  postJSON('/api/wb', v === 'auto' ? { mode: 'auto' } : { mode: 'manual', kelvin: +v },
    v === 'auto' ? 'White balance → Auto' : `White balance → ${nf.format(+v)} K`);
};
async function setExposure(mode) {
  if (!ready() || busy || !S.settings || S.settings.mode === mode) return;
  await command('/api/exposure/' + mode, mode === 'manual' ? 'Exposure → Manual' : 'Exposure → Auto');
}
$('eAuto').onclick = () => setExposure('auto');
$('eManual').onclick = () => setExposure('manual');
$('eIso').onchange = e => {
  const o = OPTS && OPTS.iso.find(o => String(o.code) === e.target.value);
  e.target.blur();
  if (o) command('/api/iso/' + o.code, `ISO → ${isoLabel(o)}`);
};
$('eShutter').onchange = e => {
  const o = OPTS && OPTS.shutter.find(o => String(o.raw) === e.target.value);
  e.target.blur();
  if (o) command('/api/shutter/' + o.raw, `Shutter → ${secs(o.label)}`);
};
$('eEv').onchange = e => {
  const o = OPTS && OPTS.ev.find(o => String(o.thirds) === e.target.value);
  e.target.blur();
  if (o) command('/api/ev/' + o.thirds, `EV → ${o.label}`);
};
const IMAGE = { iColor: ['color', 'Color'], iFov: ['fov', 'Field of view'], iEis: ['eis', 'Stabilization'], iSharp: ['sharpness', 'Sharpness'], iNr: ['denoise', 'Noise reduction'] };
for (const [id, [name, title]] of Object.entries(IMAGE)) $(id).onchange = e => {
  const sel = e.target, label = sel.options[sel.selectedIndex].textContent;
  sel.blur();
  postJSON('/api/image', { name, value: +sel.value }, `${title} → ${label}`);
};
$('lInterval').onchange = e => {
  const o = OPTS && OPTS.intervals.find(o => String(o.tenths) === e.target.value);
  e.target.blur();
  if (o) postJSON('/api/lapse', { interval: o.tenths }, `Timelapse interval → ${o.label}`);
};
$('lDuration').onchange = e => {
  const o = OPTS && OPTS.durations.find(o => String(o.seconds) === e.target.value);
  e.target.blur();
  if (o) postJSON('/api/lapse', { duration: o.seconds }, `Timelapse duration → ${o.label}`);
};
$('lSpeed').onchange = e => {
  const o = OPTS && OPTS.hyperlapse.find(o => String(o.ratio) === e.target.value);
  e.target.blur();
  if (o) postJSON('/api/lapse', { ratio: o.ratio }, `Hyperlapse speed → ${o.label}`);
};

const signed = v => v > 0 ? '+' + v : v < 0 ? '−' + -v : '0';
const evText = t => { const o = OPTS && OPTS.ev.find(o => o.thirds === t); return o ? o.label : signed(t) + '/3'; };
function showRow(id, on) {
  $(id).hidden = !on;
  const label = document.querySelector(`label[for="${id}"]`);
  if (label) label.hidden = !on;
}
function syncSelect(sel, value, label, disabled) {
  sel.disabled = disabled;
  if (document.activeElement === sel) return;
  const known = value != null && [...sel.options].some(o => o.value === String(value));
  if (known) sel.value = String(value);
  else { sel.options[0].textContent = label; sel.value = ''; }
}

// ---- Cameras Modal
let CAMS = null, camAutoOpened = false, camTimer = null, camPending = null, closeOnConnect = null;
const STAGES = {
  searching: 'Looking for the camera over Bluetooth…',
  connecting: 'Connecting over Bluetooth…',
  approve: 'Approve “OSMO” on the camera screen to link it.',
  credentials: 'Asking for its Wi-Fi details…',
  wifi: 'Joining the camera’s Wi-Fi…',
  datalink: 'Opening the link to the camera…',
  station: 'Asking the camera to join the network…',
  lan: 'Looking for the camera on the network…',
};
const POWER = { awake: 'on', asleep: 'asleep', unknown: 'nearby' };
function openCams() { $('camPanel').hidden = false; pollCams(); }
function closeCams() { $('camPanel').hidden = true; clearTimeout(camTimer); closeOnConnect = null; }
$('camBtn').onclick = openCams;
$('camClose').onclick = closeCams;
$('camPanel').addEventListener('click', e => { if (e.target === $('camPanel')) closeCams(); });
$('camScan').onclick = () => fetch('/api/cameras/scan', { method: 'POST' }).then(pollCams);
async function pollCams() {
  clearTimeout(camTimer);
  try { CAMS = await (await fetch('/api/cameras', { cache: 'no-store' })).json(); } catch (e) { CAMS = null; }
  if (CAMS) {
    const connecting = CAMS.link === 'connecting';
    if (camPending && (Date.now() > camPending.until || (connecting && CAMS.target === camPending.address))) camPending = null;
    if (closeOnConnect === 'clicked' && connecting) closeOnConnect = 'connecting';
    else if (closeOnConnect === 'connecting' && CAMS.link === 'on') { closeCams(); return; }
    else if (closeOnConnect === 'connecting' && !connecting) closeOnConnect = null;
  }
  renderCams();
  if (!$('camPanel').hidden) camTimer = setTimeout(pollCams, 1000);
}
const connectingTo = a => (CAMS && CAMS.target === a && CAMS.link === 'connecting') || (camPending && camPending.address === a);
const busyButtons = label => `<button class="btn primary busy" disabled><span class="spin"></span>${label}</button><button class="btn" data-cancel>Cancel</button>`;
const signal = r => r == null ? null : r >= -60 ? 'good signal' : r >= -75 ? 'fair signal' : 'weak signal';
function camLine(c) {
  const bits = [c.model || 'DJI Osmo'];
  if (c.connected) bits.push('connected');
  else if (c.active && CAMS.link === 'connecting') bits.push('connecting…');
  else if (c.seen) bits.push(POWER[c.power] || 'nearby');
  else bits.push('not found right now');
  return bits.join(' · ');
}
function renderCams() {
  if (!CAMS) return;
  $('camTested').textContent = `Tested with ${CAMS.tested_models.join(' and ')}.`;
  const st = CAMS.stage, stEl = $('camStage');
  stEl.hidden = !st || st === 'on';
  stEl.className = 'cam-stage' + (st === 'error' ? ' err' : '');
  stEl.textContent = st === 'error' ? 'Could not connect: ' + (CAMS.stage_error || 'error') + (CAMS.link === 'connecting' ? ' · retrying…' : '')
    : [STAGES[st], CAMS.stage_note].filter(Boolean).join('\n');
  const untested = c => c.tested ? '' : '<span class="tag-mini warn">untested</span>';
  setHTML($('camKnown'), CAMS.known.length ? CAMS.known.map(c => `
    <div class="cam-row${c.active ? ' active' : ''}">
      <div class="who"><b>${esc(c.name || c.address)}${untested(c)}</b><span>${esc(camLine(c))}</span></div>
      <div class="acts">${connectingTo(c.address) ? busyButtons('Connecting…') : c.connected ? '<span class="tag-mini ok">active</span>'
        : `<button class="btn primary" data-connect="${c.address}">Connect</button>`}
        ${connectingTo(c.address) ? '' : `<button class="btn" data-forget="${c.address}">Forget</button>`}</div>
      <div class="net">Wi-Fi: ${c.network ? `“${esc(c.network)}”` + (c.host ? ` at ${esc(c.host)}` : '') : 'the camera’s own'}
        <button data-net="${c.address}">Change</button></div>
    </div>`).join('') : '<div class="empty">No linked cameras yet.</div>');
  setHTML($('camNearby'), CAMS.nearby.length ? CAMS.nearby.map(c => `
    <div class="cam-row">
      <div class="who"><b>${esc(c.name || c.address)}${untested(c)}<span class="tag-mini">new</span></b>
        <span>${esc([c.model, POWER[c.power] || null, signal(c.rssi)].filter(Boolean).join(' · '))}</span></div>
      <div class="acts">${c.unsupported ? `<span class="tag-mini">${esc(c.unsupported)}</span>` : connectingTo(c.address) ? busyButtons('Linking…')
        : `<button class="btn primary" data-connect="${c.address}">Link</button>`}</div>
    </div>`).join('')
    : `<div class="empty">${CAMS.scanning ? 'Looking for DJI Osmo cameras nearby…' : 'No new cameras nearby.'}</div>`);
  $('camScanning').textContent = CAMS.scanning ? '· searching…' : '';
  $('camScan').disabled = CAMS.scanning || CAMS.link !== 'on';
}
let netFor = null;
function openNetwork(address) {
  const cam = CAMS && CAMS.known.find(k => k.address === address);
  if (!cam) return;
  netFor = address;
  $('netTitle').textContent = `Wi-Fi for ${cam.name || address}`;
  for (const r of document.getElementsByName('netMode')) r.checked = r.value === (cam.network ? 'shared' : 'own');
  $('netSsid').value = cam.network || CAMS.networks[0] || CAMS.home || '';
  $('netPass').value = '';
  showPassword(false);
  $('netList').innerHTML = [...new Set([...CAMS.networks, CAMS.home].filter(Boolean))].map(n => `<option value="${esc(n)}">`).join('');
  syncNetwork();
  $('camNet').hidden = false;
}
function syncNetwork() {
  const shared = document.querySelector('[name=netMode]:checked').value === 'shared';
  $('netFields').hidden = !shared;
  const saved = CAMS && CAMS.networks.includes($('netSsid').value.trim());
  $('netPass').placeholder = saved ? 'saved (type to change)' : '';
}
for (const r of document.getElementsByName('netMode')) r.onchange = syncNetwork;
function showPassword(on) {
  $('netPass').type = on ? 'text' : 'password';
  $('netPass').parentElement.classList.toggle('shown', on);
  $('netShow').setAttribute('aria-pressed', on);
}
$('netShow').onclick = () => showPassword($('netPass').type === 'password');
$('netSsid').oninput = syncNetwork;
$('netCancel').onclick = () => { $('camNet').hidden = true; netFor = null; };
$('netSave').onclick = async () => {
  const shared = document.querySelector('[name=netMode]:checked').value === 'shared';
  const body = { address: netFor, ssid: shared ? $('netSsid').value.trim() : null };
  if (shared && $('netPass').value) body.password = $('netPass').value;
  const r = await (await fetch('/api/cameras/network', { method: 'POST', body: JSON.stringify(body) })).json();
  if (!r.ok) { toast(r.error, true); return; }
  $('camNet').hidden = true; netFor = null;
  activity(shared ? `Camera will join “${body.ssid}”` : 'Camera will use its own Wi-Fi', 'info');
  pollCams();
};
$('camPanel').addEventListener('click', async e => {
  const c = e.target.closest('[data-connect]'), f = e.target.closest('[data-forget]'), x = e.target.closest('[data-cancel]'), n = e.target.closest('[data-net]');
  if (n) openNetwork(n.dataset.net);
  else if (c) {
    const address = c.dataset.connect;
    camPending = { address, until: Date.now() + 20000 };
    renderCams();
    const r = await (await fetch('/api/cameras/connect', { method: 'POST', body: JSON.stringify({ address }) })).json();
    if (!r.ok) { camPending = null; toast(r.error, true); }
    else { closeOnConnect = 'clicked'; activity('Connecting to camera…', 'info'); }
    pollCams();
  } else if (x) {
    camPending = null; closeOnConnect = null;
    await fetch('/api/link/off', { method: 'POST' });
    pollCams();
  } else if (f) {
    const cam = CAMS && CAMS.known.find(k => k.address === f.dataset.forget);
    if (!confirm(`Forget ${cam ? cam.name : 'this camera'}?`)) return;
    await fetch('/api/cameras/forget', { method: 'POST', body: JSON.stringify({ address: f.dataset.forget }) });
    pollCams();
  }
});

// ---- State & Main Render
const ready = () => S && S.link === 'on' && S.connected && S.fresh && !S.playback;
const isRecording = () => S && S.record && S.record.state !== 'idle';

function render() {
  const s = S;
  applyMirror();
  let tone = 'warn', text = 'Connecting…';
  const off = s && s.link === 'off';
  const select = s && s.link === 'select';
  const act = s && s.active;
  $('camName').textContent = act ? act.name : 'Choose a camera';
  $('camModel').textContent = act ? act.model + (act.tested ? '' : ' · untested') : '';
  if (select && !camAutoOpened && tab === 'cam' && usbAutoChecked) { camAutoOpened = true; openCams(); }
  const cam = s && s.camera;
  if (select) { tone = ''; text = 'No camera'; }
  else if (off) { tone = ''; text = 'Disconnected' + (cam ? (cam.power === 'asleep' ? ' · asleep' : cam.power === 'awake' ? ' · awake' : '') : ''); }
  else if (s && s.connected && s.fresh) {
    if (s.playback) { tone = 'warn'; text = 'In gallery'; }
    else if (isRecording()) { tone = 'rec'; text = 'Recording'; }
    else { tone = 'ok'; text = 'Connected'; }
  } else if (s && s.connected) text = 'Waiting…';
  else if (!s) { tone = ''; text = 'App stopped'; }
  $('conn').dataset.tone = tone; $('connText').textContent = text;

  let veil = null;
  if (!s) veil = ['App not responding', 'Start Osmo Client and reload.', false];
  else if (off) {
    const wifi = s.home ? ` Wi-Fi is on “${s.home}”.` : '';
    if (s.stage === 'error') veil = ['Could not connect', s.stage_error || 'error', false];
    else if (!cam) veil = ['Disconnected', 'Scanning Bluetooth… Or switch to USB Offload if connected by cable.' + wifi, true];
    else if (cam.power === 'asleep') veil = ['Camera asleep', 'Connecting wakes it up.' + wifi, false];
    else veil = ['Disconnected', 'Camera is awake and idle.' + wifi, false];
  } else if (select) veil = ['Choose a camera', 'Link a DJI Osmo camera over Bluetooth, or use USB Offload via cable.', false];
  else if (s.stage === 'approve') veil = ['Approve “OSMO” on camera', 'Confirm pairing on the camera screen.', true];
  else if (s.stage === 'error' && !s.connected) veil = ['Could not connect', s.stage_error || 'Retrying…', true];
  else if (!s.connected) veil = ['Connecting to ' + (act ? act.name : 'camera') + '…', [STAGES[s.stage] || 'Pairing…', s.stage_note].filter(Boolean).join('\n'), true];
  else if (s.media_state === 'listing') veil = ['Reading gallery…', 'Live view resumes shortly.', true];
  else if (s.downloads_active && s.playback) veil = [`Downloading ${plural(s.downloads_active, 'file')}…`, 'Live view pauses during fast transfers.', true];
  else if (s.media_mode) veil = ['Leaving gallery…', 'Live view resumes shortly.', true];
  else if (s.playback) veil = ['Camera in playback', 'Return to viewfinder on the camera.', false];
  else if (s.video_age == null) veil = ['Waiting for video…', 'Link up; awaiting first frame.', true];

  const stalled = !veil && !!s && s.connected && s.video_age > 2;
  viewer.classList.toggle('stalled', stalled);
  $('stall').hidden = !stalled;
  if (stalled) $('stallText').textContent = (s.recovery || 'waiting for picture…') + ` · ${Math.round(s.video_age)} s`;
  $('veil').hidden = !veil;
  renderPocket(s);
  Monitor.update(!veil, !!(s && s.image && s.image.log));
  if (veil) { $('veilTitle').textContent = veil[0]; $('veilText').textContent = veil[1]; $('veilSpin').hidden = !veil[2]; }
  $('veilBtn').hidden = !off && !select;
  $('veilBtn').textContent = select ? 'Choose a camera' : cam && cam.power === 'asleep' ? 'Wake & connect' : 'Connect';
  const pw = $('power');
  pw.hidden = !s || select;
  pw.dataset.on = String(!off);
  pw.disabled = linkBusy;
  $('powerText').textContent = off ? 'Connect' : 'Disconnect';
  const storage = s && s.storage;
  if (storage) {
    $('storageChip').hidden = false; $('storageChipText').textContent = gb(storage.free_mb);
  } else $('storageChip').hidden = true;
  const bat = s && s.battery;
  if (bat) {
    $('battChip').hidden = false; $('battChipText').textContent = bat.percent + '%';
    $('battFill').setAttribute('width', (13 * bat.percent / 100).toFixed(1));
  } else $('battChip').hidden = true;
  if (tab === 'gal') $('galRefresh').disabled = (M && M.state === 'listing') || !(s && s.link === 'on' && s.connected);
  if (tab !== 'cam') return;

  const rec = s && s.fresh && s.record;
  const recTag = $('recTag');
  if (rec && rec.state === 'recording') {
    recTag.className = 'tag rec num'; recTag.innerHTML = `<span class="dot"></span>REC ${clock(rec.elapsed)}`; recTag.hidden = false;
  } else if (rec && (rec.state === 'starting' || rec.state === 'stopping' || rec.storing || rec.photo_busy)) {
    recTag.className = 'tag busy';
    recTag.textContent = rec.state === 'starting' ? 'Starting…' : rec.photo_busy ? 'Shooting…' : 'Saving…';
    recTag.hidden = false;
  } else recTag.hidden = true;

  $('modeTag').hidden = !(s && s.capture_mode_name);
  if (s && s.capture_mode_name) $('modeTag').textContent = s.capture_mode_name;
  $('qualityTag').hidden = !(storage && storage.quality);
  if (storage && storage.quality) $('qualityTag').textContent = '≈ ' + storage.quality;

  if (s && optsKey(s) !== optsFor) { optsFor = optsKey(s); loadOptions(); }
  for (const b of modesEl.children) {
    const p = modeCode(MODES.find(m => m.p === +b.dataset.p));
    b.hidden = !modeAvailable(p);
    b.setAttribute('aria-pressed', String(!!s && s.capture_mode === p && pendingMode == null));
    b.classList.toggle('pending', pendingMode === p);
    b.disabled = !ready() || busy || isRecording();
  }

  const sh = $('shutter'), st = rec ? rec.state : 'idle';
  let kind = s && s.photo_mode ? 'photo' : 'video';
  if (st === 'recording' || st === 'starting') kind = 'stop';
  sh.dataset.kind = st === 'stopping' ? 'wait' : kind;
  sh.disabled = !ready() || busy || st === 'stopping';

  if (storage && s.photo_mode) { $('remainBig').textContent = nf.format(storage.shots_left); $('remainSmall').textContent = 'photos left'; }
  else if (storage && storage.time_left) { $('remainBig').textContent = duration(storage.time_left); $('remainSmall').textContent = 'video left'; }
  else { $('remainBig').textContent = '—'; $('remainSmall').textContent = 'remaining'; }
  $('timer').textContent = clock(rec && st !== 'idle' ? rec.elapsed : 0);
  $('timerSmall').textContent = st === 'recording' ? 'recording' : 'recorded';

  $('cMode').textContent = (s && s.capture_mode_name) || '—';
  $('cQuality').innerHTML = storage && storage.quality ? `${esc(storage.quality)} <small>est.</small>` : '—';
  $('cBitrate').textContent = storage && storage.bitrate ? `≈ ${storage.bitrate} Mbps` : '—';
  const ex = s && s.exposure, set = s && s.settings, manual = !!set && set.mode === 'manual', auto = !!set && set.mode === 'auto';
  $('cIso').textContent = ex && ex.iso ? nf.format(ex.iso) : manual && set.iso ? nf.format(set.iso) : auto ? 'Auto' : '—';
  $('cShutter').textContent = ex && ex.shutter ? secs(ex.shutter) : manual && set.shutter ? secs(set.shutter) : auto ? 'Auto' : '—';
  $('expoNote').hidden = !(s && s.connected && s.fresh && !ex && !set);

  const canExpo = ready() && !busy && !!set;
  $('eAuto').setAttribute('aria-pressed', String(auto));
  $('eManual').setAttribute('aria-pressed', String(manual));
  $('eAuto').disabled = $('eManual').disabled = !canExpo;
  if (OPTS) {
    fillSelect($('eIso'), OPTS.iso.map(o => [o.code, isoLabel(o)]), 'iso' + OPTS.key);
    fillSelect($('eShutter'), OPTS.shutter.map(o => [o.raw, secs(o.label)]), 'shutter' + OPTS.key);
    fillSelect($('eWb'), [['auto', 'Auto'], ...OPTS.wb_kelvin.map(k => [k, wbLabel(k)])], 'wb' + OPTS.key);
  }
  syncSelect($('eIso'), manual ? set.iso_code : null, manual ? (set.iso ? nf.format(set.iso) : `code ${set.iso_code}`) : auto ? 'Auto' : '—', !canExpo || !manual || !OPTS || !OPTS.iso.length);
  syncSelect($('eShutter'), manual ? set.shutter_raw : null, manual ? (set.shutter ? secs(set.shutter) : '—') : auto ? 'Auto' : '—', !canExpo || !manual || !OPTS);
  $('eNote').textContent = !set ? (s && s.connected ? "Reading exposure…" : 'Not connected.') : manual ? `Manual in ${s.capture_mode_name || 'mode'}.` : 'Auto picks ISO and shutter.';
  syncSelect($('eWb'), set && set.wb === 'auto' ? 'auto' : set && set.wb === 'manual' ? set.wb_kelvin : null, set && set.wb ? (set.wb === 'auto' ? 'Auto' : set.wb_kelvin ? wbLabel(set.wb_kelvin) : set.wb) : '—', !ready() || busy || !set || !OPTS);
  $('wbNote').hidden = !(set && set.wb === 'manual');
  const evNow = ex && ex.ev != null ? ex.ev : null;
  if (OPTS) fillSelect($('eEv'), OPTS.ev.map(o => [o.thirds, o.label]), 'ev' + OPTS.key);
  syncSelect($('eEv'), evNow, evNow != null ? evText(evNow) : '—', !canExpo || !auto || !OPTS || evNow == null);
  const meter = ex && ex.meter != null ? Math.max(-9, Math.min(9, ex.meter)) : null;
  $('eMeter').hidden = meter == null;
  if (meter != null) {
    $('eNeedle').style.left = (50 + meter / 9 * 50) + '%';
    $('eMeter').classList.toggle('off', Math.abs(meter) >= 3);
  }

  const mode = s && s.capture_mode, isSlow = mode === 0x00, isPhoto = !!(s && s.photo_mode);
  const hasFormats = !!(OPTS && mode != null && OPTS.formats.length);
  const fmtLock = !ready() || busy || !set || isRecording() || !OPTS;
  $('fmtVideo').hidden = isSlow || isPhoto || !hasFormats;
  $('fmtSlow').hidden = !isSlow;
  $('fmtPhoto').hidden = !isPhoto;
  if (hasFormats) {
    const resNow = set && set.resolution_code;
    fillSelect($('vRes'), OPTS.formats.map(([r]) => [r, OPTS.resolutions[r]]), 'res' + OPTS.key);
    fillSelect($('vFps'), fpsFor(resNow).map(c => [c, fpsLabel(c)]), 'fps' + OPTS.key + ':' + resNow);
    syncSelect($('vRes'), resNow, (set && set.resolution) || (storage && storage.quality) || '—', fmtLock);
    syncSelect($('vFps'), set && set.fps_code, set && set.fps ? set.fps + ' fps' : '—', fmtLock);
  }
  if (isSlow && OPTS) {
    fillSelect($('vSlow'), OPTS.slowmo.map(o => [o.res + ':' + o.fps, o.label]), 'slow' + OPTS.key);
    syncSelect($('vSlow'), set && set.resolution_code != null ? set.resolution_code + ':' + set.fps_code : null, (storage && storage.quality) || '—', fmtLock);
  }
  if (isPhoto && OPTS) {
    fillSelect($('pFmt'), OPTS.photo_formats.map(o => [o.size + ':' + o.ratio, o.label]), 'photo' + OPTS.key);
    syncSelect($('pFmt'), set && set.photo_size_code != null ? set.photo_size_code + ':' + set.photo_ratio_code : null, (set && set.photo) || (storage && storage.quality) || '—', fmtLock);
  }
  const isLapse = mode === 0x02, isHyper = mode === 0x0A, lapse = s && s.lapse;
  const rowInterval = !!(OPTS && isLapse && OPTS.intervals.length), rowDuration = !!(OPTS && isLapse && OPTS.durations.length), rowSpeed = !!(OPTS && isHyper && OPTS.hyperlapse.length);
  $('fmtLapse').hidden = !(rowInterval || rowDuration || rowSpeed);
  showRow('lInterval', rowInterval); showRow('lDuration', rowDuration); showRow('lSpeed', rowSpeed);
  if (rowInterval) { fillSelect($('lInterval'), OPTS.intervals.map(o => [o.tenths, o.label]), 'li' + OPTS.key); syncSelect($('lInterval'), lapse && lapse.interval, '—', fmtLock); }
  if (rowDuration) { fillSelect($('lDuration'), OPTS.durations.map(o => [o.seconds, o.label]), 'ld' + OPTS.key); syncSelect($('lDuration'), lapse ? lapse.duration : null, '—', fmtLock); }
  if (rowSpeed) { fillSelect($('lSpeed'), OPTS.hyperlapse.map(o => [o.ratio, o.label]), 'ls' + OPTS.key); syncSelect($('lSpeed'), lapse ? lapse.ratio : null, '—', fmtLock); }
  $('vNote').textContent = isPhoto ? 'Photo size and aspect ratio.' : isSlow ? '120 fps = 4×, 240 fps = 8×.' : hasFormats ? 'Changing format pauses live view briefly.' : '—';

  const img = s && s.image;
  const imgRows = OPTS ? {
    iColor: [OPTS.color_modes.map(o => [o.code, o.label]), img && img.color],
    iFov: [OPTS.fov.map(o => [o.code, o.label]), set && set.fov],
    iEis: [OPTS.eis.map(o => [o.code, o.label]), set && set.eis],
    iSharp: [OPTS.sharpness.map(v => [v, signed(v)]), img && img.sharpness],
    iNr: [OPTS.denoise.map(v => [v, signed(v)]), img && img.denoise],
  } : {};
  let anyImage = false;
  for (const id of Object.keys(IMAGE)) {
    const [items, value] = imgRows[id] || [[], null];
    const show = items.length > 1;
    showRow(id, show);
    if (!show) continue;
    anyImage = true;
    fillSelect($(id), items, id + OPTS.key);
    const current = items.find(([v]) => v === value);
    syncSelect($(id), value, current ? current[1] : '—', fmtLock);
  }
  $('imgCard').hidden = !anyImage;
  const logProfile = img && OPTS && OPTS.color_modes.some(o => o.code === img.color && /log/i.test(o.label));
  $('iNote').textContent = logProfile ? 'Log profile: apply a LUT or grade in post.' : 'Settings offered in this capture mode.';
  const expoTag = $('expoTag');
  expoTag.hidden = !(manual && s.fresh);
  if (manual) expoTag.textContent = `M · ISO ${set.iso ? nf.format(set.iso) : '?'}` + (set.shutter ? ` · ${set.shutter}` : '');

  if (storage) {
    const usedPct = storage.total_mb ? 100 * (1 - storage.free_mb / storage.total_mb) : 0;
    $('sFree').textContent = gb(storage.free_mb) + ' free';
    $('sTotal').textContent = 'of ' + gb(storage.total_mb);
    const bar = $('sBar'); bar.className = 'bar' + (usedPct > 90 ? ' low' : usedPct > 75 ? ' warn' : '');
    bar.firstElementChild.style.width = usedPct.toFixed(1) + '%';
    $('sTime').textContent = storage.time_left ? duration(storage.time_left) : '—';
    $('sShots').textContent = storage.shots_left ? nf.format(storage.shots_left) : '—';
  }
  const stores = (s && s.stores) || {};
  for (const [key, id] of [['internal', 'sInt'], ['sd', 'sSd']]) {
    const st2 = stores[key];
    $(id).hidden = $(id + 'L').hidden = !st2;
    if (st2) $(id).textContent = `${gb(st2.free_mb)} free of ${gb(st2.total_mb)}`;
  }

  if (bat) {
    $('bPct').textContent = bat.percent + ' %';
    $('bState').textContent = bat.temp >= 60 ? 'high temp' : bat.current < -20 ? `discharging · ${-bat.current} mA` : bat.current > 20 ? `charging · ${bat.current} mA` : '';
    const bb = $('bBar'); bb.className = 'bar ' + (bat.percent <= 15 ? 'low' : bat.percent <= 30 ? 'warn' : 'ok');
    bb.firstElementChild.style.width = bat.percent + '%';
    $('bVolt').textContent = (bat.voltage / 1000).toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' V';
    $('bTemp').textContent = bat.temp.toLocaleString(LOCALE, { maximumFractionDigits: 1 }) + ' °C';
  }

  renderHex(s ? s.raw_status : '');
}

function track(s) {
  if (!s || !s.fresh || !s.record) return;
  const st = s.record.state, ours = Date.now() - lastCommand < 4000;
  if (prev.rec != null) {
    if (prev.rec === 'idle' && st !== 'idle' && !ours) activity('Recording started on camera', 'info');
    if (prev.rec !== 'idle' && st === 'idle') activity('Recording saved', 'info');
    if (prev.photoBusy && !s.record.photo_busy && prev.rec === 'idle') activity('Photo saved', 'info');
    if (s.capture_mode !== prev.mode && !ours) activity(`Mode changed: ${s.capture_mode_name}`, 'info');
  }
  prev = { rec: st, mode: s.capture_mode, photoBusy: s.record.photo_busy };
}

// ---- Technical details
const hexEl = $('hexgrid');
for (let i = 0; i < 60; i++) hexEl.appendChild(document.createElement('span'));
$('legend').innerHTML = FIELDS.map(f => `<span><i style="background:${f[3]}"></i>${f[2]}</span>`).join('');
function renderHex(hex) {
  if (!$('tech').open) return;
  for (let i = 0; i < 60; i++) {
    const cell = hexEl.children[i], f = FIELDS.find(x => i >= x[0] && i < x[1]);
    cell.textContent = hex ? hex.substr(i * 2, 2) : '··';
    cell.className = f ? 'f' : '';
    cell.style.boxShadow = f ? `inset 0 -2px 0 ${f[3]}` : '';
  }
}
let topicPrev = {};
async function pollTopics() {
  if ($('tech').open) {
    try {
      const t = await (await fetch('/api/topics', { cache: 'no-store' })).json();
      const names = Object.keys(t);
      $('topicCount').textContent = names.length ? `· ${names.length}` : '';
      $('topics').innerHTML = names.length ? names.map(n => {
        const d = t[n].data, old = topicPrev[n] || d;
        let html = '';
        for (let i = 0; i < d.length; i += 2) {
          const b = d.substr(i, 2);
          html += b !== old.substr(i, 2) ? `<b>${b}</b>` : b;
        }
        return `<tr><td>${esc(n)}<code>${html}</code></td><td class="num">${t[n].count}</td></tr>`;
      }).join('') : '<tr><td style="color:var(--faint)">No topics published.</td></tr>';
      topicPrev = Object.fromEntries(names.map(n => [n, t[n].data]));
    } catch (e) {}
  }
  setTimeout(pollTopics, 1000);
}
$('tech').addEventListener('toggle', () => render());

// ---- Live View & Tabs
const view = $('view');
view.onerror = () => setTimeout(() => { if (tab === 'cam') view.src = '/stream?' + Date.now(); }, 1000);
view.src = '/stream';

function setTab(t, manual = true) {
  if (manual) userPickedTab = true;
  tab = t;
  if (t === 'usb') history.replaceState(null, '', '#usb');
  else if (location.hash === '#usb') history.replaceState(null, '', location.pathname + location.search);
  $('tabCam').setAttribute('aria-selected', String(t === 'cam'));
  $('tabGal').setAttribute('aria-selected', String(t === 'gal'));
  $('tabUsb').setAttribute('aria-selected', String(t === 'usb'));
  $('tabMv').setAttribute('aria-selected', String(t === 'mv'));
  $('camView').hidden = t !== 'cam';
  $('gallery').hidden = t !== 'gal';
  $('usb').hidden = t !== 'usb';
  $('multiview').hidden = t !== 'mv';
  fetch('/api/media/mode/' + (t === 'gal' ? 'on' : 'off'), { method: 'POST' }).catch(() => {});
  if (t === 'mv') { view.removeAttribute('src'); pollMultiview(); return; }
  mvShown.clear(); $('mvGrid').innerHTML = '';
  if (t === 'gal') {
    view.removeAttribute('src');
    loadMedia().then(() => { if (!M || (!M.updated && M.state !== 'listing')) refreshMedia(); });
    pollDownloads();
  } else if (t === 'usb') {
    view.removeAttribute('src');
    scanUsbVolumes();
    pollUsbImports();
    scheduleUsbVolWatch();
  } else {
    clearTimeout(usbVolTimer);
    view.src = '/stream?' + Date.now();
  }
}
setInterval(() => { if (tab === 'gal') fetch('/api/media/mode/on', { method: 'POST' }).catch(() => {}); }, 10000);
window.addEventListener('pagehide', () => { if (tab === 'gal') navigator.sendBeacon('/api/media/mode/off'); });
$('tabCam').onclick = () => setTab('cam');
$('tabGal').onclick = () => setTab('gal');
$('tabUsb').onclick = () => setTab('usb');
$('tabMv').onclick = () => setTab('mv');

// ---- Multiview
let MV = null, mvTimer = null;
const mvShown = new Map();
async function pollMultiview() {
  clearTimeout(mvTimer);
  if (tab !== 'mv') return;
  try { MV = await (await fetch('/api/multiview', { cache: 'no-store' })).json(); } catch (e) { MV = null; }
  renderMultiview();
  mvTimer = setTimeout(pollMultiview, 1000);
}
function mvTile(id, src) {
  let el = mvShown.get(id);
  if (!el) {
    el = document.createElement('div');
    el.className = 'mv-tile';
    el.innerHTML = `<div class="pic"><img alt="" src="${src}"><div class="msg" hidden></div></div><div class="head"></div>`;
    el.querySelector('img').onerror = e => setTimeout(() => { if (mvShown.get(id) === el) e.target.src = src + '?' + Date.now(); }, 1500);
    mvShown.set(id, el);
  }
  return el;
}
function mvModeMenu(address, code, modes, enabled) {
  if (!modes || !modes.length) return '';
  const list = modes.some(m => m.code === code) || code == null ? modes : modes.concat([{ code, name: `0x${code.toString(16)}` }]);
  return `<select class="mv-mode" data-mv-mode="${esc(address)}"${enabled && code != null ? '' : ' disabled'}>`
    + (code == null ? '<option value="">Mode…</option>' : '')
    + list.map(m => `<option value="${m.code}"${m.code === code ? ' selected' : ''}>${esc(m.name)}</option>`).join('') + '</select>';
}
function renderMultiview() {
  const grid = $('mvGrid'), wanted = [];
  const act = S && S.active;
  if (act) {
    const el = mvTile('main', '/stream?mv');
    el.classList.toggle('mirrored', mirrored(act.address));
    const live = S.link === 'on' && S.connected && S.video_age != null && S.video_age <= 2;
    const rec = S.fresh && S.record && S.record.state === 'recording';
    el.classList.toggle('rec', !!rec);
    el.querySelector('.msg').hidden = live;
    el.querySelector('.msg').textContent = S.link === 'off' ? 'Disconnected' : S.link === 'on' ? 'Waiting for picture…' : S.stage_note || STAGES[S.stage] || 'Connecting…';
    setHTML(el.querySelector('.head'), `<b>${esc(act.name)}</b><span>active</span><span class="spacer"></span>`
      + (rec ? `<span class="rec-dot num">● ${clock(S.record.elapsed)}</span>` : mvModeMenu(act.address, S.fresh ? S.capture_mode : null, MV && MV.active_modes, S.link === 'on' && S.connected))
      + (S.battery ? `<span class="num">${S.battery.percent} %</span>` : '')
      + `<button class="btn" data-mv-rec="${esc(act.address)}" data-on="${rec ? 0 : 1}"${S.link === 'on' && S.connected ? '' : ' disabled'}>${rec ? 'Stop' : 'Record'}</button>`);
    wanted.push(el);
  }
  for (const t of (MV && MV.tiles) || []) {
    const el = mvTile(t.address, `/stream/tile/${encodeURIComponent(t.address)}`);
    el.classList.toggle('mirrored', mirrored(t.address));
    const rec = t.record && t.record.state === 'recording';
    el.classList.toggle('rec', !!rec);
    const live = t.state === 'live' && t.video_age != null && t.video_age <= 2;
    el.querySelector('.msg').hidden = live;
    el.querySelector('.msg').textContent = t.state === 'error' ? 'Error: ' + (t.error || '') : t.note || STAGES[t.stage] || 'Connecting…';
    setHTML(el.querySelector('.head'), `<b>${esc(t.name)}</b><span>${esc(t.host || '')}</span><span class="spacer"></span>`
      + (rec ? `<span class="rec-dot num">● ${clock(t.record.elapsed)}</span>` : mvModeMenu(t.address, t.mode_code, t.modes, t.state === 'live'))
      + (t.battery != null ? `<span class="num">${t.battery} %</span>` : '')
      + `<button class="btn" data-mv-rec="${esc(t.address)}" data-on="${rec ? 0 : 1}"${t.state === 'live' ? '' : ' disabled'}>${rec ? 'Stop' : 'Record'}</button>`
      + `<button class="btn" data-mv-remove="${esc(t.address)}">Remove</button>`);
    wanted.push(el);
  }
  for (const [id, el] of mvShown) if (!wanted.includes(el)) { el.remove(); mvShown.delete(id); }
  wanted.forEach((el, i) => { if (grid.children[i] !== el) grid.insertBefore(el, grid.children[i] || null); });
  const cands = (MV && MV.candidates) || [], full = MV && MV.tiles.length >= MV.max;
  setHTML($('mvPick'), cands.length ? cands.map(c => `<option value="${esc(c.address)}">${esc(c.name)}${c.network ? '' : ' (no shared Wi-Fi)'}</option>`).join('') : '<option value="">No other linked cameras</option>');
  $('mvAdd').disabled = !cands.length || full;
  $('mvInfo').textContent = wanted.length ? plural(wanted.length, 'camera') : 'No cameras';
}
$('mvAdd').onclick = async () => {
  const address = $('mvPick').value;
  if (!address) return;
  const r = await (await fetch('/api/multiview/add', { method: 'POST', body: JSON.stringify({ address }) })).json();
  if (!r.ok) toast(r.error, true);
  pollMultiview();
};
$('mvGrid').addEventListener('change', async e => {
  const sel = e.target.closest('[data-mv-mode]');
  if (!sel || sel.value === '') return;
  sel.disabled = true;
  const r = await (await fetch('/api/multiview/mode', { method: 'POST', body: JSON.stringify({ address: sel.dataset.mvMode, mode: +sel.value }) })).json();
  if (!r.ok) toast(`Mode: ${r.error}`, true);
  sel.closest('.head').dataset.html = '';
  pollMultiview();
});
$('mvGrid').addEventListener('click', async e => {
  const rec = e.target.closest('[data-mv-rec]'), rm = e.target.closest('[data-mv-remove]');
  if (rec) {
    const start = rec.dataset.on === '1';
    const r = await (await fetch('/api/multiview/record', { method: 'POST', body: JSON.stringify({ address: rec.dataset.mvRec, start }) })).json();
    if (!r.ok) toast(`${start ? 'Record' : 'Stop'}: ${r.error}`, true);
  } else if (rm) {
    await fetch('/api/multiview/remove', { method: 'POST', body: JSON.stringify({ address: rm.dataset.mvRemove }) });
  }
  pollMultiview();
});
async function recordAll(start) {
  const r = await (await fetch('/api/multiview/record', { method: 'POST', body: JSON.stringify({ start }) })).json();
  if (!r.results) toast(r.error || 'No camera answered', true);
  pollMultiview();
}
$('mvRecord').onclick = () => recordAll(true);
$('mvStop').onclick = () => recordAll(false);

// ---- Wi-Fi Gallery
let M = null, DL = [], galFilter = 'all', galSearch = '', galSort = 'newest', galBuiltFor = null;
const selected = new Set();
const keyOf = f => f.storage + ':' + f.path;
const byKey = new Map();

function thumbRetry(img) {
  const n = +(img.dataset.n || 0);
  if (n >= 6 || (M && M.note)) return;
  img.dataset.n = n + 1;
  setTimeout(() => { img.src = img.src.replace(/&r=\d+$/, '') + '&r=' + Date.now(); }, 2500 * (n + 1));
}
window.thumbRetry = thumbRetry;

$('galOwnWifi').onclick = async () => {
  const address = S && S.active && S.active.address;
  if (!address) return;
  const r = await (await fetch('/api/cameras/network', { method: 'POST', body: JSON.stringify({ address, ssid: null }) })).json();
  if (!r.ok) { toast(r.error, true); return; }
  if (M) M.note = null;
  renderGallery();
};

async function loadMedia() {
  try { M = await (await fetch('/api/media', { cache: 'no-store' })).json(); } catch (e) { return; }
  for (const f of M.files) byKey.set(keyOf(f), f);
  renderGallery();
  if (M.state === 'listing') setTimeout(loadMedia, 700);
}
async function refreshMedia() {
  if (M && M.state === 'listing') return;
  try {
    const r = await (await fetch('/api/media/refresh', { method: 'POST' })).json();
    if (!r.ok) { toast('Gallery: ' + r.error, true); return; }
  } catch (e) { return; }
  if (M) M.state = 'listing';
  renderGallery();
  setTimeout(loadMedia, 500);
}

function visibleFiles() {
  if (!M) return [];
  const q = galSearch.trim().toLowerCase();
  const list = M.files.filter(f =>
    (galFilter === 'all' || f.type === galFilter || (galFilter === 'star' && f.starred))
    && (!q || f.name.toLowerCase().includes(q) || (f.res || '').toLowerCase().includes(q))
  );
  if (galSort === 'oldest') list.sort((a, b) => (a.stamp || '').localeCompare(b.stamp || ''));
  else if (galSort === 'largest') list.sort((a, b) => b.size - a.size);
  else list.sort((a, b) => (b.stamp || '').localeCompare(a.stamp || ''));
  return list;
}
function isOnPC(f) { return f.downloaded || DL.some(d => d.path === f.path && d.state === 'done'); }

function renderGallery() {
  const files = visibleFiles(), listing = M && M.state === 'listing';
  const total = M ? M.files.reduce((a, f) => a + f.size, 0) : 0;
  const videos = M ? M.files.filter(f => f.type === 'video').length : 0;
  $('galInfo').textContent = !M ? '—' : listing && !M.files.length ? 'Reading gallery…'
    : `${plural(M.files.length, 'file')} · ${plural(videos, 'video')} · ${plural(M.files.length - videos, 'photo')} · ${fmtSize(total)}`;
  $('galNote').hidden = !(M && M.note && S && S.active);
  $('galRefresh').disabled = listing || !(S && S.link === 'on' && S.connected);
  $('galEmpty').hidden = files.length > 0;
  $('galEmpty').textContent = !M || (listing && !M.files.length) ? "Reading the camera's gallery…"
    : M.state === 'error' ? 'Error: ' + M.error : 'No matching files.';
  for (const b of $('galFilter').children) b.setAttribute('aria-pressed', String(b.dataset.f === galFilter));
  const stamp = [M && M.updated, galFilter, galSearch, galSort, files.length].join('|');
  if (stamp !== galBuiltFor) {
    galBuiltFor = stamp;
    const days = new Map();
    for (const f of files) {
      const d = (f.stamp || '').slice(0, 10) || 'no date';
      if (!days.has(d)) days.set(d, []);
      days.get(d).push(f);
    }
    let html = '';
    for (const [d, list] of days) {
      const size = list.reduce((a, f) => a + f.size, 0);
      html += `<h4 class="gal-day">${d === 'no date' ? d : esc(fmtDay(d))}<small>${list.length} · ${fmtSize(size)}</small></h4><div class="gal-grid">`;
      for (const f of list) {
        const thumb = f.thumb ? `<img loading="lazy" decoding="async" alt="" onerror="thumbRetry(this)" src="/api/media/thumb?s=${f.storage}&p=${encodeURIComponent(f.thumb)}">` : '<div class="placeholder">MEDIA</div>';
        html += `<div class="tile" data-k="${esc(keyOf(f))}"><div class="thumb" data-act="view" title="${esc(f.name)}">${thumb}`
          + (f.type === 'video' ? `<span class="dur num">${fmtDur(f.duration)}</span>` : '')
          + `<span class="badge" hidden>✓ Saved</span><span class="pick" data-act="pick"></span>`
          + `<span class="fav" hidden>★</span><div class="prog" hidden><i></i></div></div>`
          + `<div class="meta"><b title="${esc(f.name)}">${esc(f.name)}</b><span class="num">${fmtSize(f.size)}</span>`
          + `<span class="spacer"></span><button class="icon-btn star" data-act="star">☆</button>`
          + `<button class="icon-btn" data-act="dl" title="Download">${ICON_DL}</button></div></div>`;
      }
      html += '</div>';
    }
    $('galBody').innerHTML = html;
  }
  updateTiles();
}

function updateTiles() {
  const active = new Map(DL.filter(d => d.state === 'queued' || d.state === 'downloading').map(d => [d.path, d]));
  for (const tile of $('galBody').querySelectorAll('.tile')) {
    const f = byKey.get(tile.dataset.k);
    if (!f) continue;
    const d = active.get(f.path), onPc = isOnPC(f);
    tile.classList.toggle('sel', selected.has(tile.dataset.k));
    tile.querySelector('.badge').hidden = !onPc || !!d;
    const prog = tile.querySelector('.prog');
    prog.hidden = !d;
    if (d) prog.firstElementChild.style.width = (d.size ? 100 * d.done / d.size : 0).toFixed(1) + '%';
    const star = tile.querySelector('[data-act=star]');
    star.classList.toggle('on', !!f.starred);
    star.textContent = f.starred ? '★' : '☆';
    tile.querySelector('.fav').hidden = !f.starred;
    tile.querySelector('[data-act=dl]').disabled = !!d;
  }
  const n = selected.size;
  $('galDelete').hidden = !(M && M.can_delete);
  $('galDelete').disabled = n === 0 || !(S && S.link === 'on' && S.connected) || !!(M && M.cached);
  $('galDelete').textContent = n ? `Delete (${n})` : 'Delete';
  $('galDownload').disabled = n === 0;
  $('galDownloadText').textContent = n ? `Download (${n})` : 'Download';
  const vis = visibleFiles();
  $('galSelectAll').disabled = vis.length === 0;
  $('galSelectAll').textContent = vis.length && vis.every(f => selected.has(keyOf(f))) ? 'Clear all' : 'Select all';
  const fresh = vis.filter(f => !isOnPC(f));
  $('galSelect').disabled = fresh.length === 0 && n === 0;
  $('galSelect').textContent = n && fresh.every(f => selected.has(keyOf(f))) ? 'Clear selection' : 'Select new';
}

const BASE_TITLE = 'Osmo Studio';
let galAnchor = null, usbAnchor = null;

function handleTileSelectClick({ e, key, body, selected, getKey, setAnchor, getAnchor, onUpdate }) {
  const anchor = getAnchor();
  if (e.shiftKey && anchor && anchor !== key) {
    const keys = [...body.querySelectorAll('.tile')].map(getKey).filter(Boolean);
    const a = keys.indexOf(anchor), b = keys.indexOf(key);
    if (a !== -1 && b !== -1) {
      const lo = Math.min(a, b), hi = Math.max(a, b);
      for (let i = lo; i <= hi; i++) selected.add(keys[i]);
      setAnchor(key);
      onUpdate();
      return;
    }
  }
  selected.has(key) ? selected.delete(key) : selected.add(key);
  setAnchor(key);
  onUpdate();
}

function updateTabTitle() {
  const usbPending = USB_DL.filter(d => d.state === 'queued' || d.state === 'copying');
  const galPending = DL.filter(d => d.state === 'queued' || d.state === 'downloading');
  const pending = usbPending.length ? usbPending : galPending;
  if (!pending.length) {
    if (document.title !== BASE_TITLE) document.title = BASE_TITLE;
    return;
  }
  const total = pending.reduce((a, d) => a + (d.size || 0), 0);
  const done = pending.reduce((a, d) => a + (d.done || 0), 0);
  const pct = total ? Math.min(100, Math.round(100 * done / total)) : 0;
  const verb = usbPending.length ? 'Importing' : 'Downloading';
  document.title = `${pct}% (${pending.length} left) · ${verb} — ${BASE_TITLE}`;
}

$('galBody').addEventListener('click', e => {
  const act = e.target.closest('[data-act]'), tile = e.target.closest('.tile');
  if (!act || !tile) return;
  const f = byKey.get(tile.dataset.k);
  if (!f) return;
  if (act.dataset.act === 'pick' || (act.dataset.act === 'view' && (e.ctrlKey || e.shiftKey || e.metaKey))) {
    e.stopPropagation();
    handleTileSelectClick({
      e,
      key: tile.dataset.k,
      body: $('galBody'),
      selected,
      getKey: t => t.dataset.k,
      getAnchor: () => galAnchor,
      setAnchor: k => { galAnchor = k; },
      onUpdate: updateTiles,
    });
  } else if (act.dataset.act === 'view') openViewer(f, 'wifi');
  else if (act.dataset.act === 'dl') download([f]);
  else if (act.dataset.act === 'star') toggleStar(f);
});

function attachDragSelect({ section, body, selected, getKey, onUpdate }) {
  let suppressClick = false;
  section.addEventListener('dragstart', e => e.preventDefault());
  section.addEventListener('click', e => {
    if (!suppressClick) return;
    suppressClick = false;
    e.stopPropagation();
    e.preventDefault();
  }, true);

  section.addEventListener('mousedown', e => {
    if (e.button !== 0 || section.hidden) return;
    if (e.target.closest('.gal-bar, .gal-note, .gal-dl, .usb-hero, .gal-empty, button, a, input, select, [data-act="pick"], [data-act="star"], [data-act="dl"]')) return;
    if (!body.querySelector('.tile')) return;

    const startDocX = e.clientX + window.scrollX;
    const startDocY = e.clientY + window.scrollY;
    const mode = (e.metaKey || e.ctrlKey) ? 'toggle' : (e.shiftKey ? 'add' : 'replace');
    let lastClientX = e.clientX;
    let lastClientY = e.clientY;
    let active = false;
    let baseSelected = null;
    let boxEl = null;
    let rafId = 0;

    function updateSelection() {
      const curDocX = lastClientX + window.scrollX;
      const curDocY = lastClientY + window.scrollY;
      const x1 = Math.min(startDocX, curDocX);
      const y1 = Math.min(startDocY, curDocY);
      const x2 = Math.max(startDocX, curDocX);
      const y2 = Math.max(startDocY, curDocY);

      boxEl.style.left = (x1 - window.scrollX) + 'px';
      boxEl.style.top = (y1 - window.scrollY) + 'px';
      boxEl.style.width = (x2 - x1) + 'px';
      boxEl.style.height = (y2 - y1) + 'px';

      const next = mode === 'replace' ? new Set() : new Set(baseSelected);
      for (const tile of body.querySelectorAll('.tile')) {
        const k = getKey(tile);
        if (!k) continue;
        const r = tile.getBoundingClientRect();
        const tx1 = r.left + window.scrollX;
        const ty1 = r.top + window.scrollY;
        const tx2 = r.right + window.scrollX;
        const ty2 = r.bottom + window.scrollY;
        const hit = tx2 >= x1 && tx1 <= x2 && ty2 >= y1 && ty1 <= y2;
        if (!hit) continue;
        if (mode === 'toggle') {
          if (baseSelected.has(k)) next.delete(k);
          else next.add(k);
        } else {
          next.add(k);
        }
      }

      if (next.size !== selected.size || [...next].some(k => !selected.has(k))) {
        selected.clear();
        for (const k of next) selected.add(k);
        onUpdate();
      }
    }

    function autoScroll() {
      if (!active) return;
      const edge = 56;
      let dy = 0;
      if (lastClientY < edge) dy = -Math.ceil((edge - lastClientY) / 4);
      else if (lastClientY > window.innerHeight - edge) dy = Math.ceil((lastClientY - (window.innerHeight - edge)) / 4);
      if (dy !== 0) {
        const before = window.scrollY;
        window.scrollBy(0, dy);
        if (window.scrollY !== before) updateSelection();
      }
      rafId = requestAnimationFrame(autoScroll);
    }

    function onMove(ev) {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (!active) {
        const dx = (ev.clientX + window.scrollX) - startDocX;
        const dy = (ev.clientY + window.scrollY) - startDocY;
        if (Math.hypot(dx, dy) < 6) return;
        active = true;
        baseSelected = new Set(selected);
        boxEl = document.createElement('div');
        boxEl.className = 'drag-select-box';
        document.body.appendChild(boxEl);
        document.body.classList.add('is-drag-selecting');
        rafId = requestAnimationFrame(autoScroll);
      }
      updateSelection();
    }

    function cleanup(cancel) {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      window.removeEventListener('blur', onCancel);
      window.removeEventListener('keydown', onKeyDown, true);
      cancelAnimationFrame(rafId);
      if (boxEl) { boxEl.remove(); boxEl = null; }
      document.body.classList.remove('is-drag-selecting');
      if (active) {
        if (cancel && baseSelected) {
          selected.clear();
          for (const k of baseSelected) selected.add(k);
          onUpdate();
        }
        suppressClick = true;
        setTimeout(() => { suppressClick = false; }, 0);
      }
      active = false;
    }

    function onUp() { cleanup(false); }
    function onCancel() { cleanup(true); }
    function onKeyDown(ev) {
      if (ev.key !== 'Escape') return;
      if (active) {
        ev.stopPropagation();
        ev.preventDefault();
      }
      cleanup(true);
    }

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    window.addEventListener('blur', onCancel);
    window.addEventListener('keydown', onKeyDown, true);
  });
}

attachDragSelect({ section: $('gallery'), body: $('galBody'), selected, getKey: tile => tile.dataset.k, onUpdate: updateTiles });

async function toggleStar(f) {
  const on = !f.starred;
  try {
    const r = await (await fetch('/api/media/favourite', { method: 'POST', body: JSON.stringify({ storage: f.storage, path: f.path, on }) })).json();
    if (!r.ok) { toast(`Favorite: ${r.error}`, true); return; }
  } catch (e) { toast('Favorite failed', true); return; }
  f.starred = on;
  renderGallery();
  if (lbFile === f) lightboxButtons();
}

async function deleteFiles(files) {
  if (!files.length) return false;
  const what = files.length === 1 ? files[0].name : `${files.length} files`;
  if (!confirm(`Delete ${what} from the camera?`)) return false;
  let r;
  try {
    r = await (await fetch('/api/media/delete', { method: 'POST', body: JSON.stringify({ items: files.map(f => ({ storage: f.storage, path: f.path })) }) })).json();
  } catch (e) { toast('Delete failed', true); return false; }
  if (r.deleted) activity(`Deleted ${plural(r.deleted, 'file')}`, 'ok');
  if (!r.ok) toast(`Delete: ${r.error}`, true);
  await loadMedia();
  return !!r.deleted;
}

$('galDelete').onclick = async () => {
  const files = [...selected].map(k => byKey.get(k)).filter(Boolean);
  if (await deleteFiles(files)) { selected.clear(); updateTiles(); }
};
for (const b of $('galFilter').children) b.onclick = () => { galFilter = b.dataset.f; renderGallery(); };
$('galSearch').oninput = e => { galSearch = e.target.value; renderGallery(); };
$('galSort').onchange = e => { galSort = e.target.value; renderGallery(); };
$('galRefresh').onclick = refreshMedia;
$('galSelectAll').onclick = () => {
  const vis = visibleFiles();
  if (vis.length && vis.every(f => selected.has(keyOf(f)))) selected.clear();
  else vis.forEach(f => selected.add(keyOf(f)));
  updateTiles();
};
$('galSelect').onclick = () => {
  const fresh = visibleFiles().filter(f => !isOnPC(f));
  if (selected.size && fresh.every(f => selected.has(keyOf(f)))) selected.clear();
  else fresh.forEach(f => selected.add(keyOf(f)));
  updateTiles();
};
$('galDownload').onclick = () => { download([...selected].map(k => byKey.get(k)).filter(Boolean)); selected.clear(); updateTiles(); };
$('galFolder').onclick = async () => {
  const r = await (await fetch('/api/media/open-folder', { method: 'POST' })).json();
  if (!r.ok) toast(r.error, true);
};
$('galDlClear').onclick = async () => { await fetch('/api/media/clear', { method: 'POST' }); pollDownloads(); };

async function download(files) {
  if (!files.length) return;
  const items = files.map(f => ({ storage: f.storage, path: f.path, name: f.name, size: f.size }));
  try {
    const r = await (await fetch('/api/media/download', { method: 'POST', body: JSON.stringify({ items }) })).json();
    if (r.ok) activity(`Queued ${plural(files.length, 'file')}`, 'info');
    else toast(r.error, true);
  } catch (e) { toast('App not responding', true); }
  pollDownloads();
}

let dlTimer = null;
async function pollDownloads() {
  clearTimeout(dlTimer);
  try {
    const r = await (await fetch('/api/media/downloads', { cache: 'no-store' })).json();
    DL = r.items;
    renderDownloads(r.folder);
    updateTiles();
    updateTabTitle();
  } catch (e) {}
  const busyDl = DL.some(d => d.state === 'queued' || d.state === 'downloading');
  if (tab === 'gal' || busyDl) dlTimer = setTimeout(pollDownloads, busyDl ? 600 : 2000);
}
function renderDownloads(folder) {
  $('galDl').hidden = DL.length === 0;
  if (!DL.length) return;
  const active = DL.filter(d => d.state === 'queued' || d.state === 'downloading');
  const speed = DL.filter(d => d.state === 'downloading').reduce((a, d) => a + d.speed, 0);
  $('galDlInfo').textContent = (active.length ? `${active.length} pending` + (speed ? ` · ${(speed / 1e6).toFixed(1)} MB/s` : '') + ' · ' : '') + `in ${folder}`;
  const label = { queued: 'queued', downloading: '', done: 'downloaded', cancelled: 'cancelled', error: 'error' };
  $('galDlRows').innerHTML = DL.slice().reverse().map(d => {
    const pct = d.size ? 100 * d.done / d.size : 0;
    const status = d.state === 'downloading' ? `${pct.toFixed(0)} % · ${fmtSize(d.done)} / ${fmtSize(d.size)}` : label[d.state];
    const cls = d.state === 'error' ? 'err' : d.state === 'done' ? 'ok' : '';
    const cancel = d.state === 'queued' || d.state === 'downloading'
      ? `<button class="icon-btn" onclick="fetch('/api/media/cancel/${d.id}',{method:'POST'}).then(pollDownloads)">✕</button>` : '<span></span>';
    return `<dt>${esc(d.name)}</dt><dd class="num ${cls}">${esc(status)}</dd>${cancel}`
      + (d.state === 'downloading' ? `<div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>` : '');
  }).join('');
}
window.pollDownloads = pollDownloads;

// ---- USB Offload (macOS / Mounted DCIM)
let USB_VOLS = [], USB_FILES = [], USB_DL = [], USB_DEST = '', USB_DEST_FREE = null;
let usbFilter = 'all', usbSearch = '', usbSort = 'newest', usbBuiltFor = null, usbScanSeq = 0;
let usbVolSig = '', usbVolTimer = null;
const usbSelected = new Set();
const usbByPath = new Map();

(function initUsbPrefs() {
  try {
    const p = localStorage.getItem('osmo-client.usb.project');
    if (p != null) $('usbProject').value = p;
    const o = localStorage.getItem('osmo-client.usb.organize');
    if (o != null) $('usbOrganize').checked = o === '1';
    const l = localStorage.getItem('osmo-client.usb.lrf');
    if (l != null) $('usbIncludeLrf').checked = l === '1';
    const v = localStorage.getItem('osmo-client.usb.verify');
    if (v != null) $('usbVerify').checked = v === '1';
  } catch (e) {}
})();

function safeProjectPreview(name) {
  return (name || '').trim().replace(/[\\/:*?"<>|\x00]+/g, '-').replace(/\.\./g, '-').replace(/^[ .-]+|[ .-]+$/g, '');
}

function selectedUsbBytes() {
  const withLrf = $('usbIncludeLrf').checked;
  let bytes = 0;
  for (const p of usbSelected) {
    const f = usbByPath.get(p);
    if (f) bytes += (f.size || 0) + (withLrf ? (f.lrf_size || 0) : 0);
  }
  return bytes;
}

function updateUsbDestLabel() {
  const infoEl = $('usbVolInfo');
  if (!USB_VOLS.length) {
    infoEl.classList.remove('warn');
    infoEl.textContent = 'Connect Osmo Nano via USB-C and select File Transfer on its screen.';
    return;
  }
  const proj = safeProjectPreview($('usbProject').value);
  const org = $('usbOrganize').checked;
  const parts = [USB_DEST, proj, org ? 'YYYY-MM-DD' : ''].filter(Boolean);
  const selBytes = selectedUsbBytes();
  const lowSpace = USB_DEST_FREE != null && selBytes > USB_DEST_FREE;
  const freeNote = USB_DEST_FREE != null ? ` · ${fmtSize(USB_DEST_FREE)} free on Mac` : '';
  infoEl.classList.toggle('warn', lowSpace);
  infoEl.textContent = lowSpace
    ? `Not enough space on Mac (${fmtSize(USB_DEST_FREE)} free, selected ${fmtSize(selBytes)}) — ${parts.join('/')}`
    : `Destination: ${parts.join('/')}${freeNote}`;
}

function scheduleUsbVolWatch() {
  clearTimeout(usbVolTimer);
  if (tab !== 'usb') return;
  usbVolTimer = setTimeout(async () => {
    if (tab !== 'usb') return;
    await scanUsbVolumes({ silent: true });
    scheduleUsbVolWatch();
  }, 2500);
}

async function scanUsbVolumes(opts = {}) {
  const silent = !!opts.silent;
  let vols = [], folder = USB_DEST, freeBytes = USB_DEST_FREE;
  try {
    const r = await (await fetch('/api/usb/volumes', { cache: 'no-store' })).json();
    vols = r.volumes || [];
    folder = r.folder || '';
    if (r.dest_free_bytes != null) freeBytes = r.dest_free_bytes;
  } catch (e) { if (silent) return; }
  const nextSig = vols.map(v => `${v.path}:${v.free_mb}`).join('|');
  const pathsChanged = vols.map(v => v.path).join('|') !== USB_VOLS.map(v => v.path).join('|');
  if (silent && nextSig === usbVolSig) return;
  usbVolSig = nextSig;
  USB_VOLS = vols;
  USB_DEST = folder;
  USB_DEST_FREE = freeBytes;
  const sel = $('usbVol');
  const prevVol = sel.value;
  sel.innerHTML = USB_VOLS.length
    ? USB_VOLS.map(v => `<option value="${esc(v.path)}">${esc(v.name)}${v.is_osmo ? ' (Osmo)' : ''}${v.free_mb != null ? ` · ${gb(v.free_mb)} free` : ''}</option>`).join('')
    : '<option value="">No DCIM drive found</option>';
  if (prevVol && USB_VOLS.some(v => v.path === prevVol)) sel.value = prevVol;
  updateUsbDestLabel();
  if (USB_VOLS.length) {
    if (!silent || pathsChanged || !USB_FILES.length) await loadUsbFiles(sel.value);
  } else {
    USB_FILES = [];
    usbByPath.clear();
    usbSelected.clear();
    renderUsb();
  }
}

async function loadUsbFiles(volPath) {
  if (!volPath) return;
  try {
    const r = await (await fetch(`/api/usb/files?v=${encodeURIComponent(volPath)}`, { cache: 'no-store' })).json();
    if (!r.ok) { toast(r.error || 'Cannot read volume', true); return; }
    USB_FILES = r.files || [];
    USB_DEST = r.destination || USB_DEST;
    if (r.dest_free_bytes != null) USB_DEST_FREE = r.dest_free_bytes;
    usbScanSeq++;
    usbByPath.clear();
    for (const f of USB_FILES) usbByPath.set(f.path, f);
    for (const p of [...usbSelected]) if (!usbByPath.has(p)) usbSelected.delete(p);
    updateUsbDestLabel();
    renderUsb();
  } catch (e) { toast('Failed to read USB volume', true); }
}

function visibleUsbFiles() {
  const q = usbSearch.trim().toLowerCase();
  const list = USB_FILES.filter(f => {
    const okType = usbFilter === 'all'
      || f.type === usbFilter
      || (usbFilter === '10bit' && f.bit_depth >= 10)
      || (usbFilter === 'new' && !isUsbImported(f));
    const okQuery = !q || f.name.toLowerCase().includes(q) || f.rel.toLowerCase().includes(q);
    return okType && okQuery;
  });
  if (usbSort === 'oldest') list.sort((a, b) => a.stamp.localeCompare(b.stamp));
  else if (usbSort === 'largest') list.sort((a, b) => b.size - a.size);
  else list.sort((a, b) => b.stamp.localeCompare(a.stamp));
  return list;
}

function isUsbImported(f) {
  return f.imported || USB_DL.some(d => (d.src === f.path || (f.burst_files && f.burst_files.some(b => b.path === d.src))) && d.state === 'done');
}

function usbThumbError(img) {
  const ph = document.createElement('div');
  ph.className = 'placeholder';
  ph.textContent = img.dataset.fallback || 'MEDIA';
  img.replaceWith(ph);
}
window.usbThumbError = usbThumbError;

function renderUsb() {
  const files = visibleUsbFiles();
  const total = USB_FILES.reduce((a, f) => a + f.size, 0);
  const videos = USB_FILES.filter(f => f.type === 'video').length;
  $('usbInfo').textContent = USB_FILES.length
    ? `${plural(USB_FILES.length, 'file')} · ${plural(videos, 'video')} · ${plural(USB_FILES.length - videos, 'photo')} · ${fmtSize(total)}`
    : '—';
  $('usbEmpty').hidden = files.length > 0;
  if (!USB_VOLS.length) {
    $('usbEmpty').textContent = 'No DCIM USB volume detected yet. Plug in Osmo Nano via USB-C, tap File Transfer on screen, then click Scan USB Drives.';
  } else if (!files.length) {
    $('usbEmpty').textContent = 'No matching media files in DCIM.';
  }
  for (const b of $('usbFilter').children) b.setAttribute('aria-pressed', String(b.dataset.f === usbFilter));
  const stamp = [usbScanSeq, USB_FILES.length, usbFilter, usbSearch, usbSort, $('usbVol').value].join('|');
  if (stamp !== usbBuiltFor) {
    usbBuiltFor = stamp;
    const days = new Map();
    for (const f of files) {
      if (!days.has(f.day)) days.set(f.day, []);
      days.get(f.day).push(f);
    }
    let html = '';
    for (const [d, list] of days) {
      const size = list.reduce((a, f) => a + f.size, 0);
      html += `<h4 class="gal-day">${esc(fmtDay(d))}<small>${list.length} · ${fmtSize(size)}</small></h4><div class="gal-grid">`;
      for (const f of list) {
        const fb = f.ext + (f.bit_depth >= 10 ? ` · ${f.bit_depth}-bit` : '');
        const thumb = f.thumb_path
          ? `<img loading="lazy" decoding="async" alt="" data-fallback="${esc(fb)}" src="/api/usb/thumb?p=${encodeURIComponent(f.thumb_path)}" onerror="usbThumbError(this)">`
          : `<div class="placeholder">${esc(fb)}</div>`;
        const tags = (f.burst_count > 1 ? `<span class="burst-tag">×${f.burst_count}</span>` : '')
          + (f.bit_depth >= 10 ? `<span class="bit-tag">${f.bit_depth}-bit</span>` : '')
          + (f.has_lrf ? `<span class="proxy-tag">LRF</span>` : '');
        html += `<div class="tile" data-p="${esc(f.path)}"><div class="thumb" data-act="view" title="${esc(f.name)}">${thumb}`
          + (f.type === 'video' && f.duration != null ? `<span class="dur num">${fmtDur(f.duration)}</span>` : '')
          + (tags ? `<div class="thumb-tags">${tags}</div>` : '')
          + `<span class="badge" hidden>✓ Saved</span><span class="pick" data-act="pick"></span>`
          + `<div class="prog" hidden><i></i></div></div>`
          + `<div class="meta"><b title="${esc(f.name)}">${esc(f.name)}</b><span class="num">${fmtSize(f.size)}</span>`
          + `<span class="spacer"></span><button class="icon-btn" data-act="dl" title="Import to Mac">${ICON_DL}</button></div></div>`;
      }
      html += '</div>';
    }
    $('usbBody').innerHTML = html;
  }
  updateUsbTiles();
}

function savedTargetsForDelete() {
  const pool = usbSelected.size
    ? [...usbSelected].map(p => usbByPath.get(p)).filter(Boolean)
    : visibleUsbFiles();
  const out = [];
  for (const f of pool) {
    if (f.burst_files && f.burst_files.length) {
      for (const b of f.burst_files) {
        if (b.imported || USB_DL.some(d => d.src === b.path && d.state === 'done')) out.push(b);
      }
    } else if (isUsbImported(f)) {
      out.push(f);
    }
  }
  return out;
}

function updateUsbTiles() {
  const active = new Map(USB_DL.filter(d => d.state === 'queued' || d.state === 'copying').map(d => [d.src, d]));
  for (const tile of $('usbBody').querySelectorAll('.tile')) {
    const f = usbByPath.get(tile.dataset.p);
    if (!f) continue;
    const d = active.get(f.path), done = isUsbImported(f);
    tile.classList.toggle('sel', usbSelected.has(f.path));
    tile.querySelector('.badge').hidden = !done || !!d;
    const prog = tile.querySelector('.prog');
    prog.hidden = !d;
    if (d) prog.firstElementChild.style.width = (d.size ? 100 * d.done / d.size : 0).toFixed(1) + '%';
    tile.querySelector('[data-act=dl]').disabled = !!d;
  }
  const n = usbSelected.size;
  const selBytes = selectedUsbBytes();
  const vis = visibleUsbFiles();
  const busyUsb = active.size > 0;
  $('usbImport').disabled = n === 0;
  $('usbImportText').textContent = n ? `Import (${n} · ${fmtSize(selBytes)})` : 'Import';
  updateUsbDestLabel();
  $('usbSelectAll').disabled = vis.length === 0;
  $('usbSelectAll').textContent = vis.length && vis.every(f => usbSelected.has(f.path)) ? 'Clear all' : 'Select all';
  const fresh = vis.filter(f => !isUsbImported(f));
  $('usbSelectNew').disabled = fresh.length === 0 && n === 0;
  $('usbSelectNew').textContent = n && fresh.every(f => usbSelected.has(f.path)) ? 'Clear selection' : 'Select new';
  const delTargets = savedTargetsForDelete();
  $('usbDeleteSaved').disabled = busyUsb || !$('usbVol').value || delTargets.length === 0;
  $('usbDeleteSaved').textContent = delTargets.length ? `Delete saved (${delTargets.length})` : 'Delete saved';
  $('usbEjectBtn').disabled = busyUsb || !$('usbVol').value;
}

$('usbVol').onchange = e => loadUsbFiles(e.target.value);
$('usbScanBtn').onclick = () => scanUsbVolumes();
$('usbEjectBtn').onclick = async () => {
  const vol = $('usbVol').value;
  if (!vol) return;
  $('usbEjectBtn').disabled = true;
  try {
    const r = await (await fetch('/api/usb/eject', { method: 'POST', body: JSON.stringify({ volume: vol }) })).json();
    if (r.ok) {
      activity('USB drive ejected safely', 'ok');
      await scanUsbVolumes();
    } else {
      toast('Eject failed: ' + (r.error || 'unknown error'), true);
      updateUsbTiles();
    }
  } catch (e) { toast('Eject failed', true); updateUsbTiles(); }
};
$('usbOpenFolder').onclick = async () => {
  const project = $('usbProject').value.trim();
  const r = await (await fetch('/api/usb/open-folder', {
    method: 'POST',
    body: JSON.stringify({ project }),
  })).json();
  if (!r.ok) toast(r.error, true);
};
for (const b of $('usbFilter').children) b.onclick = () => { usbFilter = b.dataset.f; renderUsb(); };
$('usbSearch').oninput = e => { usbSearch = e.target.value; renderUsb(); };
$('usbSort').onchange = e => { usbSort = e.target.value; renderUsb(); };
$('usbProject').oninput = e => {
  try { localStorage.setItem('osmo-client.usb.project', e.target.value); } catch (err) {}
  updateUsbDestLabel();
};
$('usbOrganize').onchange = e => {
  try { localStorage.setItem('osmo-client.usb.organize', e.target.checked ? '1' : '0'); } catch (err) {}
  updateUsbDestLabel();
};
$('usbIncludeLrf').onchange = e => {
  try { localStorage.setItem('osmo-client.usb.lrf', e.target.checked ? '1' : '0'); } catch (err) {}
  updateUsbTiles();
};
$('usbVerify').onchange = e => {
  try { localStorage.setItem('osmo-client.usb.verify', e.target.checked ? '1' : '0'); } catch (err) {}
};
$('usbSelectAll').onclick = () => {
  const vis = visibleUsbFiles();
  if (vis.length && vis.every(f => usbSelected.has(f.path))) usbSelected.clear();
  else vis.forEach(f => usbSelected.add(f.path));
  updateUsbTiles();
};
$('usbSelectNew').onclick = () => {
  const fresh = visibleUsbFiles().filter(f => !isUsbImported(f));
  if (usbSelected.size && fresh.every(f => usbSelected.has(f.path))) usbSelected.clear();
  else fresh.forEach(f => usbSelected.add(f.path));
  updateUsbTiles();
};
$('usbDeleteSaved').onclick = async () => {
  const vol = $('usbVol').value;
  const targets = savedTargetsForDelete();
  if (!vol || !targets.length) return;
  const verify = $('usbVerify').checked;
  const totalBytes = targets.reduce((a, f) => a + (f.size || 0), 0);
  const scope = usbSelected.size ? 'selected saved' : 'saved';
  const verifyNote = verify ? '\nSHA-256 checksums will be verified against your Mac copies first.' : '';
  if (!confirm(`Delete ${plural(targets.length, scope + ' file')} (${fmtSize(totalBytes)}) from the camera?${verifyNote}\nPaired .LRF/.THM proxies will also be removed. Copies on your Mac stay safe.`)) return;
  try {
    const r = await (await fetch('/api/usb/delete-saved', {
      method: 'POST',
      body: JSON.stringify({ volume: vol, paths: targets.map(f => f.path), verify }),
    })).json();
    if (r.deleted) activity(`Deleted ${plural(r.deleted, 'saved file')} (${fmtSize(r.freed_bytes || 0)} freed)`, 'ok');
    if (!r.ok) toast('Delete: ' + (r.error || 'failed'), true);
    usbSelected.clear();
    await scanUsbVolumes();
  } catch (e) { toast('Delete failed', true); }
};
$('usbImport').onclick = () => {
  const files = [...usbSelected].map(p => usbByPath.get(p)).filter(Boolean);
  const selBytes = selectedUsbBytes();
  if (USB_DEST_FREE != null && selBytes > USB_DEST_FREE) {
    if (!confirm(`Selected files (${fmtSize(selBytes)}) exceed free space on Mac (${fmtSize(USB_DEST_FREE)}). Import anyway?`)) return;
  }
  importUsbFiles(files);
  usbSelected.clear();
  updateUsbTiles();
};
$('usbDlClear').onclick = async () => { await fetch('/api/usb/clear', { method: 'POST' }); pollUsbImports(); };

$('usbBody').addEventListener('click', e => {
  const act = e.target.closest('[data-act]'), tile = e.target.closest('.tile');
  if (!act || !tile) return;
  const f = usbByPath.get(tile.dataset.p);
  if (!f) return;
  if (act.dataset.act === 'pick' || (act.dataset.act === 'view' && (e.ctrlKey || e.shiftKey || e.metaKey))) {
    e.stopPropagation();
    handleTileSelectClick({
      e,
      key: f.path,
      body: $('usbBody'),
      selected: usbSelected,
      getKey: t => t.dataset.p,
      getAnchor: () => usbAnchor,
      setAnchor: k => { usbAnchor = k; },
      onUpdate: updateUsbTiles,
    });
  } else if (act.dataset.act === 'view') openViewer(f, 'usb');
  else if (act.dataset.act === 'dl') importUsbFiles([f]);
});

attachDragSelect({ section: $('usb'), body: $('usbBody'), selected: usbSelected, getKey: tile => tile.dataset.p, onUpdate: updateUsbTiles });

async function importUsbFiles(files) {
  if (!files.length) return;
  const organize = $('usbOrganize').checked;
  const project = $('usbProject').value.trim();
  const include_lrf = $('usbIncludeLrf').checked;
  const verify = $('usbVerify').checked;
  const items = files.map(f => ({ path: f.path, day: f.day, size: f.size }));
  try {
    const r = await (await fetch('/api/usb/import', {
      method: 'POST',
      body: JSON.stringify({ items, organize, project, include_lrf, verify }),
    })).json();
    if (r.ok) activity(`USB import queued: ${plural(files.length, 'file')}`, 'info');
    else toast(r.error, true);
  } catch (e) { toast('App not responding', true); }
  pollUsbImports();
}

let usbTimer = null, lastUsbDlJson = '';
async function pollUsbImports() {
  clearTimeout(usbTimer);
  try {
    const r = await (await fetch('/api/usb/imports', { cache: 'no-store' })).json();
    const items = r.items || [];
    const sig = JSON.stringify(items);
    if (sig !== lastUsbDlJson) {
      lastUsbDlJson = sig;
      USB_DL = items;
      renderUsbImports(r.folder);
      updateUsbTiles();
      updateTabTitle();
    }
  } catch (e) {}
  const busyUsb = USB_DL.some(d => d.state === 'queued' || d.state === 'copying');
  if (tab === 'usb' || busyUsb) usbTimer = setTimeout(pollUsbImports, busyUsb ? 400 : 2000);
}
function renderUsbImports(folder) {
  $('usbDl').hidden = USB_DL.length === 0;
  if (!USB_DL.length) return;
  const active = USB_DL.filter(d => d.state === 'queued' || d.state === 'copying');
  const speed = USB_DL.filter(d => d.state === 'copying').reduce((a, d) => a + d.speed, 0);
  $('usbDlInfo').textContent = (active.length ? `${active.length} pending` + (speed ? ` · ${(speed / 1e6).toFixed(1)} MB/s` : '') + ' · ' : '') + `in ${folder}`;
  const label = { queued: 'queued', copying: '', done: 'imported', cancelled: 'cancelled', error: 'error' };
  $('usbDlRows').innerHTML = USB_DL.slice().reverse().map(d => {
    const pct = d.size ? 100 * d.done / d.size : 0;
    const status = d.state === 'copying' ? `${pct.toFixed(0)} % · ${fmtSize(d.done)} / ${fmtSize(d.size)}`
      : (d.state === 'done' && d.verified ? 'verified ✓' : label[d.state]);
    const cls = d.state === 'error' ? 'err' : d.state === 'done' ? 'ok' : '';
    const cancel = d.state === 'queued' || d.state === 'copying'
      ? `<button class="icon-btn" onclick="fetch('/api/usb/cancel/${d.id}',{method:'POST'}).then(pollUsbImports)">✕</button>` : '<span></span>';
    return `<dt>${esc(d.name)}</dt><dd class="num ${cls}">${esc(status)}</dd>${cancel}`
      + (d.state === 'copying' ? `<div class="bar"><i style="width:${pct.toFixed(1)}%"></i></div>` : '');
  }).join('');
}
window.pollUsbImports = pollUsbImports;

// ---- Unified Lightbox (Wi-Fi Gallery + USB Offload)
let lbFile = null, lbRootFile = null, lbSource = 'wifi', lbLutHandle = null;
let lbLutMode = (() => { try { return localStorage.getItem('osmo-client.lbLut') || 'off'; } catch (e) { return 'off'; } })();

function lbVisibleList() {
  return lbSource === 'usb' ? visibleUsbFiles() : visibleFiles();
}

function lbItemSelected() {
  if (!lbRootFile) return false;
  return lbSource === 'usb' ? usbSelected.has(lbRootFile.path) : selected.has(keyOf(lbRootFile));
}

function updateLbControls() {
  const list = lbVisibleList();
  const idx = lbRootFile ? list.indexOf(lbRootFile) : -1;
  $('lbPrev').disabled = idx <= 0;
  $('lbNext').disabled = idx < 0 || idx >= list.length - 1;
  const sel = lbItemSelected();
  $('lbSelect').textContent = sel ? '✓ Selected' : 'Select';
  $('lbSelect').classList.toggle('primary', sel);
}

function stepViewer(delta) {
  const list = lbVisibleList();
  const idx = lbRootFile ? list.indexOf(lbRootFile) : -1;
  const next = list[idx + delta];
  if (next) openViewer(next, lbSource);
}

function toggleLbSelect() {
  if (!lbRootFile) return;
  if (lbSource === 'usb') {
    const k = lbRootFile.path;
    usbSelected.has(k) ? usbSelected.delete(k) : usbSelected.add(k);
    usbAnchor = k;
    updateUsbTiles();
  } else {
    const k = keyOf(lbRootFile);
    selected.has(k) ? selected.delete(k) : selected.add(k);
    galAnchor = k;
    updateTiles();
  }
  updateLbControls();
}

function cycleLbLut() {
  const modes = Monitor.lutName() ? ['off', 'dlogm', 'cube'] : ['off', 'dlogm'];
  const next = modes[(modes.indexOf(lbLutMode) + 1) % modes.length];
  lbLutMode = next;
  $('lbLut').value = next;
  try { localStorage.setItem('osmo-client.lbLut', lbLutMode); } catch (e) {}
  if (lbLutHandle && !lbLutHandle.setMode(lbLutMode)) toast('WebGL2 unavailable for LUT preview', true);
}

function refreshLbLutOptions() {
  const sel = $('lbLut');
  const cubeName = Monitor.lutName();
  const opts = [
    ['off', 'LUT: Off'],
    ['dlogm', 'LUT: D-Log M → 709'],
    ...(cubeName ? [['cube', `LUT: ${cubeName}`]] : []),
    ['load', 'Load .cube…'],
  ];
  sel.innerHTML = opts.map(([v, label]) => `<option value="${v}">${esc(label)}</option>`).join('');
  if (lbLutMode === 'cube' && !cubeName) lbLutMode = 'dlogm';
  sel.value = lbLutMode;
}

function attachLbLut(mediaEl) {
  if (lbLutHandle) { lbLutHandle.destroy(); lbLutHandle = null; }
  refreshLbLutOptions();
  if (!mediaEl || !Monitor.attachLightboxLut) return;
  lbLutHandle = Monitor.attachLightboxLut($('lbMedia'), mediaEl);
  lbLutHandle.setMode(lbLutMode);
}

$('lbLut').onchange = () => {
  const v = $('lbLut').value;
  if (v === 'load') {
    $('lbLut').value = lbLutMode;
    $('lbLutFile').click();
    return;
  }
  lbLutMode = v;
  try { localStorage.setItem('osmo-client.lbLut', lbLutMode); } catch (e) {}
  if (lbLutHandle && !lbLutHandle.setMode(lbLutMode)) toast('WebGL2 unavailable for LUT preview', true);
};

$('lbLutFile').onchange = async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  const err = await Monitor.loadLut(file);
  if (err && !Monitor.lutName()) { toast(err, true); return; }
  if (err) toast(err);
  lbLutMode = 'cube';
  try { localStorage.setItem('osmo-client.lbLut', lbLutMode); } catch (er) {}
  refreshLbLutOptions();
  if (lbLutHandle) lbLutHandle.setMode('cube');
};

function bindSpeedControl(media, fps) {
  const speed = $('lbSpeed');
  const targets = fps ? [24, 25, 30].filter(t => t < fps * 0.99) : [];
  speed.hidden = !(fps >= 47 && targets.length);
  speed.innerHTML = `<option value="1">Real time</option>` + targets.map(t => `<option value="${t / fps}">As ${t} fps · ${Math.round(100 * t / fps)} %</option>`).join('');
  speed.onchange = () => {
    const video = media.querySelector('video');
    if (video) { video.playbackRate = +speed.value; video.muted = +speed.value !== 1; }
  };
}

function openViewer(f, source = 'wifi') {
  if (lbLutHandle) { lbLutHandle.destroy(); lbLutHandle = null; }
  lbFile = f; lbRootFile = f; lbSource = source;
  const media = $('lbMedia');
  const usbSrcSel = $('lbUsbSource');
  usbSrcSel.hidden = true;
  if (source === 'usb') {
    if (f.type === 'video') {
      const renderUsbVideo = p => {
        media.innerHTML = `<video controls autoplay playsinline src="/api/usb/view?p=${encodeURIComponent(p)}"></video>`;
        const v = media.firstElementChild;
        v.playbackRate = +$('lbSpeed').value || 1;
        v.muted = v.playbackRate !== 1;
        attachLbLut(v);
        v.onerror = () => {
          if (p !== f.path) renderUsbVideo(f.path);
          else {
            if (lbLutHandle) { lbLutHandle.destroy(); lbLutHandle = null; }
            media.innerHTML = '<p class="gal-empty">Cannot play this video in the browser. Click Import to Mac to copy the original file.</p>';
          }
        };
      };
      if (f.has_lrf && f.preview_path) {
        usbSrcSel.hidden = false;
        usbSrcSel.innerHTML = `<option value="proxy">Preview: LRF proxy</option><option value="orig">Original (${f.bit_depth ? f.bit_depth + '-bit ' : ''}${esc(f.ext)})</option>`;
        usbSrcSel.value = 'proxy';
        usbSrcSel.onchange = () => renderUsbVideo(usbSrcSel.value === 'orig' ? f.path : f.preview_path);
      }
      bindSpeedControl(media, f.fps);
      renderUsbVideo(f.preview_path || f.path);
    } else {
      $('lbSpeed').hidden = true;
      const showPhoto = item => {
        lbFile = item;
        media.innerHTML = `<img alt="" src="/api/usb/view?p=${encodeURIComponent(item.path)}" onerror="this.src='/api/usb/thumb?p=${encodeURIComponent(item.path)}'">`;
        attachLbLut(media.firstElementChild);
        $('lbName').textContent = item.name;
      };
      if (f.burst_files && f.burst_files.length > 1) {
        usbSrcSel.hidden = false;
        usbSrcSel.innerHTML = f.burst_files.map((b, i) =>
          `<option value="${i}">${i + 1}/${f.burst_files.length}${b.imported ? ' · Saved' : ''}</option>`
        ).join('');
        usbSrcSel.value = '0';
        usbSrcSel.onchange = () => {
          const picked = f.burst_files[+usbSrcSel.value] || f;
          showPhoto(picked);
        };
      }
      showPhoto(f);
    }
    const spec = [
      f.stamp,
      fmtSize(f.size),
      f.burst_count > 1 ? `Burst ${f.burst_count} shots` : null,
      f.res,
      f.fps ? `${+f.fps.toFixed(2)} fps` : null,
      f.bit_depth ? `${f.bit_depth}-bit${f.codec ? ' ' + f.codec : ''}` : f.codec,
      f.has_lrf ? 'Imports original full-bit file' : (f.type === 'video' ? 'Original file' : null),
      isUsbImported(f) ? 'already saved on this computer' : null,
    ].filter(Boolean).join(' · ');
    $('lbName').textContent = f.name;
    $('lbInfo').textContent = spec;
    $('lbStar').hidden = true;
    $('lbDelete').hidden = true;
    $('lbDownload').textContent = 'Import to Mac';
  } else {
    const base = f.path.replace(/\.[^.]+$/, '');
    if (f.type === 'video') {
      media.innerHTML = `<video controls autoplay playsinline src="/api/media/view?s=${f.storage}&p=${encodeURIComponent(base + '.LRF')}"></video>`;
      attachLbLut(media.firstElementChild);
      media.firstElementChild.onerror = () => {
        if (lbLutHandle) { lbLutHandle.destroy(); lbLutHandle = null; }
        media.innerHTML = '<p class="gal-empty">No .LRF proxy found. Download the file to watch.</p>';
      };
    } else {
      media.innerHTML = `<img alt="" src="/api/media/view?s=${f.storage}&p=${encodeURIComponent(f.path)}">`;
      attachLbLut(media.firstElementChild);
    }
    $('lbName').textContent = f.name;
    $('lbInfo').textContent = [f.stamp, fmtSize(f.size), f.res, f.fps ? `${+f.fps.toFixed(2)} fps` : null, isOnPC(f) ? 'already on this computer' : null].filter(Boolean).join(' · ');
    bindSpeedControl(media, f.type === 'video' ? f.fps : null);
    $('lbStar').hidden = false;
    $('lbDownload').textContent = 'Download';
    lightboxButtons();
  }
  updateLbControls();
  $('lightbox').hidden = false;
}
function lightboxButtons() {
  if (!lbFile || lbSource !== 'wifi') return;
  $('lbStar').textContent = lbFile.starred ? '★ Favorite' : '☆ Favorite';
  $('lbDelete').hidden = !(M && M.can_delete);
}
$('lbStar').onclick = () => { if (lbFile && lbSource === 'wifi') toggleStar(lbFile); };
$('lbDelete').onclick = async () => { if (lbFile && lbSource === 'wifi' && await deleteFiles([lbFile])) closeViewer(); };
function closeViewer() {
  if (lbLutHandle) { lbLutHandle.destroy(); lbLutHandle = null; }
  $('lightbox').hidden = true; $('lbMedia').innerHTML = ''; lbFile = null; lbRootFile = null;
}
$('lbPrev').onclick = () => stepViewer(-1);
$('lbNext').onclick = () => stepViewer(1);
$('lbSelect').onclick = toggleLbSelect;
$('lbClose').onclick = closeViewer;
$('lightbox').onclick = e => { if (e.target === $('lightbox')) closeViewer(); };
$('lbDownload').onclick = () => {
  if (lbFile) {
    if (lbSource === 'usb') importUsbFiles([lbFile]);
    else download([lbFile]);
  }
  closeViewer();
};
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (!$('lightbox').hidden) closeViewer();
    else if (!$('camPanel').hidden) closeCams();
    return;
  }
  if ($('lightbox').hidden) return;
  const tag = document.activeElement && document.activeElement.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); stepViewer(-1); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); stepViewer(1); }
  else if (e.key === 'l' || e.key === 'L') { e.preventDefault(); cycleLbLut(); }
  else if (e.key === 's' || e.key === 'S') { e.preventDefault(); toggleLbSelect(); }
  else if (e.key === 'i' || e.key === 'I') { e.preventDefault(); $('lbDownload').click(); }
});

// ---- Main Poll Loops
async function maybeAutoOpenUsb() {
  if (usbAutoChecked) return;
  try {
    const r = await (await fetch('/api/usb/volumes', { cache: 'no-store' })).json();
    const vols = r.volumes || [];
    if (!userPickedTab && tab === 'cam' && S && (S.link === 'off' || S.link === 'select') && vols.length > 0) {
      setTab('usb', false);
    }
  } catch (e) {}
  usbAutoChecked = true;
}

async function poll() {
  try {
    S = await (await fetch('/api/status', { cache: 'no-store' })).json();
    track(S);
    if (!usbAutoChecked && S && (S.link === 'off' || S.link === 'select')) maybeAutoOpenUsb();
  } catch (e) { S = null; }
  render();
  setTimeout(poll, 300);
}
if (location.hash === '#usb') setTab('usb', false);
poll();
pollTopics();
loadOptions();

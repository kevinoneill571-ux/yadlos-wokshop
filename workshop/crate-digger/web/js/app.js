// Crate-Digger: the screens and what the buttons do.

// Anything longer than this gets "Grab section" instead of "+ Add".
const SHORT_SAMPLE_SECONDS = 30;

const state = {
  screen: 'search',            // search | results | folder | community | stems | done
  query: '',
  speech: false,               // "Spoken word & speeches": search for talking, not music
  loading: false,
  errors: [],                  // messages about sources that didn't answer
  finds: [],
  sourceOn: { cm: true, ia: true, wm: true, ov: true, cdj: true, ucsb: true, nasa: true, sr: true, gb: true, eu: true, fs: true },
  openId: null,                // the find whose "Grab section" panel is open
  sel: {},                     // find id -> { start, end }
  view: {},                    // find id -> { start, end } of the zoomed waveform
  waveMsg: {},                 // find id -> "Loading waveform… 40%"
  playingId: null,
  lastPlayedId: null,
  exportItems: null,           // set when exporting one section instead of the crate           // shown in the bottom player bar
  crate: [],
  mine: [],                    // your own files (js/local.js), shown above the results
  folders: null,               // your sample folders in the sidebar (js/folders.js); null = this copy can't read folders
  folderView: null,            // the folder whose sounds are showing
  folderFilter: '',
  folderLimit: 100,
  stems: { engine: null, jobs: [] }, // Stem separation (js/stems.js)
  exportOpen: false,
  exporting: null,             // { done, total, message }
  result: null,
  folder: '',
  format: 'wav44',
  credits: true,
  settingsOpen: false,
  freesoundKey: workshopDig.read('freesoundKey') || '',
  europeanaKey: workshopDig.read('europeanaKey') || '',
  live: false,                 // true inside the Max for Live device or the VST3/AU plugin
  host: 'live',                // 'live' (Max for Live device) or 'plugin' (VST3/AU in any DAW)
  liveWhere: 'session' // session | arrangement
};

const $ = (sel) => document.querySelector(sel);
const app = $('#app');
const audio = new Audio();
audio.preload = 'none';
let stopAt = null; // when playing a section, stop here

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const findById = (id) => state.finds.find((f) => f.id === id) || state.mine.find((f) => f.id === id) || folderFinds.get(id) || communityFinds.get(id);
const trackOf = (f) => f.tracks[f.trackIndex] || null;
const durationOf = (f) => (trackOf(f) && trackOf(f).duration) || f.duration || null;
const isShort = (f) => f.resolved && durationOf(f) != null && durationOf(f) <= SHORT_SAMPLE_SECONDS && f.tracks.length <= 1;
// Only results with audio we can actually play (and cut) are shown.
const playable = (f) => !f.resolveError && !(f.resolved && !f.tracks.length);
const canExport = () => true; // every sound can be added and exported
const sourceById = (id) => SOURCES.find((s) => s.id === id);
// A source that needs an API key is only searched once its key is in Settings.
const hasKey = (s) => !s.needsKey || !!state[s.keyName];

// ---------- Searching ----------
async function dig() {
  const text = state.query.trim();
  if (!text) return;
  stopAudio();
  thumbQueue.length = 0;
  Object.assign(state, { screen: 'results', loading: true, errors: [], finds: [], openId: null, sel: {} });
  if (!state.folder) state.folder = safeName(text, 60);
  render();
  const q = parseQuery(text);
  q.speech = state.speech;
  const active = SOURCES.filter(hasKey);
  const keys = { freesound: state.freesoundKey, europeana: state.europeanaKey };
  const [online, yours] = await Promise.all([
    Promise.all(active.map((s) =>
      s.search(q, 20, keys).catch((e) => { state.errors.push(s.name + ' didn\'t answer (' + e.message + ').'); return []; }))),
    folderSearch(q).catch(() => [])]);   // your sample folders (js/folders.js)
  // Mix the sources together so one doesn't bury the others; your folders first.
  const lists = yours.concat(online);
  const mixed = [];
  for (let i = 0, n = Math.max(0, ...lists.map((l) => l.length)); i < n; i++) lists.forEach((l) => { if (l[i]) mixed.push(l[i]); });
  state.finds = mixed;
  state.loading = false;
  render();
  resolveInBackground();
}

// Look up archive albums a few at a time, so lengths and track lists fill in.
async function resolveInBackground() {
  const queue = state.finds.filter((f) => !f.resolved);
  const worker = async () => {
    while (queue.length) {
      const f = queue.shift();
      if (!state.finds.includes(f)) return;
      try { await sourceById(f.source).resolve(f); } catch (e) { f.resolveError = true; }
      updateRow(f);
    }
  };
  await Promise.all([worker(), worker(), worker()]);
}

async function ensureResolved(f) {
  if (f.resolved) return true;
  try { await sourceById(f.source).resolve(f); } catch (e) { f.resolveError = true; }
  if (!f.tracks.length) { if (state.playingId === f.id || state.openId === f.id) stopAudio(); if (state.openId === f.id) state.openId = null; render(); toast('That one had no playable audio, so it was removed.'); return false; }
  return true;
}

// A short message under a result's title: "Loading…", or what went wrong.
const statusOf = {};
function setStatus(id, msg, isError) {
  statusOf[id] = msg ? { msg, isError } : null;
  const el = document.querySelector(`[data-status="${CSS.escape(id)}"]`);
  if (el) { el.textContent = msg || ''; el.className = 'status' + (isError ? ' warn' : ''); }
}

// ---------- Playing ----------
async function togglePlay(id, mode, at) {
  const f = findById(id);
  if (!f) return;
  stemStop();
  if (state.playingId === id && !audio.paused && !mode) { stopAudio(); return; }
  if (state.playingId && state.playingId !== id) { setStatus(state.playingId, ''); }
  setStatus(id, 'Loading…');
  if (!(await ensureResolved(f))) return;
  const t = trackOf(f);
  if (!t) return;
  const src = await trackSrc(t).catch((e) => { setStatus(id, 'Couldn\'t load: ' + e.message, true); return null; });
  if (!src) return;
  if (audio.src !== src) audio.src = src;
  const sel = state.sel[id];
  stopAt = null;
  // mode: 'section' plays the selection from the start point; 'end' plays just the last
  // second up to the end point; 'at' plays from wherever you clicked on the waveform.
  if (mode === 'section' && sel) { audio.currentTime = sel.start; stopAt = sel.end; }
  else if (mode === 'end' && sel) { audio.currentTime = Math.max(sel.start, sel.end - END_PREVIEW_SECONDS); stopAt = sel.end; }
  else if (mode === 'at') { audio.currentTime = at; }
  state.playingId = id;
  state.lastPlayedId = id;
  try {
    await audio.play();
  } catch (e) {
    // Chrome blocks sound that starts too long after a click (slow archive lookups).
    if (e.name === 'NotAllowedError') setStatus(id, 'Ready. Press play again.', false);
    else if (e.name !== 'AbortError') setStatus(id, 'Couldn\'t play this one (' + e.message + ').', true);
  }
  refreshPlayButtons();
}
function stopAudio() { if (state.playingId) setStatus(state.playingId, ''); audio.pause(); state.playingId = null; stopAt = null; refreshPlayButtons(); }

audio.addEventListener('timeupdate', () => {
  if (stopAt != null && audio.currentTime >= stopAt) { audio.pause(); stopAt = null; }
  const f = findById(state.playingId);
  if (!f) return;
  const d = audio.duration || durationOf(f);
  if (d) document.querySelectorAll(`[data-progress="${CSS.escape(f.id)}"]`).forEach((bar) => { bar.style.width = (audio.currentTime / d * 100) + '%'; });
  const head = document.querySelector(`[data-playhead="${CSS.escape(f.id)}"]`);
  if (head) head.textContent = clock(audio.currentTime);
});
audio.addEventListener('loadedmetadata', () => {
  const f = findById(state.playingId);
  if (f && trackOf(f) && !trackOf(f).duration && isFinite(audio.duration)) { trackOf(f).duration = audio.duration; updateRow(f); }
});
audio.addEventListener('pause', refreshPlayButtons);
audio.addEventListener('play', refreshPlayButtons);
audio.addEventListener('playing', () => { if (state.playingId) setStatus(state.playingId, ''); });
audio.addEventListener('waiting', () => { if (state.playingId) setStatus(state.playingId, 'Loading…'); });
audio.addEventListener('error', () => {
  const id = state.playingId;
  if (!id) return;
  stopAudio();
  setStatus(id, 'This sound wouldn\'t load. The archive may be busy; try again or pick another.', true);
});

function refreshPlayButtons() {
  document.querySelectorAll('[data-play]').forEach((b) => {
    const on = b.dataset.play === state.playingId && !audio.paused;
    b.innerHTML = on ? ICON.pause : ICON.play;
    b.setAttribute('aria-label', on ? 'Pause' : 'Play');
  });
  updatePlayer();
}

// ---------- Grabbing a section ----------
// Works like trimming a sample on an MPC: the whole clip is drawn, you drag the start
// and end bars, zoom in for precision, and audition from the start or just the tail.
const END_PREVIEW_SECONDS = 1;   // "Play end" plays this much before the end point
const MIN_SECTION_SECONDS = 0.05;
const NUDGE = { 'nudge-big-back': -0.1, 'nudge-back': -0.01, 'nudge-fwd': 0.01, 'nudge-big-fwd': 0.1 };

async function openGrab(id) {
  if (state.openId === id) { state.openId = null; render(); return; }
  const f = findById(id);
  state.openId = id;
  render();
  if (!(await ensureResolved(f))) { state.openId = null; render(); return; }
  ensureSel(f);
  render();
  startWave(f);
  scheduleAnalysis(f);
}
function ensureSel(f) {
  const d = durationOf(f) || 60;
  if (!state.sel[f.id]) state.sel[f.id] = { start: 0, end: isShort(f) ? d : Math.min(d, 8) };
  if (!state.view[f.id]) state.view[f.id] = { start: 0, end: d };
}

// Download and draw the waveform; the panel works (by ear) while it loads.
function startWave(f) {
  const t = trackOf(f);
  if (!t || waveIfReady(t)) return;
  const id = f.id;
  loadWave(t, (p, phase) => setWaveMsg(id, phase === 'decoding' ? 'Drawing waveform…' : 'Loading waveform… ' + Math.round(p * 100) + '%'))
    .then((w) => {
      setWaveMsg(id, '');
      const f2 = findById(id);
      if (!f2 || trackOf(f2) !== t) return;
      const old = t.duration;
      if (!old || Math.abs(old - w.duration) > 0.25) {
        t.duration = w.duration;
        const v = state.view[id];
        if (v && (!old || v.end >= old - 0.01)) v.end = w.duration;
        const s = state.sel[id];
        if (s) { s.end = Math.min(s.end, w.duration); s.start = Math.min(s.start, s.end - MIN_SECTION_SECONDS); }
        render();
      } else redrawGrab(f2);
      scheduleAnalysis(f2);
    })
    .catch((e) => setWaveMsg(id, 'Couldn\'t load the waveform (' + e.message + '). You can still set points by ear.'));
}
function setWaveMsg(id, msg) {
  state.waveMsg[id] = msg;
  const el = document.querySelector(`[data-wavemsg="${CSS.escape(id)}"]`);
  if (el) el.textContent = msg;
}

// ---------- Key, scale and BPM (see analysis.js) ----------
// Worked out from the waveform data once it has loaded, and again shortly after you
// move the start or end bar. Key/scale use your selection (or the few seconds around
// a very short one); BPM needs a longer stretch, so short selections use the 30
// seconds around them.
const analysisCache = new Map();
const analysisOf = {}; // find id -> { key, tempo, keyScope, tempoScope } or { msg }
let analysisTimer;
function scheduleAnalysis(f) {
  clearTimeout(analysisTimer);
  analysisTimer = setTimeout(() => runAnalysis(f), 350);
}
function around(start, end, min, dur) {
  if (end - start >= min) return [start, end, 'your selection'];
  const mid = (start + end) / 2;
  let a = Math.max(0, mid - min / 2), b = Math.min(dur, a + min);
  a = Math.max(0, b - min);
  return [a, b, 'the ' + Math.round(b - a) + ' seconds around your selection'];
}
function runAnalysis(f) {
  if (!f || state.openId !== f.id || !state.sel[f.id]) return;
  const t = trackOf(f), wave = t && waveIfReady(t), s = state.sel[f.id];
  if (!wave) { analysisOf[f.id] = { msg: 'Key and BPM appear once the waveform has loaded.' }; return showAnalysis(f); }
  analysisOf[f.id] = analyseSelection(t, wave, s.start, s.end);
  showAnalysis(f);
}
function analyseSelection(t, wave, start, end) {
  const R = WAVE_RATE, dur = wave.duration;
  const slice = (a, b) => wave.data.subarray(Math.floor(a * R), Math.floor(b * R));
  const [ka, kb, keyScope] = around(start, end, 3, dur);
  const [ta, tb, tempoScope] = around(start, end, 8, Math.min(dur, start + 3600));
  const tempoRange = tb - ta > 60 ? [ta, ta + 60] : [ta, tb]; // a minute is plenty for tempo
  const kk = t.url + '|k|' + ka.toFixed(2) + '-' + kb.toFixed(2), tk = t.url + '|t|' + tempoRange[0].toFixed(2) + '-' + tempoRange[1].toFixed(2);
  if (!analysisCache.has(kk)) analysisCache.set(kk, CrateAnalysis.detectKey(slice(ka, kb), R));
  if (!analysisCache.has(tk)) analysisCache.set(tk, CrateAnalysis.detectTempo(slice(tempoRange[0], tempoRange[1]), R));
  return { key: analysisCache.get(kk), tempo: analysisCache.get(tk), keyScope, tempoScope };
}
function showAnalysis(f) {
  const el = document.querySelector(`[data-analysis="${CSS.escape(f.id)}"]`);
  if (el) el.innerHTML = analysisHtml(f);
}
// "C major", "A natural minor", but mode names keep their capital: "D Dorian".
const scaleName = (n) => /^(Major|Natural|Harmonic|Melodic|Minor|Blues)/.test(n) ? n[0].toLowerCase() + n.slice(1) : n;
function analysisHtml(f) {
  const a = analysisOf[f.id];
  if (!a) return '<span class="muted small">Working out key and BPM…</span>';
  if (a.msg) return `<span class="muted small">${esc(a.msg)}</span>`;
  const sure = (c) => `<span class="sure ${c}">${c === 'high' ? 'confident' : c === 'medium' ? 'likely' : 'unsure'}</span>`;
  const k = a.key, t = a.tempo;
  const keyPart = k ? `<b>${esc(k.tonic + ' ' + scaleName(k.scale))}</b> ${sure(k.confidence)}
      <span class="muted small">${esc(k.about)}${k.relative ? ' · relative: ' + esc(k.relative) : ''}${k.confidence !== 'high' && k.alt ? ' · or ' + esc(k.alt) : ''}</span>
      <div class="muted small">Notes: <span class="mono">${k.notes.map(esc).join(' ')}</span></div>`
    : '<span class="muted small">Not enough sound to tell.</span>';
  const tempoPart = !t ? '<span class="muted small">Not enough sound to tell.</span>'
    : t.confidence === 'low' ? `<b>No steady beat</b> <span class="muted small">(free time or very loose; the closest guess is ${t.bpm})</span>`
    : `<b class="mono">${t.bpm.toFixed(1)}</b> <span class="muted small">BPM</span> ${sure(t.confidence)}
      <div class="muted small">Could also feel like ${t.half.toFixed(1)} (half time) or ${t.double.toFixed(1)} (double time)</div>`;
  return `<div class="arow"><span class="plabel">Key</span><div>${keyPart}<div class="scope">From ${esc(a.keyScope)}</div></div></div>
    <div class="arow"><span class="plabel">BPM</span><div>${tempoPart}<div class="scope">From ${esc(a.tempoScope)}, at the original speed</div></div></div>`;
}

function setSel(id, key, value) {
  const f = findById(id), s = state.sel[id];
  const d = durationOf(f) || 60;
  const v = Math.max(0, Math.min(d, Number(value)));
  // Like an MPC, the start can't pass the end (and vice versa).
  if (key === 'start') s.start = Math.min(v, s.end - MIN_SECTION_SECONDS);
  else s.end = Math.max(v, s.start + MIN_SECTION_SECONDS);
  redrawGrab(f);
  scheduleAnalysis(f);
}

function setView(f, start, end) {
  const d = durationOf(f) || 60;
  const span = Math.min(d, Math.max(MIN_SECTION_SECONDS, end - start));
  start = Math.max(0, Math.min(d - span, start));
  state.view[f.id] = { start, end: start + span };
  redrawGrab(f);
}
function zoom(f, how) {
  const s = state.sel[f.id], v = state.view[f.id], d = durationOf(f) || 60;
  const span = v.end - v.start, mid = (v.start + v.end) / 2;
  if (how === 'all') setView(f, 0, d);
  else if (how === 'sel') { const pad = (s.end - s.start) * 0.15 + 0.05; setView(f, s.start - pad, s.end + pad); }
  else if (how === 'start') setView(f, s.start - 1, s.start + 1);
  else if (how === 'end') setView(f, s.end - 1, s.end + 1);
  else if (how === 'in') setView(f, mid - span / 4, mid + span / 4);
  else if (how === 'out') setView(f, mid - span, mid + span);
}

// Redraw the waveform, markers and numbers without rebuilding the page.
function redrawGrab(f) {
  if (!f || state.openId !== f.id || !state.sel[f.id]) return;
  const q = (a) => document.querySelector(`[${a}="${CSS.escape(f.id)}"]`);
  const s = state.sel[f.id], v = state.view[f.id];
  const canvas = q('data-wave');
  if (canvas) drawWave(canvas, waveIfReady(trackOf(f)), v, s, state.playingId === f.id ? audio.currentTime : null);
  for (const [attr, val] of [['data-start', s.start], ['data-end', s.end]]) {
    const inp = q(attr);
    if (inp) inp.classList.toggle('off', val < v.start || val > v.end); // point is outside the zoomed view
    if (inp && document.activeElement !== inp) { inp.min = v.start; inp.max = v.end; inp.value = Math.min(v.end, Math.max(v.start, val)); }
    else if (inp) { inp.min = v.start; inp.max = v.end; }
  }
  const set = (attr, text) => { const el = q(attr); if (el) el.textContent = text; };
  for (const point of ['start', 'end']) {
    const field = q(`data-${point}-time`);
    if (field && !field.dataset.editing) field.value = clockMs(s[point]);
  }
  set('data-len-label', clockMs(s.end - s.start));
  set('data-view-start', clockMs(v.start)); set('data-view-end', clockMs(v.end));
  if (state.playingId === f.id) set('data-playhead', clockMs(audio.currentTime));
}
function clockMs(t) {
  const ms = Math.round(Math.max(0, t || 0) * 1000);
  return Math.floor(ms / 60000) + ':' + ((ms % 60000) / 1000).toFixed(3).padStart(6, '0');
}

// Smooth playhead, and stop exactly at the end point (timeupdate alone is too coarse).
function tick() {
  if (audio.paused) return;
  if (stopAt != null && audio.currentTime >= stopAt) { audio.pause(); stopAt = null; }
  const f = findById(state.playingId);
  if (f) redrawGrab(f);
  requestAnimationFrame(tick);
}
audio.addEventListener('playing', () => requestAnimationFrame(tick));

function crateItemFrom(f, whole, exact = false) {
  const t = trackOf(f), s = state.sel[f.id];
  if (!whole && !exact && isShort(f) && s && s.start < 0.01 && s.end >= (durationOf(f) || 0) - 0.01) whole = true;
  const start = whole ? 0 : s.start, end = whole ? (durationOf(f) || 0) : s.end;
  return {
    key: f.id + '#' + f.trackIndex + '@' + (whole ? 'all' : start.toFixed(3) + '-' + end.toFixed(3)),
    findId: f.id, title: f.tracks.length > 1 ? t.title : f.title, album: f.tracks.length > 1 ? f.title : (f.album || ''), creator: f.creator,
    sourceName: f.sourceName, pageUrl: f.pageUrl, license: f.license, track: t, start, end, whole,
    local: f.local, localFile: f.localFile
  };
}
function toggleCrate(item) {
  const i = state.crate.findIndex((c) => c.key === item.key);
  if (i >= 0) state.crate.splice(i, 1); else state.crate.push(item);
  render();
}
// Sections are only ever added here (never toggled off), so a second click can't undo the first.
function addSection(item) {
  if (state.crate.some((c) => c.key === item.key)) { toast('That section is already in your crate.'); return; }
  state.crate.push(item);
  render();
  toast('✓ Added ' + clock(item.start) + '–' + clock(item.end) + ' to your crate');
}

// A short message that pops up at the bottom of the screen for a few seconds.
const toastEl = document.createElement('div');
toastEl.className = 'toast';
toastEl.setAttribute('role', 'status');
document.body.appendChild(toastEl);
let toastTimer;
function toast(msg, ms) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), ms || 2500);
}

// ---------- Exporting ----------
async function doExport() {
  const items = state.exportItems || state.crate;
  state.exporting = { done: 0, total: items.length, message: canChooseFolder() && !hasFolder() ? 'Choose where to save…' : 'Preparing…' };
  state.exportError = '';
  render();
  try {
    const result = await exportCrate(items, { format: state.format, credits: state.credits, query: state.query },
      (done, total, message) => { state.exporting = { done, total, message }; updateExportProgress(); });
    if (state.exportItems) {
      // One section: stay on the results and just say where it went.
      Object.assign(state, { exporting: null, exportOpen: false, exportItems: null });
      const w = result.written[0], n = result.written.length;
      toast(n > 1 ? '✓ Saved ' + n + ' files in ' + result.where.name + (result.failed.length ? ' (' + result.failed.length + ' couldn\'t be saved)' : '') : w ? '✓ Saved ' + w.name + ' in ' + result.where.name : 'Couldn\'t save: ' + (result.failed[0] ? result.failed[0].error : 'unknown error'), 6000);
    } else Object.assign(state, { result, exporting: null, exportOpen: false, screen: 'done' });
  } catch (e) {
    state.exporting = null;
    // AbortError means you closed the folder window without choosing; that's not an error.
    if (e.name !== 'AbortError') state.exportError = 'Export didn\'t finish: ' + (e.message || String(e));
  }
  render();
}
function updateExportProgress() {
  const el = $('#export-progress');
  if (el && state.exporting) el.textContent = state.exporting.message + ' (' + Math.min(state.exporting.done + 1, state.exporting.total) + ' of ' + state.exporting.total + ')';
}

// ---------- Drawing the screens ----------
const ICON = {
  play: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2l10 6-10 6z" fill="currentColor"/></svg>',
  pause: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><rect x="3" y="2" width="4" height="12" fill="currentColor"/><rect x="9" y="2" width="4" height="12" fill="currentColor"/></svg>',
  logo: '<svg width="26" height="26" viewBox="0 0 28 28" aria-hidden="true"><circle cx="14" cy="14" r="12" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="14" cy="14" r="4" fill="currentColor"/></svg>',
  folder: '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3.5h4.5l1.5 1.5h7v8h-13z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>',
  search: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="6" fill="none" stroke="currentColor" stroke-width="2"/><path d="M13 13l5 5" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>'
};

// Left column, like a music app's library sidebar.
function sidebar() {
  const nav = (act, label, on, extra) => `<button class="nav${on ? ' on' : ''}" data-act="${act}">${label}${extra || ''}</button>`;
  const online = state.screen === 'results' ? SOURCES.map((s) => {
    const n = state.finds.filter((f) => f.source === s.id && playable(f)).length;
    const off = !hasKey(s);
    return `<label class="check navcheck ${off ? 'disabled' : ''}"><input type="checkbox" data-act="source" data-id="${s.id}" ${state.sourceOn[s.id] ? 'checked' : ''} ${off ? 'disabled' : ''}>
      <span>${s.name}</span><span class="muted small" data-srccount="${s.id}">${off ? 'needs key' : n}</span></label>`;
  }).join('') : '';
  // Your sample folders (js/folders.js) come first, on every screen; the archives show
  // once you've searched.
  const yours = foldersNav();
  const sources = yours || online ? `<div class="navlabel">Sources</div>${yours}${yours && online ? '<div class="navgap"></div>' : ''}${online}` : '';
  return `<nav class="side">
    <a href="#" class="brand" data-act="home">${ICON.logo}<span>Crate-Digger</span></a>
    ${nav('home', 'Home', state.screen === 'search')}
    ${nav('show-crate', 'Crate', false, state.crate.length ? `<span class="pill">${state.crate.length}</span>` : '')}
    ${communityNav()}
    ${nav('stems', 'Stem separation', state.screen === 'stems', state.stems.jobs.length ? `<span class="pill">${state.stems.jobs.length}</span>` : '')}
    ${nav('settings', 'Settings', state.settingsOpen)}
    ${sources}
  </nav>`;
}

function topbar() {
  if (state.screen === 'search') return '';
  return `<header class="top"><form class="topsearch" data-form="search">
      <label class="sr" for="q2">Search</label>
      <span class="searchicon" aria-hidden="true">${ICON.search}</span>
      <input id="q2" name="q" type="text" value="${esc(state.query)}" placeholder="Search free archives" autocomplete="off">
      <button class="primary">Dig</button></form>${speechToggle()}</header>`;
}

// Tick to look for speeches, interviews, sermons, poetry and old radio instead of music.
function speechToggle() {
  return `<label class="check speechtoggle" title="Search for talking (speeches, interviews, sermons, lectures, poetry, old radio) instead of music">
    <input type="checkbox" data-act="speech" ${state.speech ? 'checked' : ''}><span>Spoken word &amp; speeches</span></label>`;
}

function searchScreen() {
  return `<main class="home">
    <div class="logo"><img src="img/logo.svg?v=22" alt="" width="300" height="190"><div class="wordmark">Crate-Digger</div></div>
    <form class="bigsearch" data-form="search">
      <label class="sr" for="q1">Describe a sound</label>
      <span class="searchicon" aria-hidden="true">${ICON.search}</span>
      <input id="q1" name="q" type="text" value="${esc(state.query)}" placeholder="dusty 1970s jazz piano chords" autocomplete="off" autofocus>
      <button class="primary">Dig</button>
    </form>
    <div class="homeopts">${speechToggle()}<button class="chip" data-act="local-add">Or add your own files</button></div>
  </main>`;
}

// Bottom bar showing what's playing, like a music app's transport.
function playerBar() {
  const f = findById(state.lastPlayedId);
  const on = f && state.playingId === f.id && !audio.paused;
  return `<footer class="player" id="player">
    ${f ? `<button class="play" data-play="${esc(f.id)}" aria-label="${on ? 'Pause' : 'Play'}">${on ? ICON.pause : ICON.play}</button>
      <div class="pinfo"><div class="ptitle">${esc(f.title)}</div><div class="meta">${esc([f.sourceName, f.creator].filter(Boolean).join(' · '))}</div></div>
      <div class="progress"><div data-progress="${esc(f.id)}"></div></div>`
    : '<span class="muted small">Press play on anything to hear it here.</span>'}
  </footer>`;
}
function updatePlayer() { const p = $('#player'); if (p) p.outerHTML = playerBar(); }

// A small tag saying, at a glance, whether a sound is OK to use in a beat you release.
const LIC_TAGS = { clear: "OK to release", credit: "OK with credit", limited: "Non-commercial", unclear: "License unclear" };
function licTag(l) {
  if (!l) return "";
  return `<span class="lic ${l.tier}" title="${esc(l.note)}">${LIC_TAGS[l.tier] || l.label}</span>`;
}

function resultRow(f) {
  const d = durationOf(f);
  const meta = f.meta != null ? esc(f.meta) : [f.sourceName, f.creator, f.year, f.packCount ? (f.tracks.length || f.packCount) + ' sounds' : f.tracks.length > 1 ? f.tracks.length + ' tracks' : '']
    .filter(Boolean).map(esc).join(' · ');
  const open = state.openId === f.id;
  const id = esc(f.id);
  const inCrate = state.crate.some((c) => c.findId === f.id);
  // Every result looks the same: play, title and source, a small waveform, the length.
  // Clicking the row opens the trim panel underneath it.
  return `<div class="row${open ? ' open' : ''}" data-row="${id}">
    <div class="rowmain" data-act="grab" data-id="${id}" role="button" tabindex="0" aria-expanded="${open}">
      <button class="play" data-play="${id}" aria-label="Play">${ICON.play}</button>
      <div class="info">
        <div class="title">${esc(f.title)}</div>
        <div class="meta">${licTag(f.license)}${meta}</div>
        <div data-status="${id}" class="status${statusOf[f.id] && statusOf[f.id].isError ? ' warn' : ''}">${esc(statusOf[f.id] ? statusOf[f.id].msg : '')}</div>
      </div>
      <div class="mini" title="Click to play from here">
        <canvas data-mini="${id}" aria-hidden="true"></canvas>
        <div class="miniprog" data-progress="${id}"></div>
      </div>
      <span class="len mono">${d ? clock(d) : (f.resolved ? '' : '…')}</span>
      <span class="incrate">${inCrate ? '✓ In crate' : ''}</span>
      <span class="chev" aria-hidden="true">${open ? '▴' : '▾'}</span>
    </div>
    ${open ? grabPanel(f) : ''}
  </div>`;
}

function grabPanel(f) {
  if (!f.resolved) return '<div class="grab muted">Loading tracks…</div>';
  ensureSel(f);
  const s = state.sel[f.id], v = state.view[f.id];
  const id = esc(f.id);
  // Sample packs group their sounds by folder (Kicks, Loops/90bpm…).
  const option = (t, i) => `<option value="${i}" ${i === f.trackIndex ? 'selected' : ''}>${esc(t.title)}${t.duration ? ' (' + clock(t.duration) + ')' : ''}</option>`;
  let options = '';
  if (f.tracks.some((t) => t.folder)) {
    let folder = null;
    f.tracks.forEach((t, i) => {
      if (t.folder !== folder) { options += (folder !== null ? '</optgroup>' : '') + `<optgroup label="${esc(t.folder || f.title)}">`; folder = t.folder; }
      options += option(t, i);
    });
    options += '</optgroup>';
  } else options = f.tracks.map(option).join('');
  const tracks = f.tracks.length > 1 ? `<label class="field">${f.packCount ? 'Sound' : 'Track'}
      <select data-act="track" data-id="${id}">${options}</select></label>` : '';
  const nudges = (which) => [['nudge-big-back', '«', '-0.1 s'], ['nudge-back', '‹', '-0.01 s'], ['nudge-fwd', '›', '+0.01 s'], ['nudge-big-fwd', '»', '+0.1 s']]
    .map(([act, sym, amt]) => `<button class="nudge" data-act="${act}" data-which="${which}" data-id="${id}" title="Move ${which} ${amt}" aria-label="Move ${which} ${amt}">${sym}</button>`).join('');
  const timeField = (point, label) => `<input type="text" class="mono trim-time" data-trim-time="${point}" data-${point}-time="${id}" data-id="${id}" aria-label="${label} time" value="${clockMs(s[point])}">`;
  const zooms = [['all', 'Whole clip'], ['sel', 'Selection'], ['start', 'Start'], ['end', 'End'], ['out', '−'], ['in', '+']]
    .map(([how, label]) => `<button class="chip" data-act="zoom" data-how="${how}" data-id="${id}"${how === 'in' ? ' aria-label="Zoom in"' : how === 'out' ? ' aria-label="Zoom out"' : ''}>${label}</button>`).join('');
  return `<div class="grab">
    <div class="grabhead"><strong>Grab a section</strong>
      <span class="muted small">Drag the start bar (tab at top) and end bar (tab at bottom). Click the waveform to listen from any spot. Space bar plays from the start bar and stops.</span>
      ${f.local ? `<span class="muted small srclink">${esc(f.localFile)}</span>` : `<a class="muted small srclink" href="${esc(f.pageUrl)}" target="_blank" rel="noopener">View on ${esc(f.sourceName)} ↗</a>`}</div>
    ${tracks}
    <div class="wavebox">
      <canvas class="wave" data-wave="${id}" aria-label="Waveform. Click to play from that point."></canvas>
      <input type="range" class="marker start" data-start="${id}" aria-label="Start point" step="0.001" min="${v.start}" max="${v.end}" value="${s.start}">
      <input type="range" class="marker end" data-end="${id}" aria-label="End point" step="0.001" min="${v.start}" max="${v.end}" value="${s.end}">
      <div class="wavemsg" data-wavemsg="${id}">${esc(state.waveMsg[f.id] || '')}</div>
    </div>
    <div class="viewbar">
      <span class="mono small muted" data-view-start="${id}">${clockMs(v.start)}</span>
      <span class="zooms"><span class="muted small">Zoom</span>${zooms}</span>
      <span class="mono small muted" data-view-end="${id}">${clockMs(v.end)}</span>
    </div>
    <div class="points">
      <div class="point"><span class="plabel">Start</span>${timeField('start', 'Start')}${nudges('start')}
        <button class="chip" data-act="mark-start" data-id="${id}">Set to playhead</button></div>
      <div class="point"><span class="plabel">End</span>${timeField('end', 'End')}${nudges('end')}
        <button class="chip" data-act="mark-end" data-id="${id}">Set to playhead</button></div>
      <div class="point"><span class="plabel">Length</span><b class="mono" data-len-label="${id}">${clockMs(s.end - s.start)}</b>
        <span class="muted small">Playhead <span class="mono" data-playhead="${id}">0:00.000</span></span></div>
    </div>
    <div class="analysis" data-analysis="${id}">${analysisHtml(f)}</div>
    <div class="buttons">
      <button class="secondary" data-act="play-section" data-id="${id}">${ICON.play} Play from start</button>
      <button class="secondary" data-act="play-end" data-id="${id}">${ICON.play} Play end</button>
      <button class="secondary" data-act="stop" data-id="${id}">Stop</button>
      <button class="secondary push" data-act="separate" data-id="${id}" title="Split this section into vocals, drums, bass and the rest, with mix[flow]">Separate stems</button>
      ${saveTo.sliceLab ? `<button class="${saveTo.sliceLabDig ? 'primary' : 'secondary'}" data-act="slicelab-section" data-id="${id}">${sliceLabActionLabel()}</button>` : ''}
      ${state.live ? `<button class="secondary" data-act="live-section" data-id="${id}">Send to ${dawName()}</button>` : ''}
      <button class="secondary" data-act="export-one" data-id="${id}">Export section</button>
      ${f.local ? `<button class="secondary" data-act="add-whole" data-id="${id}">${state.crate.some((c) => c.findId === f.id && c.whole) ? '✓ Whole file in crate' : 'Add whole file'}</button>` : ''}
      <button class="primary" data-act="add-section" data-id="${id}">Add section to crate</button>
      <button class="primary workshop-import" data-act="workshop-section" data-id="${id}" ${workshopDig.busy ? 'disabled' : ''}>${workshopDig.busy ? 'Sending…' : 'Send to File Library'}</button>
    </div>
  </div>`;
}

function resultsScreen() {
  const visible = state.finds.filter((f) => state.sourceOn[f.source] && playable(f));
  const body = state.loading ? '<p class="muted">Digging…</p>'
    : !state.query ? (state.mine.length ? '' : '<p class="muted">Search above to dig for sounds.</p>')
    : visible.length ? visible.map(resultRow).join('')
    : '<p class="muted">Nothing found. Try fewer or simpler words, like "jazz piano".</p>';
  const mine = state.mine.length ? `<div class="listhead"><h1>Your files</h1><span class="muted">${state.mine.length} from your computer</span>
      <button class="chip push" data-act="local-add">Add more…</button></div>
      <div class="minelist">${state.mine.map(resultRow).join('')}</div>` : '';
  return `<div class="results">
    <main class="list">
      ${mine}
      ${state.query || !state.mine.length ? `<div class="listhead"><h1 data-findcount>${state.loading ? 'Digging' : !state.query ? 'No search yet' : visible.length + ' finds'}</h1>${state.query ? `<span class="muted">for “${esc(state.query)}”${state.speech ? ' · spoken word' : ''}</span>` : ''}</div>` : ''}
      ${state.errors.map((e) => `<p class="warn">${esc(e)}</p>`).join('')}
      ${body}
    </main>
    ${crateColumn()}
  </div>`;
}

function crateColumn() {
  return `<aside class="crate" id="crate">
    <h2 class="display">Your crate</h2>
    ${state.crate.length ? '' : '<p class="muted">Empty. Add loops or grab sections of records and they land here. You can also drop audio files from your computer onto the window.</p>'}
    ${state.crate.map((c, i) => `<div class="crateitem"><div class="ci">
        <div class="cititle">${esc(c.title)}</div>
        <div class="meta">${c.local && !c.stem ? 'your file · ' : ''}${c.stem ? esc(c.stem) + ' stem · ' + (c.sectionWhole ? clock(c.end - c.start) : 'section ' + clock(c.start) + '–' + clock(c.end)) : c.whole ? clock(c.end) : 'section ' + clock(c.start) + '–' + clock(c.end)}</div></div>
        <button class="x" data-act="remove" data-i="${i}" aria-label="Remove from crate">×</button></div>`).join('')}
    <button class="secondary wide" data-act="local-add">Add your own files…</button>
    ${state.live ? liveBox() : ''}
    ${state.crate.some((c) => !c.stem) ? `<button class="secondary wide" data-act="stems">Separate stems…</button>` : ''}
    ${state.crate.length ? `<button class="primary wide" data-act="open-export">Export ${state.crate.length} sample${state.crate.length > 1 ? 's' : ''}</button>` : ''}
  </aside>`;
}

// ---------- Send to Live / your DAW (only inside the Live device or the plugin) ----------
// In the Live device, sounds become clips on its track. In the VST3/AU plugin, they go
// into the strip at the bottom of the plugin window, to drag into any track.
const dawName = () => (state.host === 'plugin' ? 'DAW' : 'Live');
function liveBox() {
  const n = state.crate.length;
  if (state.host === 'plugin') return `<div class="livebox">
    <p class="muted small">Send to DAW puts sounds in the strip at the bottom of this window. Drag them from there into any track.</p>
    ${n ? `<button class="secondary wide" data-act="live-all">Send ${n} to DAW</button>` : ''}
  </div>`;
  return `<div class="livebox">
    <label class="field small">Send to Live puts clips
      <select data-act="live-where">
        <option value="session" ${state.liveWhere === 'session' ? 'selected' : ''}>in the next empty Session slot</option>
        <option value="arrangement" ${state.liveWhere === 'arrangement' ? 'selected' : ''}>in the Arrangement, at the playhead</option>
      </select></label>
    ${n ? `<button class="secondary wide" data-act="live-all">Send ${n} to Live</button>` : ''}
  </div>`;
}

// Cut the sound, hand the WAV to the helper, and say where it went. In the plugin, the
// plugin window is told about the file so it can offer it for dragging.
async function sendToLive(item, i) {
  toast('Sending “' + item.title + '” to ' + dawName() + '…');
  try {
    const { wav } = await renderSection(item, FORMATS[state.format]);
    const name = fileName(i || 0, item).replace(/^\d+_/, '');
    const clip = item.title + (item.stem ? ' [' + item.stem + ']' : '') + (item.stem ? (item.sectionWhole ? '' : ' ' + clock(item.start) + '-' + clock(item.end)) : item.whole ? '' : ' ' + clock(item.start) + '-' + clock(item.end));
    const qs = new URLSearchParams({ name, clip, where: state.liveWhere, folder: safeName(state.query || 'crate-digger', 60) });
    const res = await fetch('api/send?' + qs, { method: 'POST', body: wav });
    const r = await res.json().catch(() => ({ ok: false, message: 'The device didn\'t answer (HTTP ' + res.status + ').' }));
    if (r.ok && r.file && state.host === 'plugin' && window.__JUCE__ && window.__JUCE__.backend) window.__JUCE__.backend.emitEvent('crateDiggerDrag', { file: r.file, name: clip });
    toast(r.ok ? '✓ ' + item.title + ': ' + r.message : 'Not sent to ' + dawName() + ': ' + r.message, 6000);
    return r.ok;
  } catch (e) {
    toast('Not sent to ' + dawName() + ': ' + (e.message || String(e)), 6000);
    return false;
  }
}
const sliceLabActionLabel = () => saveTo.sliceLabDig ? 'Send to Edit' : 'Open in SliceLab';
let sendingToSliceLab = false;
async function openInSliceLab(item, source = item) {
  if (sendingToSliceLab) return;
  sendingToSliceLab = true;
  toast('Preparing “' + item.title + '” for SliceLab…');
  try {
    const { wav, approximate } = await renderSection(item, FORMATS.wav48);
    const sourceWave = waveIfReady(source.track);
    let analysis;
    if (sourceWave) {
      analysis = analyseSelection(source.track, sourceWave, source.start, source.end || sourceWave.duration);
    } else {
      const buffer = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(await wav.arrayBuffer());
      const data = mixToMono(buffer);
      analysis = {
        key: CrateAnalysis.detectKey(data.subarray(0, WAVE_RATE * 60), WAVE_RATE),
        tempo: CrateAnalysis.detectTempo(data.subarray(0, WAVE_RATE * 60), WAVE_RATE)
      };
    }
    const { key, tempo } = analysis;
    const credit = creditsText([item], '')
      + (key ? '\nDetected source key: ' + key.tonic + ' ' + scaleName(key.scale) : '')
      + (tempo && tempo.confidence !== 'low' ? '\nDetected source BPM: ' + tempo.bpm : '');
    const stemLabel = item.stem ? ' [' + item.stem + ']' : '';
    const trimmed = item.stem ? !item.sectionWhole : !item.whole;
    const range = saveTo.sliceLabDig && trimmed ? ' (' + clockMs(item.start) + '–' + clockMs(item.end) + ')' : '';
    const metadata = {
      version: 1,
      title: item.title.slice(0, 300 - stemLabel.length - range.length) + stemLabel + range,
      bpm: tempo && tempo.confidence !== 'low' ? tempo.bpm : 0,
      key: key ? key.key : '',
      credit: credit.slice(0, 3500)
    };
    const result = await helperPost('slicelab', null, new Blob([JSON.stringify(metadata), '\n', wav]));
    if (!result.ok) throw new Error(result.says || 'The transfer did not complete.');
    if (saveTo.sliceLabDig) { stopAudio(); stemStop(); }
    toast((saveTo.sliceLabDig ? 'Loading onto the pads…'
      : 'Sent to SliceLab. If it isn’t open yet, choose Crate-Digger → Receive Sample on the Edit page.')
      + (approximate ? ' The source required approximate trimming.' : ''), 6500);
  } catch (e) {
    toast('Couldn’t send to SliceLab: ' + e.message, 6500);
  } finally {
    sendingToSliceLab = false;
  }
}

async function sendAllToLive() {
  const items = state.crate.slice();
  let ok = 0;
  for (let i = 0; i < items.length; i++) if (await sendToLive(items[i], i)) ok++;
  if (ok === items.length) toast('✓ Sent ' + ok + ' to ' + dawName() + (state.host === 'plugin' ? '. Drag them from the strip below.' : ''));
}

function exportDialog() {
  if (!state.exportOpen) return '';
  const busy = !!state.exporting;
  const n = (state.exportItems || state.crate).length;
  return `<div class="overlay"><div class="dialog" role="dialog" aria-label="Export">
    <h2 class="display">${state.exportItems && state.exportItems[0].stem ? 'Export ' + n + ' stem' + (n === 1 ? '' : 's') : state.exportItems ? 'Export this section' : 'Export ' + n + ' sample' + (n === 1 ? '' : 's')}</h2>
<div class="field">Save to
  <div class="saveto"><span class="mono">${esc(canChooseFolder() ? folderLabel() || 'No folder yet' : 'Downloads')}</span>
    ${canChooseFolder() ? `<button class="chip" data-act="change-folder" ${busy ? 'disabled' : ''}>${hasFolder() ? 'Change…' : 'Choose…'}</button>` : ''}</div></div>
<p class="muted small">${!canChooseFolder()
  ? 'This browser can\'t save into a folder, so the WAV files go to your <b>Downloads</b> folder. (Google Chrome and the Crate-Digger app save straight into a folder you pick.)'
  : hasFolder() ? 'The files go straight into this folder, next to anything already there. It stays your export folder until you change it.'
  : 'You\'ll pick a folder (it starts in your Music folder). The files go straight into it, and Crate-Digger remembers it for next time.'}</p>
    <fieldset><legend>Format</legend>
      ${Object.entries(FORMATS).map(([id, f]) => `<label class="check"><input type="radio" name="fmt" data-act="format" value="${id}" ${state.format === id ? 'checked' : ''}><span>${f.label}${id === 'wav44' ? ' (works on MPCs and most samplers)' : ''}</span></label>`).join('')}
    </fieldset>
    <label class="check"><input type="checkbox" data-act="credits" ${state.credits ? 'checked' : ''}><span>Include credits.txt (where each sample came from)</span></label>
    ${busy ? `<p id="export-progress" class="muted">${esc(state.exporting.message)}</p>` : ''}
    ${state.exportError ? `<p class="warn">${esc(state.exportError)}</p>` : ''}
    <div class="buttons end">
      <button class="secondary" data-act="close-export" ${busy ? 'disabled' : ''}>Cancel</button>
      <button class="primary" data-act="do-export" ${busy ? 'disabled' : ''}>${busy ? 'Exporting…' : (!canChooseFolder() ? 'Export to Downloads' : hasFolder() ? 'Export' : 'Choose folder and export')}</button>
    </div>
  </div></div>`;
}

function settingsDialog() {
  if (!state.settingsOpen) return '';
  return `<div class="overlay"><form class="dialog" data-form="settings">
    <h2 class="display">Settings</h2>
    <label class="field">Freesound API key
      <input type="text" name="fskey" value="${esc(state.freesoundKey)}" autocomplete="off" spellcheck="false"></label>
    <p class="muted small">Freesound has thousands of free loops and one-shots. To search it, make a free account at freesound.org, then go to freesound.org/apiv2/apply to get a key and paste it here. It's saved only on this computer.</p>
    <label class="field">Europeana API key
      <input type="text" name="eukey" value="${esc(state.europeanaKey)}" autocomplete="off" spellcheck="false"></label>
    <p class="muted small">Europeana has openly licensed recordings from Europe's libraries, archives and radio stations. To search it, ask for a free key at pro.europeana.eu/page/get-api (it's emailed to you), then paste it here. It's saved only on this computer.</p>
    ${communityBase() ? `<label class="field">Community reviewer key
      <input type="text" name="cmkey" value="${esc(cm.adminKey)}" autocomplete="off" spellcheck="false"></label>
    <p class="muted small">Only for the person who runs Crate-Digger's Community packs: with the key, Community gets a Review screen for new packs, reports and invite codes. Everyone else can leave this empty.</p>` : ''}
    <div class="field">Sound check
      <div class="buttons"><button type="button" class="secondary" data-act="test-beep">Play test beep</button>
      <span class="muted small">No beep? Check your Mac's volume, and that this Chrome tab isn't muted.</span></div></div>
    <div class="buttons end"><button type="button" class="secondary" data-act="close-settings">Cancel</button><button class="primary">Save</button></div>
  </form></div>`;
}

function doneScreen() {
  const r = state.result;
  return `<main class="done">
    <h1>Crate exported</h1>
    <p class="muted">${r.where.kind === 'downloads'
      ? 'The WAV files are in your <b>Downloads</b> folder. Copy them to your SD card, MPC or DAW.'
      : 'Saved into your export folder. The next export goes there too.'}</p>
    <div class="tree">
      <div class="accent">${esc(r.where.kind === 'downloads' ? 'Downloads' : r.folder)}/</div>
      ${r.written.map((w) => `<div>${esc(w.name)}${w.approximate ? ' <span class="muted">(±1s padding)</span>' : ''}</div>`).join('')}
      ${state.credits ? '<div class="muted">credits.txt</div>' : ''}
      ${r.failed.map((w) => `<div class="warn">${esc(w.name)}: couldn't save (${esc(w.error)})</div>`).join('')}
    </div>
    <div class="buttons"><button class="primary" data-act="new-dig">New dig</button></div>
  </main>`;
}

function render() {
  const focusId = document.activeElement && document.activeElement.id;
  app.innerHTML = `<div class="shell">${sidebar()}<div class="main">${topbar()}` +
    (state.screen === 'search' ? searchScreen() : state.screen === 'done' ? doneScreen() : state.screen === 'stems' ? stemsScreen() : state.screen === 'folder' ? folderScreen() : state.screen === 'community' ? communityScreen() : resultsScreen()) +
    `</div></div>` + playerBar() + exportDialog() + settingsDialog();
  refreshPlayButtons();
  if (state.screen === 'stems') { drawStemThumbs(); refreshStemButtons(); }
  if (focusId && document.getElementById(focusId)) document.getElementById(focusId).focus();
  if (state.openId) redrawGrab(findById(state.openId));
  hookThumbs();
}
// Keep the waveforms sharp when the window is resized.
window.addEventListener('resize', () => { if (state.screen === 'stems') drawStemThumbs(); if (state.openId) redrawGrab(findById(state.openId)); hookThumbs(); });

// Small waveforms in the list load as their rows scroll into view.
const thumbObserver = new IntersectionObserver((entries) => {
  for (const en of entries) if (en.isIntersecting) { thumbObserver.unobserve(en.target); requestThumb(en.target.dataset.mini); }
}, { rootMargin: '300px' });
function hookThumbs() {
  document.querySelectorAll('canvas[data-mini]').forEach((c) => {
    const f = findById(c.dataset.mini), t = f && trackOf(f);
    if (t && thumbs.has(t.url)) drawThumb(c, thumbs.get(t.url));
    else { drawThumb(c, null); if (f && f.resolved) thumbObserver.observe(c); }
  });
}
function requestThumb(id) {
  const f = findById(id), t = f && trackOf(f);
  if (!t) return;
  wantThumb(t, () => {
    const f2 = findById(id);
    if (!f2 || trackOf(f2) !== t) return;
    document.querySelectorAll(`canvas[data-mini="${CSS.escape(id)}"]`).forEach((c) => drawThumb(c, thumbs.get(t.url)));
    // Sounds whose length wasn't known (your folders) learn it from the thumbnail.
    const len = t.duration && document.querySelector(`[data-row="${CSS.escape(id)}"] .len`);
    if (len && !len.textContent.trim()) len.textContent = clock(t.duration);
  });
}
function resetTrimTime(field) {
  const selection = state.sel[field.dataset.id];
  delete field.dataset.editing;
  field.removeAttribute('aria-invalid');
  if (selection) field.value = clockMs(selection[field.dataset.trimTime]);
}

app.addEventListener('focusin', (e) => {
  if (e.target.dataset.trimTime) e.target.select();
});
app.addEventListener('focusout', (e) => {
  if (e.target.dataset.trimTime) resetTrimTime(e.target);
});

app.addEventListener('keydown', (e) => {
  const field = e.target;
  const { id, trimTime: point } = field.dataset;
  if (point) {
    if (e.isComposing || (e.key !== 'Enter' && e.key !== 'Escape')) return;
    e.preventDefault();
    if (e.key === 'Escape') {
      resetTrimTime(field);
      field.select();
      return;
    }
    const f = findById(id), selection = state.sel[id];
    if (!f || !selection) return;
    const text = field.value.trim();
    const value = text === clockMs(selection[point]) ? selection[point] : parseTime(text);
    const duration = durationOf(f) || 60;
    const valid = Number.isFinite(value) && value >= 0 && value <= duration && (
      point === 'start' ? value <= selection.end - MIN_SECTION_SECONDS : value >= selection.start + MIN_SECTION_SECONDS
    );
    if (valid) {
      setSel(id, point, value);
      resetTrimTime(field);
    } else {
      field.dataset.editing = 'true';
      field.setAttribute('aria-invalid', 'true');
      toast('Enter a time within the recording and leave at least 0.05 seconds between Start and End.');
    }
    field.select();
    return;
  }
  if (e.key === 'Enter' && e.target.classList.contains('rowmain')) { e.preventDefault(); openGrab(e.target.dataset.id); }
});
// Take an unplayable result off the screen without redrawing everything (so a marker
// you are dragging is not interrupted), and fix the counts.
function dropRow(f, row) {
  if (state.openId === f.id) { render(); return; }
  row.remove();
  const n = state.finds.filter((x) => state.sourceOn[x.source] && playable(x)).length;
  const h = document.querySelector('[data-findcount]');
  if (!n || !h) { render(); return; }
  h.textContent = n + ' finds';
  const c = document.querySelector(`[data-srccount="${f.source}"]`);
  if (c) c.textContent = state.finds.filter((x) => x.source === f.source && playable(x)).length;
}
function updateRow(f) {
  const row = document.querySelector(`[data-row="${CSS.escape(f.id)}"]`);
  if (!row) return;
  // Results that turn out to have no playable audio are dropped from the list.
  if (!playable(f)) { dropRow(f, row); return; }
  if (state.openId === f.id) return;
  const tmp = document.createElement('div');
  tmp.innerHTML = resultRow(f);
  row.replaceWith(tmp.firstElementChild);
  refreshPlayButtons();
  hookThumbs();
}

// ---------- Listening for clicks and typing ----------
app.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  if (form.dataset.form === 'search') { state.query = form.q.value; dig(); }
  if (form.dataset.form === 'settings') {
    state.freesoundKey = form.fskey.value.trim();
    workshopDig.write('freesoundKey', state.freesoundKey);
    state.europeanaKey = form.eukey.value.trim();
    workshopDig.write('europeanaKey', state.europeanaKey);
    if (form.cmkey) {
      cm.adminKey = form.cmkey.value.trim();
      if (cm.adminKey) workshopDig.write('communityKey', cm.adminKey); else workshopDig.write('communityKey','');
      cm.review = null;
    }
    state.settingsOpen = false; render();
  }
});

app.addEventListener('click', (e) => {
  if (e.target.dataset.trimTime) {
    e.target.select();
    return;
  }
  const playBtn = e.target.closest('[data-play]');
  if (playBtn) { togglePlay(playBtn.dataset.play); return; }
  // Clicking the waveform plays from that spot.
  const wave = e.target.closest('[data-wave]');
  if (wave) {
    const wid = wave.dataset.wave, v = state.view[wid];
    const r = wave.getBoundingClientRect();
    togglePlay(wid, 'at', v.start + (e.clientX - r.left) / r.width * (v.end - v.start));
    return;
  }
  // Clicking a small waveform in the list plays from that spot.
  const mini = e.target.closest('.mini');
  if (mini) {
    const c = mini.querySelector('[data-mini]'), mf = findById(c.dataset.mini), md = mf && durationOf(mf);
    const r = mini.getBoundingClientRect();
    if (md) togglePlay(mf.id, 'at', (e.clientX - r.left) / r.width * md); else togglePlay(c.dataset.mini);
    return;
  }
  const el = e.target.closest('[data-act]');
  if (!el || el.tagName === 'INPUT' || el.tagName === 'SELECT') return;
  if (el.dataset.act.startsWith('cm-')) { communityClick(el); return; }
  const id = el.dataset.id, f = id && findById(id);
  switch (el.dataset.act) {
    case 'home': e.preventDefault(); stopAudio(); state.screen = 'search'; render(); break;
    case 'settings': state.settingsOpen = true; render(); break;
    case 'results': state.screen = 'results'; render(); break;
    case 'close-settings': state.settingsOpen = false; render(); break;
    case 'test-beep': {
      const ctx = new AudioContext(), osc = ctx.createOscillator(), gain = ctx.createGain();
      osc.frequency.value = 440; gain.gain.value = 0.2;
      osc.connect(gain).connect(ctx.destination); osc.start(); osc.stop(ctx.currentTime + 0.6);
      osc.onended = () => ctx.close();
      break;
    }
    case 'show-crate':
      if (state.screen !== 'results' && state.screen !== 'folder' && state.screen !== 'community') { state.screen = 'results'; render(); }
      $('#crate') && $('#crate').scrollIntoView({ behavior: 'smooth' }); break;
    case 'grab': openGrab(id); break;
    case 'add-whole': toggleCrate(crateItemFrom(f, true)); if (state.crate.some((c) => c.findId === f.id && c.whole)) toast('✓ Added the whole file to your crate'); break;
    case 'add-section': addSection(crateItemFrom(f, false)); break;
    case 'workshop-section': if (f && state.sel[f.id]) sendSectionToWorkshop(crateItemFrom(f, false, true)); break;
    case 'slicelab-section': if (f && state.sel[f.id]) openInSliceLab(crateItemFrom(f, false)); break;
    case 'live-section': sendToLive(crateItemFrom(f, false)); break;
    case 'live-whole': sendToLive(crateItemFrom(f, true)); break;
    case 'live-all': sendAllToLive(); break;
    case 'mark-start': setSel(id, 'start', state.playingId === id ? audio.currentTime : 0); break;
    case 'mark-end': setSel(id, 'end', state.playingId === id ? audio.currentTime : (durationOf(f) || 8)); break;
    case 'play-section': togglePlay(id, 'section'); break;
    case 'play-end': togglePlay(id, 'end'); break;
    case 'stop': stopAudio(); redrawGrab(f); break;
    case 'nudge-big-back': case 'nudge-back': case 'nudge-fwd': case 'nudge-big-fwd': {
      const which = el.dataset.which;
      setSel(id, which, state.sel[id][which] + NUDGE[el.dataset.act]);
      break;
    }
    case 'zoom': zoom(f, el.dataset.how); break;
    case 'remove': state.crate.splice(Number(el.dataset.i), 1); render(); break;
    case 'export-one': state.exportItems = [crateItemFrom(f, false)]; state.exportOpen = true; state.exportError = ''; render(); break;
    case 'open-export': state.exportItems = null; state.exportOpen = true; state.exportError = ''; render(); break;
    case 'close-export': state.exportOpen = false; state.exportItems = null; render(); break;
    case 'do-export': doExport(); break;
    case 'change-folder':
      chooseExportFolder().then(() => render()).catch((err) => { if (err.name !== 'AbortError') { state.exportError = err.message; render(); } });
      break;
    case 'local-add': pickLocalFiles(el.dataset.to); break;
    case 'folder-add': folderAdd(); break;
    case 'folder-open': folderOpen(id); break;
    case 'folder-refresh': folderOpen(id, true); break;
    case 'folder-remove': folderRemove(id); break;
    case 'folder-more': folderMore(); break;
    case 'separate': stemsAdd(crateItemFrom(f, false)); break;
    case 'copy-link':
      navigator.clipboard.writeText(location.origin)
        .then(() => toast('Link copied. Paste it into Chrome\'s address bar.'))
        .catch(() => toast('Type ' + location.origin + ' into Chrome\'s address bar.'));
      break;
    default: if (el.dataset.act.startsWith('stem')) stemsAct(el.dataset.act, el, e); break;
    case 'new-dig': Object.assign(state, { screen: 'search', crate: [], finds: [], result: null, folder: '' }); render(); break;
  }
});

app.addEventListener('input', (e) => {
  const t = e.target;
  if (t.dataset.trimTime) {
    t.dataset.editing = 'true';
    t.removeAttribute('aria-invalid');
    return;
  }
  if (t.dataset.start) setSel(t.dataset.start, 'start', t.value);
  if (t.dataset.end) setSel(t.dataset.end, 'end', t.value);
  if (t.dataset.act === 'folder') state.folder = t.value;
  if (t.dataset.act === 'folder-filter') folderFilterInput(t.value);
  if (t.dataset.act && t.dataset.act.startsWith('cm-')) communityInput(t);
  if (t.name === 'q') state.query = t.value;
});

app.addEventListener('change', (e) => {
  const t = e.target, act = t.dataset.act;
  if (act && act.startsWith('stem')) stemsChange(t);
  if (act && act.startsWith('cm-')) communityChange(t);
  if (act === 'speech') { state.speech = t.checked; if (state.screen === 'results' && state.query.trim()) dig(); else render(); }
  if (act === 'source') { state.sourceOn[t.dataset.id] = t.checked; render(); }
  if (act === 'format') state.format = t.value;
  if (act === 'credits') state.credits = t.checked;
  if (act === 'live-where') state.liveWhere = t.value;
  if (act === 'track') {
    const f = findById(t.dataset.id);
    if (state.playingId === f.id) stopAudio();
    f.trackIndex = Number(t.value);
    delete state.sel[f.id];
    delete state.view[f.id];
    render();
    startWave(f);
  }
});

render();
notifyWorkshop({ type: 'workshop:dig-ready' });

// Inside the Max for Live device or the plugin, the helper answers /api/live, and the
// Send to Live (or Send to DAW) buttons appear.
fetch('api/live').then((r) => (r.ok ? r.json() : null)).then((j) => { if (j && j.live) { state.live = true; state.host = j.host || 'live'; render(); } }).catch(() => {});

// Wheel zoom centers on the selected section. Horizontal scrolling and Shift pan.
app.addEventListener('wheel', (e) => {
  const box = e.target.closest('.wavebox');
  if (!box) return;
  const canvas = box.querySelector('[data-wave]'), f = canvas && findById(canvas.dataset.wave);
  const v = f && state.view[f.id], s = f && state.sel[f.id];
  if (!v || !s) return;
  e.preventDefault();
  const span = v.end - v.start;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 160 : 1;
  const vertical = e.deltaY * unit;
  const sideways = e.shiftKey ? vertical : e.deltaX * unit;
  if (Math.abs(sideways) > Math.abs(vertical) || e.shiftKey) {
    const shift = sideways / Math.max(1, canvas.getBoundingClientRect().width) * span;
    setView(f, v.start + shift, v.end + shift);
    return;
  }
  if (!vertical) return;
  const delta = Math.max(-320, Math.min(320, vertical));
  const center = (s.start + s.end) / 2;
  const next = Math.max(MIN_SECTION_SECONDS, span * Math.exp(delta * (e.ctrlKey ? 0.01 : 0.003)));
  setView(f, center - next / 2, center + next / 2);
}, { passive: false });

// Space bar, like Ableton: press it to play from the start point (the start bar of the
// open result's selection, or the beginning of the last sound you heard); press it while
// playing to stop. Double-press to jump back and play from the start point again.
document.addEventListener('keydown', (e) => {
  if (e.key !== ' ') return;
  const t = e.target, tag = t.tagName;
  // Typing a space in a search box or settings field stays normal typing.
  if (t.isContentEditable || tag === 'TEXTAREA' || tag === 'SELECT' || (tag === 'INPUT' && !/^(range|checkbox|radio|button)$/.test(t.type))) return;
  if (state.exportOpen || state.settingsOpen) return;
  e.preventDefault(); // don't scroll the page or press the focused button
  if (e.repeat) return;
  spaceBar();
});
const DOUBLE_PRESS_MS = 350;
let lastSpace = { at: 0, started: false };
function spaceBar() {
  const now = performance.now();
  const double = lastSpace.started && now - lastSpace.at < DOUBLE_PRESS_MS; // 2nd press right after one that started playing
  const playing = state.screen === 'stems' ? stemPlaying && !stemAudio.paused : state.playingId && !audio.paused;
  if (playing && !double) { lastSpace = { at: now, started: false }; if (state.screen === 'stems') stemSpace('stop'); else { audio.pause(); stopAt = null; } return; }
  lastSpace = { at: now, started: true };
  if (state.screen === 'stems') { stemSpace('start'); return; }
  const id = state.openId;
  if (id && state.sel[id]) { togglePlay(id, 'section'); return; }
  if (state.lastPlayedId) togglePlay(state.lastPlayedId, 'at', 0);
}

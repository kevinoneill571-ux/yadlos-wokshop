// Stem separation: send a section to the engine of the mix[flow] app on this Mac, then
// listen to the stems, pick the ones you want, and export them like any other sample.
// The engine runs on this Mac through Crate-Digger's own server (server.rb / stems.rb,
// the Live device's helper, or the Mac app): see live/stems-host.js.
//
// state.stems = { engine, jobs }. Each job is one section:
//   { key, item, model, state: ready|preparing|running|done|failed, stage, done, serverId,
//     stems: [{ name, rms, keep, url, peaks }], says }

const STEM_ORDER = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'];
const STEM_LABEL = { vocals: 'Vocals', drums: 'Drums', bass: 'Bass', guitar: 'Guitar', piano: 'Piano', other: 'Other (everything else)' };
const STEM_REALTIME = { htdemucs_ft: 2.7, htdemucs: 9, htdemucs_6s: 8.5 };
const QUIET_DB = -50; // stems quieter than this are almost silent, so they start unticked
let stemJobCount = 0;
const stemAudio = new Audio();
let stemPlaying = null; // { job, stem }

const stemJob = (key) => state.stems.jobs.find((j) => j.key === key);

async function stemsEngine(force) {
  if (state.stems.engine && !force) return state.stems.engine;
  try {
    const res = await fetch('api/stems/status');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    state.stems.engine = await res.json();
  } catch (e) {
    state.stems.engine = { ok: false, says: 'Stem separation needs Crate-Digger\'s own launcher, the Mac app, the Live device or the plugin. This copy can\'t reach it.', models: [] };
  }
  if (state.screen === 'stems') render();
  return state.stems.engine;
}

// From the Grab panel: queue the selected section and go to the Stems screen.
const jobForItem = (item) => state.stems.jobs.find((j) => j.item.key === item.key);
function stemsQueue(item) {
  if (jobForItem(item)) return false;
  state.stems.jobs.push({ key: 'j' + (++stemJobCount), item, model: 'htdemucs_ft', state: 'ready', stage: '', done: 0, stems: [], says: '' });
  return true;
}
function stemsAdd(item) {
  if (!stemsQueue(item)) toast('That section is already in Stem separation.');
  stopAudio();
  state.screen = 'stems';
  render();
  stemsEngine();
}

async function stemsRun(job) {
  Object.assign(job, { state: 'preparing', stage: 'Cutting the section', done: 0, says: '', stems: [] });
  render();
  try {
    const { wav } = await renderSection(Object.assign({}, job.item), { rate: 44100, bits: 24 });
    job.stage = 'Handing it to mix[flow]';
    updateStemProgress(job);
    const res = await fetch('api/stems/start?model=' + encodeURIComponent(job.model), { method: 'POST', body: wav });
    const r = await res.json();
    if (!res.ok) throw new Error(r.says || 'HTTP ' + res.status);
    job.serverId = r.id;
    job.state = 'running';
    render();
    await stemsPoll(job);
  } catch (e) {
    Object.assign(job, { state: 'failed', says: e.message || String(e) });
    render();
  }
}

async function stemsPoll(job) {
  while (job.state === 'running' && stemJob(job.key)) {
    await new Promise((r) => setTimeout(r, 800));
    let v;
    try { v = await (await fetch('api/stems/job?id=' + job.serverId)).json(); } catch (e) { continue; }
    if (!stemJob(job.key) || job.state !== 'running') return;
    job.stage = v.stage || job.stage;
    job.done = v.done || 0;
    if (v.state === 'running') { updateStemProgress(job); continue; }
    if (v.state === 'done') {
      job.stems = v.stems.slice().sort((a, b) => STEM_ORDER.indexOf(a.name) - STEM_ORDER.indexOf(b.name)).map((s) => ({
        name: s.name, rms: s.rms, keep: s.rms > QUIET_DB, peaks: null,
        url: 'api/stems/file?id=' + job.serverId + '&stem=' + encodeURIComponent(s.name)
      }));
      job.state = 'done';
      render();
      job.stems.forEach((s) => stemPeaks(job, s));
    } else {
      Object.assign(job, { state: 'failed', says: v.says || 'The engine stopped.' });
      render();
    }
  }
}

// A small waveform for each stem, drawn to scale against the loudest stem of the same
// section, so a nearly silent stem looks nearly silent.
async function stemPeaks(job, s) {
  try {
    const bytes = await (await fetch(s.url)).arrayBuffer();
    const data = (await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes)).getChannelData(0);
    let top = 0;
    for (let i = 0; i < data.length; i++) { const v = Math.abs(data[i]); if (v > top) top = v; }
    s.top = top;
    s.peaks = peaksOf(data, 160);
    drawStemThumbs();
  } catch (e) { s.peaks = null; }
}
function drawStemThumbs() {
  for (const job of state.stems.jobs) {
    const loudest = Math.max(1e-9, ...job.stems.map((s) => s.top || 0));
    for (const s of job.stems) {
      const c = document.querySelector(`[data-stemmini="${job.key}|${s.name}"]`);
      if (c && s.peaks) drawThumb(c, s.peaks.map((p) => p * s.top / loudest));
    }
  }
}

function updateStemProgress(job) {
  const el = document.querySelector(`[data-stemprogress="${job.key}"]`);
  if (!el) return;
  el.querySelector('.bar > div').style.width = Math.round(job.done * 100) + '%';
  el.querySelector('.stage').textContent = stageText(job);
}
function stageText(job) {
  const s = job.stage || '';
  return s.charAt(0).toUpperCase() + s.slice(1) + (job.state === 'running' && job.done ? ' · ' + Math.round(job.done * 100) + '%' : '');
}

// ---------- Listening ----------
function stemStop() {
  stemAudio.pause();
  stemPlaying = null;
  refreshStemButtons();
}
function stemPlay(job, s, at) {
  const same = stemPlaying && stemPlaying.job === job && stemPlaying.stem === s;
  if (same && !stemAudio.paused && at == null) { stemAudio.pause(); refreshStemButtons(); return; }
  stopAudio();
  if (!same) { stemAudio.src = s.url; stemPlaying = { job, stem: s }; }
  if (at != null) stemAudio.currentTime = at;
  stemAudio.play().catch((e) => toast('Couldn\'t play: ' + e.message));
  refreshStemButtons();
}
function refreshStemButtons() {
  document.querySelectorAll('[data-act="stem-play"]').forEach((b) => {
    const on = stemPlaying && !stemAudio.paused && b.dataset.job === stemPlaying.job.key && b.dataset.stem === stemPlaying.stem.name;
    b.innerHTML = on ? ICON.pause : ICON.play;
    b.classList.toggle('on', !!on);
    b.setAttribute('aria-label', on ? 'Pause' : 'Play');
  });
}
stemAudio.addEventListener('play', refreshStemButtons);
stemAudio.addEventListener('pause', refreshStemButtons);
stemAudio.addEventListener('ended', refreshStemButtons);
stemAudio.addEventListener('timeupdate', () => {
  if (!stemPlaying) return;
  document.querySelectorAll('[data-stemprog]').forEach((el) => {
    const mine = el.dataset.stemprog === stemPlaying.job.key + '|' + stemPlaying.stem.name;
    el.style.width = mine && stemAudio.duration ? (stemAudio.currentTime / stemAudio.duration * 100) + '%' : '0';
  });
});
// Space bar on the Stems screen: stop, or play the stem you were listening to from its start.
function stemSpace(how) {
  if (!stemPlaying) return false;
  if (how === 'stop') stemAudio.pause();
  else stemPlay(stemPlaying.job, stemPlaying.stem, 0);
  refreshStemButtons();
  return true;
}

// ---------- Exporting ----------
// Stems become crate items: the same filenames as the section, tagged with the stem.
function stemItems(job, stemName) {
  return job.stems.filter((s) => stemName == null ? s.keep : s.name === stemName).map((s) => Object.assign({}, job.item, {
    key: job.item.key + '|stem:' + s.name + '|' + job.model,
    stem: s.name, stemModel: modelLabel(job.model), sectionWhole: job.item.whole,
    track: { name: s.name + '.wav', title: s.name, url: s.url, mime: 'audio/wav', size: null, duration: job.item.end - job.item.start },
    whole: true
  }));
}
function modelLabel(id) {
  const m = ((state.stems.engine && state.stems.engine.models) || []).find((x) => x.id === id);
  return m ? m.label : id;
}

function stemsAct(act, el, e) {
  const job = stemJob(el.dataset.job);
  const s = job && job.stems.find((x) => x.name === el.dataset.stem);
  switch (act) {
case 'stems': stopAudio(); state.screen = 'stems'; render(); stemsEngine(); break;
// Sounds already in your crate go straight in, nothing exported first.
case 'stem-from-crate': { const it = state.crate[Number(el.dataset.i)]; if (it) { stemsQueue(it); render(); } break; }
case 'stem-crate-all': { const n = state.crate.filter((c) => !c.stem && stemsQueue(c)).length; render(); toast(n ? '✓ Added ' + n + ' from your crate' : 'Everything in your crate is already here.'); break; }
case 'stem-run-all': (async () => { for (const j of state.stems.jobs.filter((x) => x.state === 'ready')) if (stemJob(j.key) && j.state === 'ready') await stemsRun(j); })(); break;
case 'stem-export-all': {
  const items = state.stems.jobs.filter((j) => j.state === 'done').flatMap(stemItems);
  if (!items.length) { toast('Tick at least one stem first.'); break; }
  state.exportItems = items; state.exportOpen = true; state.exportError = ''; render();
  break;
}
    case 'stem-run': if (job) stemsRun(job); break;
    case 'stem-cancel':
    case 'stem-remove':
      if (!job) break;
      if (stemPlaying && stemPlaying.job === job) stemStop();
      if (job.serverId) fetch('api/stems/remove?id=' + job.serverId, { method: 'POST' }).catch(() => {});
      if (act === 'stem-cancel') Object.assign(job, { state: 'ready', serverId: null, stage: '', done: 0 });
      else state.stems.jobs.splice(state.stems.jobs.indexOf(job), 1);
      render();
      break;
    case 'stem-retry': if (job) Object.assign(job, { state: 'ready', says: '' }); render(); break;
    case 'stem-play': if (s) stemPlay(job, s); break;
    case 'stem-seek': {
      if (!s) break;
      const r = el.getBoundingClientRect();
      stemPlay(job, s, Math.max(0, (e.clientX - r.left) / r.width) * (job.item.end - job.item.start));
      break;
    }
    case 'stem-export': {
      const items = stemItems(job);
      if (!items.length) { toast('Tick at least one stem first.'); break; }
      state.exportItems = items; state.exportOpen = true; state.exportError = ''; render();
      break;
    }
    case 'stem-crate': {
      const items = stemItems(job).filter((it) => !state.crate.some((c) => c.key === it.key));
      if (!items.length) { toast(job.stems.some((x) => x.keep) ? 'Those stems are already in your crate.' : 'Tick at least one stem first.'); break; }
      state.crate.push(...items);
      render();
      toast('✓ Added ' + items.length + ' stem' + (items.length > 1 ? 's' : '') + ' to your crate');
      break;
    }
    case 'stem-slicelab': {
      if (!s) break;
      const item = stemItems(job, s.name)[0];
      if (item) openInSliceLab(item, job.item);
      break;
    }
    case 'stem-live': (async () => { for (const it of stemItems(job)) await sendToLive(it); })(); break;
  }
}
function stemsChange(t) {
  const job = stemJob(t.dataset.job);
  if (!job) return;
  if (t.dataset.act === 'stem-model') { job.model = t.value; render(); }
  if (t.dataset.act === 'stem-keep') {
    const s = job.stems.find((x) => x.name === t.dataset.stem);
    if (s) s.keep = t.checked;
    render();
  }
}

// ---------- Drawing ----------
function stemsScreen() {
  const eng = state.stems.engine;
  const jobs = state.stems.jobs;
  const ready = jobs.filter((j) => j.state === 'ready').length, doneN = jobs.filter((j) => j.state === 'done').length;
  const kept = jobs.filter((j) => j.state === 'done').reduce((n, j) => n + j.stems.filter((s) => s.keep).length, 0);
  return `<main class="stemsscreen">
    <div class="listhead"><h1>Stem separation</h1><span class="muted">with mix[flow]</span>
      ${state.finds.length || state.mine.length ? '<button class="chip push" data-act="results">← Back to results</button>' : ''}</div>
    ${eng && !eng.ok ? `<p class="warn">${esc(eng.says)}</p>` : ''}
    ${stemCrateCard()}
    ${jobs.length > 1 || ready > 1 || doneN > 1 ? `<div class="buttons stemall">
        <span class="muted small">${jobs.length} section${jobs.length === 1 ? '' : 's'}${ready ? ' · ' + ready + ' waiting' : ''}${doneN ? ' · ' + doneN + ' separated' : ''}</span>
        ${ready ? `<button class="secondary push" data-act="stem-run-all" ${eng && eng.ok ? '' : 'disabled'}>Separate all ${ready}</button>` : ''}
        ${kept ? `<button class="primary${ready ? '' : ' push'}" data-act="stem-export-all">Export all ${kept} stems</button>` : ''}
      </div>` : ''}
    ${jobs.length ? jobs.map(stemJobCard).join('')
      : `<p class="muted">Pick sounds from your crate above, add or drop audio files from your computer, or open a result, set the start and end bars, and press <b>Separate stems</b>. Then choose a model and split them into vocals, drums, bass and the rest. Nothing is exported until you say so.</p>`}
  </main>`;
}

// Your crate, ready to send in: no need to export anything first.
function stemCrateCard() {
  const items = state.crate.map((c, i) => ({ c, i })).filter((x) => !x.c.stem);
  if (!items.length) return `<section class="stemjob stemcrate"><div class="stemhead"><div class="info"><div class="title">From your crate</div>
    <div class="meta">Your crate is empty. Dig for sounds and add them to your crate, or add audio files from your computer.</div></div>
    <button class="secondary" data-act="local-add" data-to="stems">Add your own files…</button></div></section>`;
  const waiting = items.filter((x) => !jobForItem(x.c)).length;
  return `<section class="stemjob stemcrate">
    <div class="stemhead"><div class="info"><div class="title">From your crate</div><div class="meta">Send sounds straight from your crate. Nothing is exported until you're done.</div></div>
      <div class="buttons"><button class="secondary" data-act="local-add" data-to="stems">Add your own files…</button>
      ${waiting > 1 ? `<button class="secondary" data-act="stem-crate-all">Add all ${waiting}</button>` : ''}</div></div>
    <div class="stemlist">${items.map(({ c, i }) => {
      const j = jobForItem(c);
      const where = (c.local ? 'your file · ' : '') + (c.whole ? clock(c.end) : 'section ' + clock(c.start) + '–' + clock(c.end));
      const status = !j ? `<button class="chip" data-act="stem-from-crate" data-i="${i}">Separate</button>`
        : `<span class="muted small">${j.state === 'done' ? '✓ Separated' : j.state === 'ready' ? 'Added below' : j.state === 'failed' ? 'Didn\'t finish' : 'Separating…'}</span>`;
      return `<div class="stemrow"><span class="stemname crateline">${esc(c.title)}</span><span class="muted small cratewhere">${esc(where)}</span>${status}</div>`;
    }).join('')}</div>
  </section>`;
}

function stemJobCard(job) {
  const it = job.item, len = it.end - it.start;
  const k = esc(job.key);
  const meta = [it.sourceName, it.creator, it.whole ? clock(len) : 'section ' + clock(it.start) + '–' + clock(it.end) + ' (' + clock(len) + ')'].filter(Boolean).map(esc).join(' · ');
  const eng = state.stems.engine, models = (eng && eng.models) || [];
  let body = '';
  if (job.state === 'ready') {
    const secs = Math.max(5, Math.round(len / (STEM_REALTIME[job.model] || 3) + 6));
    const m = models.find((x) => x.id === job.model);
    body = `<div class="stemsetup">
      <label class="field">Model
        <select data-act="stem-model" data-job="${k}">${models.map((x) => `<option value="${x.id}" ${x.id === job.model ? 'selected' : ''}>${esc(x.label)}</option>`).join('')}</select></label>
      <span class="muted small">${m ? esc(m.note) + ' ' : ''}This one should take about ${secs < 90 ? secs + ' seconds' : Math.round(secs / 60) + ' minutes'}${m && !m.downloaded ? ', plus a one-time download of the model' : ''}.</span>
      <button class="primary push" data-act="stem-run" data-job="${k}" ${eng && eng.ok ? '' : 'disabled'}>Separate</button>
    </div>`;
  } else if (job.state === 'preparing' || job.state === 'running') {
    body = `<div class="stemprogress" data-stemprogress="${k}">
      <div class="bar"><div style="width:${Math.round(job.done * 100)}%"></div></div>
      <span class="stage muted small">${esc(stageText(job))}</span>
      <button class="chip" data-act="stem-cancel" data-job="${k}">Cancel</button></div>`;
  } else if (job.state === 'failed') {
    body = `<p class="warn">Separation didn't finish: ${esc(job.says)}</p>
      <div class="buttons"><button class="secondary" data-act="stem-retry" data-job="${k}">Try again</button></div>`;
  } else {
    const n = job.stems.filter((s) => s.keep).length;
    body = `<p class="muted small">Separated with ${esc(modelLabel(job.model))}. Tick the stems you want, then export them or add them to your crate.</p>
      <div class="stemlist">${job.stems.map((s) => {
        const id = esc(job.key + '|' + s.name);
        return `<div class="stemrow${s.keep ? '' : ' off'}">
          <label class="check"><input type="checkbox" data-act="stem-keep" data-job="${k}" data-stem="${esc(s.name)}" ${s.keep ? 'checked' : ''} aria-label="Keep ${esc(s.name)}"></label>
          <button class="play" data-act="stem-play" data-job="${k}" data-stem="${esc(s.name)}" aria-label="Play">${ICON.play}</button>
          <span class="stemname">${esc(STEM_LABEL[s.name] || s.name)}${s.rms <= QUIET_DB ? ' <span class="muted small">almost silent</span>' : ''}</span>
          <div class="stemmini" data-act="stem-seek" data-job="${k}" data-stem="${esc(s.name)}" title="Click to play from here">
            <canvas data-stemmini="${id}" aria-hidden="true"></canvas><div class="miniprog" data-stemprog="${id}"></div></div>
          ${saveTo.sliceLab ? `<button class="secondary" data-act="stem-slicelab" data-job="${k}" data-stem="${esc(s.name)}">${sliceLabActionLabel()}</button>` : ''}
        </div>`;
      }).join('')}</div>
      <div class="buttons">
        ${state.live ? `<button class="secondary push" data-act="stem-live" data-job="${k}" ${n ? '' : 'disabled'}>Send ${n} to ${dawName()}</button>` : ''}
        <button class="secondary${state.live ? '' : ' push'}" data-act="stem-crate" data-job="${k}" ${n ? '' : 'disabled'}>Add ${n} to crate</button>
        <button class="primary" data-act="stem-export" data-job="${k}" ${n ? '' : 'disabled'}>Export ${n} stem${n === 1 ? '' : 's'}</button>
      </div>`;
  }
  return `<section class="stemjob">
    <div class="stemhead"><div class="info"><div class="title">${esc(it.title)}</div><div class="meta">${licTag(it.license)}${meta}</div></div>
      <button class="x" data-act="stem-remove" data-job="${k}" aria-label="Remove">×</button></div>
    ${body}
  </section>`;
}

// Your sample folders: folders of your own sounds (on this Mac or an external drive),
// listed under Sources in the sidebar. Press "+ Add a folder…" to add one; it stays there
// every time you open Crate-Digger (in every version: the browser, the Mac app, the Live
// device and the plugin) until you press its ×. Click a folder to see all its sounds, and
// a search looks through your folders' file names as well as the archives. Every sound
// works like a search result: play it, trim it, grab sections, send it to your DAW,
// separate its stems, export it. The files are read where they are, never copied or
// changed. Crate-Digger's built-in server does the reading (see live/folders-host.js and
// folders.rb); the plain web page can't.

const FOLDER_PAGE = 100;        // rows shown at a time in a folder (then "Show more")
const FOLDER_SEARCH_MAX = 30;   // most matches per folder in a search
const folderFinds = new Map();  // find id -> find, so a sound keeps its trim points and waveform

const folderById = (id) => (state.folders || []).find((d) => d.id === id) || null;
const folderSrc = (d) => 'folder:' + d.id;
const AUDIO_MIME = { wav: 'audio/wav', wave: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', mp3: 'audio/mpeg', flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' };
const naturally = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

// The list of folders, from the settings every version shares. No answer means this
// copy of Crate-Digger has no server to read folders with, so the section stays hidden.
async function foldersLoad() {
  try {
    const r = await fetch('api/folders', { cache: 'no-store' });
    const j = r.ok ? await r.json() : null;
    if (!j || !j.ok) return;
    foldersSet(j.folders);
    render();
  } catch (e) { /* no server: no folders */ }
}
function foldersSet(list) {
  state.folders = list.map((d) => Object.assign(folderById(d.id) || {}, d));
  for (const d of state.folders) if (!(folderSrc(d) in state.sourceOn)) state.sourceOn[folderSrc(d)] = true;
}

// Read the folder's list of sounds (once; Refresh reads it again).
function folderList(d, fresh) {
  if (!d.listing || fresh) {
    d.listing = fetch('api/folders/list?id=' + encodeURIComponent(d.id), { cache: 'no-store' })
      .then((r) => r.json())
      .then((j) => {
        if (!j.ok) throw new Error(j.says || 'Couldn\'t read that folder.');
        d.found = !j.missing;
        d.more = !!j.more;
        d.files = j.files.sort((a, b) => naturally.compare(a.p, b.p));
        return d.files;
      })
      .catch((e) => { d.listing = null; d.error = e.message; d.files = d.files || []; return d.files; });
  }
  return d.listing;
}

// One sound in a folder, as a "find" like a search result.
function folderFind(d, file) {
  const id = 'fd:' + d.id + ':' + file.p;
  if (folderFinds.has(id)) return folderFinds.get(id);
  const name = file.p.split('/').pop(), cut = file.p.lastIndexOf('/');
  const title = name.replace(/\.[^.]+$/, '') || name;
  const ext = (name.match(/\.([^.]+)$/) || [])[1] || '';
  const url = new URL('api/folders/file?id=' + encodeURIComponent(d.id) + '&p=' + encodeURIComponent(file.p), location.href).href;
  const f = {
    id, source: folderSrc(d), sourceName: d.name, title, creator: cut > 0 ? file.p.slice(0, cut) : '',
    local: true, localFile: d.name + '/' + file.p, pageUrl: '', license: null,
    tracks: [{ name, title, url, mime: AUDIO_MIME[ext.toLowerCase()] || 'audio/wav', size: file.s, duration: null,
      aiff: /^aiff?$/i.test(ext) }],   // played as WAV (js/zip.js), since Chrome can't play AIFF
    trackIndex: 0, resolved: true
  };
  folderFinds.set(id, f);
  return f;
}

// Words in a file's name and folders ("Drums/Kick_808-hard.wav" -> "drums kick 808 hard wav").
const folderHay = (file) => file.h || (file.h = file.p.toLowerCase().replace(/[\s_\-.\/\\()[\]]+/g, ' '));
const singular = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
function folderMatches(files, words) {
  const want = words.map(singular);
  return files.filter((file) => want.every((w) => folderHay(file).includes(w)));
}

// Searching: the sounds in your folders whose names have your words in them. If none
// have all of them, the ones with the most.
async function folderSearch(q) {
  const out = [];
  for (const d of state.folders || []) {
    if (d.found === false) continue;
    const files = await folderList(d);
    let hits = [];
    for (const ws of [q.words, q.core]) if (!hits.length && ws.length) hits = folderMatches(files, ws);
    if (!hits.length && q.core.length) {
      const want = q.core.map(singular);
      hits = files.map((file) => [file, want.filter((w) => folderHay(file).includes(w)).length])
        .filter((x) => x[1]).sort((a, b) => b[1] - a[1]).map((x) => x[0]);
    }
    out.push(hits.slice(0, FOLDER_SEARCH_MAX).map((file) => folderFind(d, file)));
  }
  return out;
}

// ---------- The sidebar ----------
function foldersNav() {
  if (!state.folders) return '';
  const searching = state.screen === 'results' && !!state.query;
  const rows = state.folders.map((d) => {
    const src = folderSrc(d), on = state.screen === 'folder' && state.folderView === d.id;
    const n = d.found === false ? 'not found' : searching ? state.finds.filter((f) => f.source === src).length : d.files ? d.files.length : '';
    return `<div class="navfolder${on ? ' on' : ''}${d.found === false ? ' gone' : ''}">
      ${searching && d.found !== false ? `<input type="checkbox" data-act="source" data-id="${esc(src)}" ${state.sourceOn[src] !== false ? 'checked' : ''} aria-label="Show ${esc(d.name)} in the results">` : ''}
      <button class="foldername" data-act="folder-open" data-id="${esc(d.id)}" title="${esc(d.path)}">${ICON.folder}<span>${esc(d.name)}</span></button>
      <span class="muted small" data-srccount="${esc(src)}">${n}</span>
      <button class="x folderx" data-act="folder-remove" data-id="${esc(d.id)}" title="Remove from the sidebar (your files stay where they are)" aria-label="Remove ${esc(d.name)} from the sidebar">×</button>
    </div>`;
  }).join('');
  return rows + `<button class="nav addfolder" data-act="folder-add">+ Add a folder…</button>`;
}

async function folderAdd() {
  toast('Pick a folder of your samples in the window that opened…', 60000);
  let j;
  try { j = await (await fetch('api/folders/add', { method: 'POST' })).json(); }
  catch (e) { toast('Couldn\'t open the folder window (' + e.message + ').'); return; }
  if (j.cancelled) { toast('No folder added.', 2000); return; }
  if (!j.ok) { toast(j.says || 'Couldn\'t add that folder.'); return; }
  foldersSet(j.folders);
  toast(j.already ? '“' + j.folder.name + '” is already in the sidebar.' : '✓ Added “' + j.folder.name + '”. It stays in the sidebar until you remove it.', 4000);
  folderOpen(j.folder.id);
}

async function folderRemove(id) {
  const d = folderById(id);
  if (!d) return;
  const src = folderSrc(d);
  if (state.playingId && state.playingId.startsWith('fd:' + id + ':')) stopAudio();
  if (state.openId && state.openId.startsWith('fd:' + id + ':')) state.openId = null;
  let j;
  try { j = await (await fetch('api/folders/remove?id=' + encodeURIComponent(id), { method: 'POST' })).json(); }
  catch (e) { toast('Couldn\'t remove it (' + e.message + ').'); return; }
  if (!j.ok || j.folders.some((x) => x.id === id)) { toast('Couldn\'t remove it' + (j.says ? ' (' + j.says + ')' : '') + '.'); return; }
  foldersSet(j.folders);
  delete state.sourceOn[src];
  state.finds = state.finds.filter((f) => f.source !== src);
  for (const key of [...folderFinds.keys()]) if (key.startsWith('fd:' + id + ':')) folderFinds.delete(key);
  if (state.screen === 'folder' && state.folderView === id) state.screen = state.query ? 'results' : 'search';
  render();
  toast('Removed “' + d.name + '” from the sidebar. Your files weren\'t touched.', 4000);
}

// ---------- A folder's sounds ----------
async function folderOpen(id, fresh) {
  const d = folderById(id);
  if (!d) return;
  if (state.folderView !== id) { state.folderFilter = ''; state.folderLimit = FOLDER_PAGE; }
  Object.assign(state, { screen: 'folder', folderView: id });
  if (fresh) { d.files = null; d.error = ''; }
  render();
  window.scrollTo(0, 0);
  await folderList(d, fresh);
  if (state.screen === 'folder' && state.folderView === id) render();
}

function folderShown(d) {
  const words = (state.folderFilter || '').toLowerCase().split(/\s+/).filter(Boolean);
  return words.length ? folderMatches(d.files, words) : d.files;
}
function folderRowsHtml(d) {
  const all = folderShown(d);
  const rows = all.slice(0, state.folderLimit).map((file) => resultRow(folderFind(d, file))).join('');
  const left = all.length - state.folderLimit;
  return (rows || `<p class="muted">No sounds named “${esc(state.folderFilter)}” here.</p>`) +
    (left > 0 ? `<button class="secondary wide morebtn" data-act="folder-more">Show ${Math.min(left, FOLDER_PAGE)} more (${left.toLocaleString()} left)</button>` : '');
}
function folderScreen() {
  const d = folderById(state.folderView);
  if (!d) return '';
  let body;
  if (d.found === false) body = `<p class="muted">Crate-Digger can't find this folder at <span class="mono">${esc(d.path)}</span>. If it's on an external drive, plug the drive in and press Refresh. If you moved or renamed it, remove it (×) and add it again.</p>`;
  else if (!d.files) body = '<p class="muted">Reading your folder…</p>';
  else if (!d.files.length) body = `<p class="muted">${d.error ? esc(d.error) : 'No sounds in this folder. Crate-Digger looks for WAV, AIFF, MP3, FLAC, OGG and M4A files, in this folder and the folders inside it.'}</p>`;
  else body = `<div class="folderfilter"><span class="searchicon" aria-hidden="true">${ICON.search}</span>
      <input id="folderfilter" type="text" data-act="folder-filter" value="${esc(state.folderFilter)}" placeholder="Filter ${esc(d.name)} by name, like kick or 808" autocomplete="off"></div>
    <div id="folderrows">${folderRowsHtml(d)}</div>`;
  const count = d.files && d.files.length ? d.files.length.toLocaleString() + ' sound' + (d.files.length > 1 ? 's' : '') + (d.more ? ' (the first ' + d.files.length.toLocaleString() + ')' : '') + ' · ' : '';
  return `<div class="results">
    <main class="list">
      <div class="listhead"><h1>${esc(d.name)}</h1><span class="muted small" title="${esc(d.path)}">${count}${esc(d.path)}</span>
        <button class="chip push" data-act="folder-refresh" data-id="${esc(d.id)}">Refresh</button></div>
      ${body}
    </main>
    ${crateColumn()}
  </div>`;
}
// Typing in the filter redraws just the list, so the box keeps its cursor.
function folderFilterInput(value) {
  const d = folderById(state.folderView), box = $('#folderrows');
  state.folderFilter = value;
  state.folderLimit = FOLDER_PAGE;
  if (!d || !box) return;
  box.innerHTML = folderRowsHtml(d);
  refreshPlayButtons();
  hookThumbs();
}
function folderMore() {
  const d = folderById(state.folderView), box = $('#folderrows');
  state.folderLimit += FOLDER_PAGE;
  if (!d || !box) return render();
  box.innerHTML = folderRowsHtml(d);
  refreshPlayButtons();
  hookThumbs();
}

foldersLoad();

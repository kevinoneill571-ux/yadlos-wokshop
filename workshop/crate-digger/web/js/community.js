// Community packs: free packs made by producers, shared through Crate-Digger's own small
// online service (the community/ folder, which runs on Cloudflare).
//
// - Anyone can dig them: the Community screen lists the packs, a pack's page lists its
//   sounds (each one works like a search result), and searches look inside them too.
//   Only the sound you play is downloaded, the same way as SampleRadar packs (js/zip.js).
// - Uploading is invite-only for now: the person who runs the service gives each uploader
//   an invite code, which they type on the Upload screen. Packs are CC0 or CC BY, up to
//   500 MB, WAV / AIFF / FLAC, and wait for a person to check them before they go live.
// - The person who runs it types their reviewer key in Settings, and gets a Review screen:
//   packs waiting for review, reports, and invite codes.
//
// The service's address is COMMUNITY_URL. For testing, it can be changed in this copy of
// Crate-Digger with localStorage.communityUrl (e.g. http://127.0.0.1:8787 for "wrangler
// dev"). With no address, the Community parts of Crate-Digger stay hidden.

const COMMUNITY_URL = '';   // filled in once the service is online
const communityBase = () => COMMUNITY_URL.replace(/\/+$/, '');

const CM_KINDS = [['drums', 'Drums'], ['loops', 'Loops'], ['one-shots', 'One-shots'], ['vocals', 'Vocals'], ['textures', 'Textures'], ['instruments', 'Instruments'], ['other', 'Other']];
const CM_KIND_NAME = Object.fromEntries(CM_KINDS);
const CM_AUDIO = /\.(wav|aif|aiff|flac)$/i;
const CM_MAX = 500 * 1024 * 1024;
const CM_PAGE = 100;
const CM_TINTS = ['#3B2F14', '#1E2A33', '#2E1F2B', '#20301F', '#33231A', '#262626'];
const communityFinds = new Map();   // find id -> find, for sounds on a pack's page

const cm = {
  packs: null, loading: null, error: '',
  view: 'list',                     // list | pack | upload | review
  kind: 'all',
  pack: null, access: '',           // the pack being shown; access: '' | 'mine' | 'review'
  files: null, filesError: '', filter: '', limit: CM_PAGE, reportOpen: false,
  code: workshopDig.read('communityCode') || '', me: null, meError: '', mine: null,
  form: { name: '', description: '', tags: '', kind: '', license: 'cc0', checks: [false, false, false] },
  chosen: null,                     // the sounds picked for upload
  cover: null,
  sending: null, sendError: '',
  removing: null,
  adminKey: workshopDig.read('communityKey') || '',
  review: null, reviewError: '', newCode: null
};

// ---------- Talking to the service ----------

async function cmFetch(path, opts = {}) {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.json !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.as === 'uploader') headers['X-Invite-Code'] = cm.code;
  if (opts.as === 'admin') headers['X-Admin-Key'] = cm.adminKey;
  let res;
  try {
    res = await fetch(communityBase() + path, {
      method: opts.method || (opts.json !== undefined ? 'POST' : 'GET'), headers, cache: 'no-store',
      body: opts.json !== undefined ? JSON.stringify(opts.json) : opts.body
    });
  } catch (e) { throw new Error('Couldn\'t reach Community packs. Check your internet connection.'); }
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j.error || 'Community packs said ' + res.status + '.');
  return j;
}

// A pack's ZIP. Packs that aren't live yet are only sent to their uploader or the
// reviewer; js/zip.js asks communityRequest() which header to send with it.
function cmZipUrl(p, access) {
  return communityBase() + '/packs/' + encodeURIComponent(p.id) + '/zip' + (access ? '#' + access : '');
}
function communityRequest(url) {
  const base = communityBase();
  if (!base || !url.startsWith(base + '/')) return null;
  const [clean, access] = url.split('#');
  const headers = access === 'review' ? { 'X-Admin-Key': cm.adminKey } : access === 'mine' ? { 'X-Invite-Code': cm.code } : {};
  return { url: clean, headers };
}

function cmLoad(fresh) {
  if (!communityBase()) return Promise.resolve([]);
  if (!cm.loading || fresh) {
    cm.loading = fetch(communityBase() + '/packs', { cache: fresh ? 'no-store' : 'default' })
      .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then((j) => { cm.packs = j.packs; cm.error = ''; return cm.packs; })
      .catch((e) => { cm.loading = null; cm.error = 'Couldn\'t reach Community packs (' + e.message + ').'; cm.packs = cm.packs || []; return cm.packs; });
  }
  return cm.loading;
}

function cmLicense(p) {
  return p.license === 'ccby'
    ? { tier: 'credit', label: 'CC BY', note: 'Free to use, releases included, as long as you credit ' + p.by + '.', text: '“' + p.name + '” by ' + p.by + ', CC BY 4.0', url: 'https://creativecommons.org/licenses/by/4.0/' }
    : { tier: 'clear', label: 'CC0', note: 'No strings attached: use it in anything, releases included. No credit needed.', text: '“' + p.name + '” by ' + p.by + ', CC0 1.0', url: 'https://creativecommons.org/publicdomain/zero/1.0/' };
}
const cmPage = (p) => communityBase() + '/p/' + encodeURIComponent(p.id);
const cmMB = (n) => (n >= 1048576 ? Math.max(1, Math.round(n / 1048576)) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB');
function cmAgo(iso) {
  const days = Math.floor((Date.now() - new Date(iso)) / 864e5);
  return days < 1 ? 'today' : days === 1 ? 'yesterday' : days < 30 ? days + ' days ago' : new Date(iso).toLocaleDateString();
}

// ---------- In searches ----------
// Finds packs by name, description, tags and the names of the sounds inside, like the
// SampleRadar and Goldbaby packs, and opens the pack on the sound that best matches.
const CommunityPacks = {
  id: 'cm', name: 'Community packs', needsKey: false,
  async search(q, limit = 20) {
    if (!communityBase() || q.speech) return [];
    const packs = await cmLoad();
    if (cm.error && !packs.length) throw new Error('no answer');
    const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const run = async (words, joiner) => {
      const tests = words.map((w) => new RegExp('\\b' + escape(w), 'i'));
      return packs.map((p) => {
        const hay = [p.name, p.description, p.tags, p.words, CM_KIND_NAME[p.kind]].join(' ');
        return { p, id: p.id, n: tests.filter((t) => t.test(hay)).length, inTitle: tests.filter((t) => t.test(p.name)).length };
      }).filter((h) => h.n && (joiner === 'OR' || h.n === tests.length))
        .sort((a, b) => b.n - a.n || b.inTitle - a.inTitle);
    };
    const hits = await withFallback(q, 6, run);
    return hits.slice(0, limit).map(({ p }) => ({
      id: 'cm:' + p.id, source: 'cm', sourceName: 'Community',
      title: p.name, creator: p.by, year: '', duration: null,
      license: cmLicense(p), pageUrl: cmPage(p),
      zipUrl: cmZipUrl(p), packCount: p.files, words: q.words,
      tracks: [], trackIndex: 0, resolved: false
    }));
  },
  resolve: (find) => packSource('cm', 'cm', 'Community', '', {}).resolve(find)
};
if (communityBase()) SOURCES.unshift(CommunityPacks);

// ---------- A pack's sounds ----------

function cmFind(p, f, root) {
  const id = 'cm:' + p.id + ':' + f.name;
  if (communityFinds.has(id)) return communityFinds.get(id);
  const path = f.name.slice(root.length), cut = path.lastIndexOf('/');
  const name = path.split('/').pop(), title = name.replace(CM_AUDIO, '');
  const folder = cut > 0 ? path.slice(0, cut) : '';
  const zipUrl = cmZipUrl(p, cm.access);
  const find = {
    id, source: 'cm', sourceName: 'Community', title, creator: p.by, album: p.name, year: '',
    meta: folder || p.name,
    license: cmLicense(p), pageUrl: cmPage(p),
    tracks: [{ name, title, folder, duration: null, size: f.csize, url: 'pack:' + zipUrl + '#' + f.name,
      mime: /\.wav$/i.test(name) ? 'audio/wav' : /\.flac$/i.test(name) ? 'audio/flac' : 'audio/aiff',
      zip: { url: zipUrl, entry: f } }],
    trackIndex: 0, resolved: true
  };
  communityFinds.set(id, find);
  return find;
}

async function cmOpenPack(p, access) {
  stopAudio();
  Object.assign(cm, { view: 'pack', pack: p, access: access || '', files: null, filesError: '', filter: '', limit: CM_PAGE, reportOpen: false });
  state.screen = 'community';
  state.openId = null;
  render();
  window.scrollTo(0, 0);
  try {
    const all = (await zipList(cmZipUrl(p, cm.access))).filter((f) =>
      CM_AUDIO.test(f.name) && !f.name.includes('__MACOSX') && !/(^|\/)\._/.test(f.name));
    const tops = new Set(all.map((f) => f.name.split('/')[0]));
    const root = tops.size === 1 && all.every((f) => f.name.includes('/')) ? [...tops][0] + '/' : '';
    all.sort((a, b) => naturally.compare(a.name, b.name));
    if (cm.pack === p) cm.files = all.map((f) => cmFind(p, f, root));
  } catch (e) {
    if (cm.pack === p) { cm.files = []; cm.filesError = 'Couldn\'t open the pack (' + e.message + ').'; }
  }
  if (state.screen === 'community' && cm.pack === p) render();
}

function cmShown() {
  const words = cm.filter.toLowerCase().split(/\s+/).filter(Boolean).map(singular);
  return words.length ? cm.files.filter((f) => { const h = (f.meta + ' ' + f.title).toLowerCase(); return words.every((w) => h.includes(w)); }) : cm.files;
}
function cmRowsHtml() {
  const all = cmShown();
  const left = all.length - cm.limit;
  return (all.slice(0, cm.limit).map(resultRow).join('') || `<p class="muted">No sounds named “${esc(cm.filter)}” in this pack.</p>`) +
    (left > 0 ? `<button class="secondary wide morebtn" data-act="cm-more">Show ${Math.min(left, CM_PAGE)} more (${left.toLocaleString()} left)</button>` : '');
}
function cmRedrawRows() {
  const box = $('#cmrows');
  if (!box) return render();
  box.innerHTML = cmRowsHtml();
  refreshPlayButtons();
  hookThumbs();
}

// ---------- Screens ----------

function communityNav() {
  if (!communityBase()) return '';
  return `<button class="nav${state.screen === 'community' ? ' on' : ''}" data-act="cm-home">Community</button>`;
}

function communityScreen() {
  const body = cm.view === 'pack' && cm.pack ? cmPackScreen() : cm.view === 'upload' ? cmUploadScreen() : cm.view === 'review' ? cmReviewScreen() : cmListScreen();
  return `<div class="results"><main class="list">${body}</main>${crateColumn()}</div>`;
}

function cmCover(p, size) {
  const tint = CM_TINTS[[...p.id].reduce((a, c) => a + c.charCodeAt(0), 0) % CM_TINTS.length];
  const art = p.cover && (!p.status || p.status === 'live')
    ? `<img src="${esc(communityBase() + '/packs/' + encodeURIComponent(p.id) + '/cover')}" alt="" loading="lazy">`
    : `<span>${esc((p.name.match(/\b\w/g) || ['?']).slice(0, 2).join('').toUpperCase())}</span>`;
  return `<div class="cmcover" style="width:${size}px;height:${size}px;background:${tint}">${art}</div>`;
}

function cmListScreen() {
  if (!cm.packs) { cmLoad().then(() => { if (state.screen === 'community' && cm.view === 'list') render(); }); }
  const packs = (cm.packs || []).filter((p) => cm.kind === 'all' || p.kind === cm.kind);
  const kinds = CM_KINDS.filter(([k]) => (cm.packs || []).some((p) => p.kind === k));
  const chips = kinds.length > 1 ? `<div class="cmchips">${[['all', 'All'], ...kinds].map(([k, label]) =>
    `<button class="chip${cm.kind === k ? ' on' : ''}" data-act="cm-kind" data-id="${k}">${label}</button>`).join('')}</div>` : '';
  const grid = !cm.packs ? '<p class="muted">Loading the packs…</p>'
    : packs.length ? `<div class="cmgrid">${packs.map((p) => `
      <button class="cmcard" data-act="cm-pack" data-id="${esc(p.id)}">
        ${cmCover(p, 84)}
        <span class="cminfo"><span class="title">${esc(p.name)}</span><span class="meta">by ${esc(p.by)}</span>
          <span class="meta">${p.files} sounds · ${esc(CM_KIND_NAME[p.kind] || '')} · ${p.license === 'ccby' ? 'CC BY' : 'CC0'}</span>
          <span>${licTag(cmLicense(p))}</span></span>
      </button>`).join('')}</div>`
    : cm.error ? '' : '<p class="muted">No packs here yet. Made some sounds of your own? Upload the first one.</p>';
  return `<div class="listhead"><h1>Community packs</h1><span class="muted">Free packs made by producers. Every sound is OK to release.</span>
      <span class="push buttons">${cm.adminKey ? '<button class="chip" data-act="cm-review">Review</button>' : ''}<button class="secondary" data-act="cm-upload">+ Upload a pack</button></span></div>
    ${cm.error ? `<p class="warn">${esc(cm.error)} <button class="chip" data-act="cm-reload">Try again</button></p>` : ''}
    ${chips}${grid}
    <div class="cmabout">
      <h3>How it works</h3>
      <p><b>Free to dig.</b> Play, trim and grab any sound, no account needed. Community packs show up in your searches too.</p>
      <p><b>Safe to release.</b> Every pack is CC0 (no credit needed) or CC BY (credit the maker). Both allow music you sell.</p>
      <p><b>Made by the uploader.</b> Uploaders promise every sound is their own. Anything else gets reported and taken down.</p>
      <p><b>Share yours.</b> Uploading is invite-only for now: you need an invite code from whoever runs Crate-Digger's Community. Each pack is checked by a person before it goes live.</p>
    </div>`;
}

function cmPackScreen() {
  const p = cm.pack, lic = cmLicense(p), live = !p.status || p.status === 'live';
  const status = !live ? `<div class="cmstatus">${esc(cmStatusText(p))}${cm.access === 'review' && p.status !== 'rejected' ? `
      <span class="buttons"><button class="primary" data-act="cm-approve" data-id="${esc(p.id)}">Approve</button>
      <input type="text" id="cmnote-${esc(p.id)}" placeholder="Why not? (the uploader sees this)" autocomplete="off">
      <button class="secondary" data-act="cm-reject" data-id="${esc(p.id)}">Reject</button></span>` : ''}</div>` : '';
  const rows = !cm.files ? '<p class="muted">Opening the pack…</p>'
    : cm.filesError ? `<p class="warn">${esc(cm.filesError)}</p>`
    : `<div class="folderfilter"><span class="searchicon" aria-hidden="true">${ICON.search}</span>
        <input id="cmfilter" type="text" data-act="cm-filter" value="${esc(cm.filter)}" placeholder="Filter this pack by name, like kick or loop" autocomplete="off"></div>
      <div id="cmrows">${cmRowsHtml()}</div>`;
  return `<button class="cmback" data-act="${cm.access === 'review' ? 'cm-review' : cm.access === 'mine' ? 'cm-upload' : 'cm-home'}">‹ ${cm.access === 'review' ? 'Review' : cm.access === 'mine' ? 'Upload' : 'Community packs'}</button>
    ${status}
    <div class="cmhead">${cmCover(p, 132)}
      <div class="cmheadinfo"><h1>${esc(p.name)}</h1>
        <div class="muted">by ${esc(p.by)} · ${p.files} sounds · ${cmMB(p.size)}${live && p.added ? ' · added ' + cmAgo(p.added) : ''}</div>
        ${p.description ? `<p>${esc(p.description)}</p>` : ''}
        <div>${licTag(lic)}<span class="muted small">${esc(lic.label)}${p.tags ? ' · ' + esc(p.tags.split(',').map((t) => t.trim()).join(' · ')) : ''}</span></div>
        ${live ? `<div class="buttons">
          <a class="secondary linkbtn" href="${esc(cmZipUrl(p))}" target="_blank" rel="noopener">Download whole pack (ZIP)</a>
          <button class="secondary" data-act="cm-share">Copy link</button>
          <button class="chip" data-act="cm-report-open">Report this pack</button></div>` : ''}
        ${cm.reportOpen ? `<div class="cmreport">
          <label class="field">What's wrong with it? For example, which sound seems to come from another pack or record.
            <textarea id="cmreason" rows="3" maxlength="2000"></textarea></label>
          <div class="buttons"><button class="primary" data-act="cm-report-send">Send report</button><button class="secondary" data-act="cm-report-open">Cancel</button></div></div>` : ''}
      </div></div>
    ${rows}
    <div class="cmabout"><h3>Using these sounds</h3>
      <p>${p.license === 'ccby' ? `CC BY: use them in anything, including releases you sell, as long as you credit <b>${esc(p.by)}</b>. Crate-Digger writes the credit into credits.txt when you export.`
        : 'CC0: use them in anything, including releases you sell. No credit needed, though makers love a shout-out.'}</p>
      <p>Click a sound to trim it, then add it to your crate, export it or send it to your DAW. Only the sound you play is downloaded.</p></div>`;
}

function cmStatusText(p) {
  return p.status === 'pending' ? 'Waiting for review. Only you can see it until it\'s approved.'
    : p.status === 'rejected' ? 'Not accepted' + (p.note ? ': ' + p.note : '.')
    : p.status === 'paused' ? 'Paused while a report is looked at' + (p.note ? ': ' + p.note : '.')
    : p.status === 'live' ? 'Live' : p.status;
}

// ---------- Uploading ----------

function cmUploadScreen() {
  const head = `<button class="cmback" data-act="cm-home">‹ Community packs</button>
    <div class="listhead"><h1>Upload a pack</h1>${cm.me ? `<span class="muted">Uploading as <b>${esc(cm.me)}</b> · <button class="linkish" data-act="cm-signout">Use a different code</button></span>` : ''}</div>`;
  if (!cm.me) {
    return head + `<div class="cmform">
      <p>Uploading is <b>invite-only</b> for now. Whoever runs Crate-Digger's Community gives each uploader an <b>invite code</b>; you don't need an account or a password. No code yet? Ask the person who told you about Crate-Digger.</p>
      <label class="field">Your invite code
        <span class="buttons"><input type="text" id="cmcode" value="${esc(cm.code)}" placeholder="ABCDE-12345" autocomplete="off" spellcheck="false">
        <button class="primary" data-act="cm-signin">Continue</button></span></label>
      ${cm.meError ? `<p class="warn">${esc(cm.meError)}</p>` : ''}</div>` + cmMineHtml();
  }
  const f = cm.form, c = cm.chosen, s = cm.sending;
  const chosen = c ? `<div class="saveto"><span class="mono">${esc(c.label)}</span><span class="muted small">${c.zip ? cmMB(c.size) : c.files.length + ' sounds · ' + cmMB(c.size)}${c.skipped ? ' · ' + c.skipped + ' other file' + (c.skipped > 1 ? 's' : '') + ' left out' : ''}</span>
      <button class="x" data-act="cm-unchoose" aria-label="Choose different sounds">×</button></div>` : '';
  const check = (i, text) => `<label class="check cmcheck"><input type="checkbox" data-act="cm-check" data-id="${i}" ${f.checks[i] ? 'checked' : ''}><span>${text}</span></label>`;
  return head + `<div class="cmform">
    <div class="cmdrop" data-act="cm-dropzone">
      <b>Drop a folder or ZIP of your sounds here</b>
      <span class="muted small">WAV, AIFF or FLAC, up to 500 MB per pack. Folders inside it are kept.</span>
      <span class="buttons"><button class="secondary" data-act="cm-pick-folder">Choose folder…</button><button class="secondary" data-act="cm-pick-zip">Choose ZIP…</button></span>
    </div>
    ${chosen}
    <label class="field">Pack name<input type="text" id="cmname" data-act="cm-field" data-id="name" value="${esc(f.name)}" maxlength="80" autocomplete="off"></label>
    <label class="field">What's in it, and how you made it<textarea id="cmdesc" data-act="cm-field" data-id="description" rows="3" maxlength="1000">${esc(f.description)}</textarea></label>
    <div class="cmtwo">
      <label class="field">Kind of pack<select id="cmkind" data-act="cm-kindpick"><option value="">Pick one…</option>${CM_KINDS.map(([k, label]) => `<option value="${k}" ${f.kind === k ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
      <label class="field">Tags: words people would search for, separated by commas<input type="text" id="cmtags" data-act="cm-field" data-id="tags" value="${esc(f.tags)}" maxlength="200" placeholder="drums, tape, lo-fi" autocomplete="off"></label>
    </div>
    <label class="field">Cover picture (optional, JPEG or PNG, up to 2 MB)
      <span class="buttons"><button class="secondary" data-act="cm-pick-cover">${cm.cover ? 'Change picture…' : 'Choose picture…'}</button>${cm.cover ? `<span class="muted small">${esc(cm.cover.name)}</span><button class="x" data-act="cm-uncover" aria-label="No cover">×</button>` : ''}</span></label>
    <div class="field">License: how people can use your sounds
      <label class="check cmcheck"><input type="radio" name="cmlic" data-act="cm-license" value="cc0" ${f.license === 'cc0' ? 'checked' : ''}><span><b>CC0: no strings attached</b> (recommended). Anyone can use them in anything, including music they sell, without crediting you.</span></label>
      <label class="check cmcheck"><input type="radio" name="cmlic" data-act="cm-license" value="ccby" ${f.license === 'ccby' ? 'checked' : ''}><span><b>CC BY: use them, but credit me.</b> The same freedom, as long as people credit you by your name.</span></label></div>
    <div class="field">Before you share it, please confirm
      ${check(0, 'I made or recorded every sound in this pack myself. (Field recordings are fine if you recorded them.)')}
      ${check(1, 'None of it comes from other sample packs, records, films or anyone else\'s music.')}
      ${check(2, 'I agree to share it under the license I picked, and I know it can\'t be taken back for music people have already made with it.')}</div>
    ${cm.sendError ? `<p class="warn">${esc(cm.sendError)}</p>` : ''}
    ${s ? `<div class="stemprogress"><div class="bar"><div style="width:${Math.round(s.done * 100)}%"></div></div><span class="muted small">${esc(s.stage)}</span></div>`
      : '<div class="buttons"><button class="primary" data-act="cm-submit">Submit for review</button><span class="muted small">You can remove your pack at any time.</span></div>'}
    </div>
    <div class="cmabout"><h3>What happens next</h3>
      <p><b>An automatic check.</b> Files that aren't WAV, AIFF or FLAC, or a damaged ZIP, are turned away straight away.</p>
      <p><b>A person listens.</b> The person who runs Community skims the pack for sounds that look lifted from elsewhere.</p>
      <p><b>It goes live</b> under Community, and in everyone's searches.</p>
      <p><b>Reports.</b> If someone reports a sound, the pack can be paused while it's looked at.</p></div>` + cmMineHtml();
}

function cmMineHtml() {
  if (!cm.me || !cm.mine || !cm.mine.length) return '';
  return `<div class="cmabout"><h3>Your packs</h3>${cm.mine.map((p) => `
    <div class="cmline"><span class="cmlinename"><b>${esc(p.name)}</b><span class="muted small">${p.files} sounds · ${esc(cmStatusText(p))}</span></span>
      ${p.status !== 'rejected' ? `<button class="chip" data-act="cm-open-mine" data-id="${esc(p.id)}">Open</button>` : ''}
      <button class="chip" data-act="cm-remove" data-id="${esc(p.id)}">${cm.removing === p.id ? 'Click again to remove it' : 'Remove'}</button></div>`).join('')}</div>`;
}

async function cmSignIn() {
  const box = $('#cmcode');
  cm.code = (box ? box.value : cm.code).trim().toUpperCase();
  cm.meError = '';
  if (!cm.code) { cm.meError = 'Type your invite code.'; return render(); }
  try {
    const j = await cmFetch('/me', { as: 'uploader' });
    cm.me = j.name;
    workshopDig.write('communityCode', cm.code);
    cmLoadMine();
  } catch (e) { cm.me = null; cm.meError = e.message; }
  render();
}

async function cmLoadMine() {
  try { cm.mine = (await cmFetch('/mine', { as: 'uploader' })).packs; } catch (e) { cm.mine = null; }
  if (state.screen === 'community' && cm.view === 'upload') render();
}

// Hidden file pickers: a folder, a ZIP, a cover picture.
function cmInput(opts, onPick) {
  const input = document.createElement('input');
  input.type = 'file';
  Object.assign(input, opts);
  if (opts.webkitdirectory) input.setAttribute('webkitdirectory', '');
  input.hidden = true;
  document.body.appendChild(input);
  input.addEventListener('change', () => { onPick([...input.files]); input.remove(); });
  input.click();
}

// Takes the sounds you picked or dropped: [{ file, path }] or one ZIP.
function cmChoose(list, label) {
  if (list.length === 1 && /\.zip$/i.test(list[0].file.name)) {
    const z = list[0].file;
    cm.chosen = { zip: z, label: z.name, size: z.size };
    if (!cm.form.name) cm.form.name = z.name.replace(/\.zip$/i, '');
  } else {
    const keep = list.filter((x) => !/(^|\/)(\.|__MACOSX)/.test(x.path));
    const files = keep.filter((x) => CM_AUDIO.test(x.path));
    if (!files.length) { toast('No WAV, AIFF or FLAC files in there.', 4000); return; }
    files.sort((a, b) => naturally.compare(a.path, b.path));
    cm.chosen = { files, label, size: files.reduce((n, x) => n + x.file.size, 0), skipped: keep.length - files.length };
    if (!cm.form.name && label && !/sounds$/.test(label)) cm.form.name = label;
  }
  cm.sendError = cm.chosen.size > CM_MAX ? 'That\'s ' + cmMB(cm.chosen.size) + '. Packs can be up to 500 MB: split it into two packs.' : '';
  render();
}

function cmPickFolder() {
  cmInput({ webkitdirectory: true, multiple: true }, (files) => {
    if (!files.length) return;
    const top = (files[0].webkitRelativePath || '').split('/')[0];
    cmChoose(files.map((file) => ({ file, path: (file.webkitRelativePath || file.name).split('/').slice(1).join('/') || file.name })), top || 'Your sounds');
  });
}

// Dropping a folder, a ZIP or some files onto the Upload screen.
async function cmDrop(dt) {
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry && i.webkitGetAsEntry()).filter(Boolean);
  const out = [];
  const walk = async (dir, prefix) => {
    const reader = dir.createReader();
    for (;;) {
      const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
      if (!batch.length) return;
      for (const en of batch) {
        if (en.isDirectory) await walk(en, prefix + en.name + '/');
        else out.push({ file: await new Promise((res, rej) => en.file(res, rej)), path: prefix + en.name });
      }
    }
  };
  try {
    if (entries.length === 1 && entries[0].isDirectory) { await walk(entries[0], ''); return cmChoose(out, entries[0].name); }
    for (const en of entries) {
      if (en.isDirectory) await walk(en, en.name + '/');
      else out.push({ file: await new Promise((res, rej) => en.file(res, rej)), path: en.name });
    }
    cmChoose(out, out.length === 1 ? out[0].path : out.length + ' sounds');
  } catch (e) { toast('Couldn\'t read what you dropped (' + e.message + ').'); }
}

// A ZIP made here: the sounds stored as they are (they don't shrink much anyway), so it
// costs no time to pack and Crate-Digger can pull single sounds out of it quickly.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
async function cmCrc(file) {
  let c = 0xFFFFFFFF;
  for (let at = 0; at < file.size; at += 8 << 20) {
    const b = new Uint8Array(await file.slice(at, at + (8 << 20)).arrayBuffer());
    for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xFF] ^ (c >>> 8);
  }
  return (c ^ 0xFFFFFFFF) >>> 0;
}
async function cmZip(files, progress) {
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date(), time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const total = files.reduce((n, x) => n + x.file.size, 0);
  let offset = 0, read = 0;
  for (const { file, path } of files) {
    const name = enc.encode(path), crc = await cmCrc(file);
    read += file.size; progress(read / total);
    const head = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, file.size, 4], [22, file.size, 4], [26, name.length, 2], [28, 0, 2]]
      .forEach(([at, v, n]) => (n === 4 ? head.setUint32(at, v, true) : head.setUint16(at, v, true)));
    const cen = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, file.size, 4], [24, file.size, 4], [28, name.length, 2], [42, offset, 4]]
      .forEach(([at, v, n]) => (n === 4 ? cen.setUint32(at, v, true) : cen.setUint16(at, v, true)));
    parts.push(head, name, file);
    central.push(cen, name);
    offset += 30 + name.length + file.size;
  }
  const size = central.reduce((n, x) => n + x.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, offset, 4]]
    .forEach(([at, v, n]) => (n === 4 ? end.setUint32(at, v, true) : end.setUint16(at, v, true)));
  return new Blob([...parts, ...central, end], { type: 'application/zip' });
}

// One piece of the upload, with progress (fetch can't report upload progress).
function cmPut(path, body, type, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', communityBase() + path);
    x.setRequestHeader('X-Invite-Code', cm.code);
    if (type) x.setRequestHeader('Content-Type', type);
    if (onProgress) x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => {
      let j = {};
      try { j = JSON.parse(x.responseText); } catch (e) { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) resolve(j); else reject(new Error(j.error || 'Community packs said ' + x.status + '.'));
    };
    x.onerror = () => reject(new Error('The connection dropped.'));
    x.send(body);
  });
}

async function cmSubmit() {
  const f = cm.form;
  const problem = !cm.chosen ? 'Choose the folder or ZIP of sounds to upload.'
    : !f.name.trim() ? 'Give the pack a name.'
    : !f.kind ? 'Pick what kind of pack it is.'
    : f.checks.some((x) => !x) ? 'Please tick the three boxes to confirm the sounds are yours.'
    : cm.chosen.size > CM_MAX ? 'Packs can be up to 500 MB: split it into two packs.' : '';
  cm.sendError = problem;
  if (problem) return render();
  const step = (done, stage) => { cm.sending = { done, stage }; const bar = $('.cmform .stemprogress'); if (bar) { bar.querySelector('.bar div').style.width = Math.round(done * 100) + '%'; bar.querySelector('span').textContent = stage; } else render(); };
  try {
    step(0, 'Packing your sounds…');
    const blob = cm.chosen.zip || await cmZip(cm.chosen.files, (x) => step(x * 0.1, 'Packing your sounds… ' + Math.round(x * 100) + '%'));
    if (blob.size > CM_MAX) throw new Error('That\'s ' + cmMB(blob.size) + '. Packs can be up to 500 MB: split it into two packs.');
    const start = await cmFetch('/uploads', { as: 'uploader', json: {
      name: f.name.trim(), description: f.description.trim(), tags: f.tags, kind: f.kind, license: f.license, confirmed: true, size: blob.size } });
    const part = start.partSize, uploaded = [];
    for (let n = 1, at = 0; at < blob.size; n++, at += part) {
      const piece = blob.slice(at, Math.min(blob.size, at + part));
      for (let tries = 1; ; tries++) {
        try {
          uploaded.push(await cmPut('/uploads/' + start.id + '/parts/' + n, piece, 'application/octet-stream',
            (sent) => step(0.1 + 0.85 * (at + sent) / blob.size, 'Uploading… ' + cmMB(at + sent) + ' of ' + cmMB(blob.size))));
          break;
        } catch (e) { if (tries >= 3) throw e; await new Promise((r) => setTimeout(r, 2000 * tries)); }
      }
    }
    if (cm.cover) { step(0.96, 'Uploading the cover…'); await cmPut('/uploads/' + start.id + '/cover', cm.cover, cm.cover.type); }
    step(0.98, 'Checking the pack…');
    await cmFetch('/uploads/' + start.id + '/complete', { as: 'uploader', json: { parts: uploaded } });
    Object.assign(cm, { sending: null, chosen: null, cover: null, form: { name: '', description: '', tags: '', kind: '', license: 'cc0', checks: [false, false, false] } });
    toast('✓ Sent “' + f.name.trim() + '” for review. It goes live once it\'s been checked.', 6000);
    cmLoadMine();
  } catch (e) {
    cm.sending = null;
    cm.sendError = e.message;
  }
  render();
}

async function cmRemove(id) {
  if (cm.removing !== id) {
    cm.removing = id;
    render();
    setTimeout(() => { if (cm.removing === id) { cm.removing = null; if (cm.view === 'upload') render(); } }, 4000);
    return;
  }
  cm.removing = null;
  try { await cmFetch('/packs/' + encodeURIComponent(id), { as: 'uploader', method: 'DELETE' }); toast('Removed. Nobody new can get it; music already made with it stays fine.', 5000); }
  catch (e) { toast(e.message); }
  cm.packs = null; cm.loading = null;
  cmLoadMine();
}

// ---------- Reviewing (for whoever runs Community) ----------

async function cmLoadReview() {
  cm.reviewError = '';
  try {
    const [pending, all, reports, invites] = await Promise.all([
      cmFetch('/admin/packs?status=pending', { as: 'admin' }), cmFetch('/admin/packs?status=all', { as: 'admin' }),
      cmFetch('/admin/reports', { as: 'admin' }), cmFetch('/admin/invites', { as: 'admin' })]);
    cm.review = { pending: pending.packs, all: all.packs.filter((p) => p.status !== 'pending'), reports: reports.reports, invites: invites.invites };
  } catch (e) { cm.reviewError = e.message; }
  if (state.screen === 'community' && cm.view === 'review') render();
}

function cmReviewScreen() {
  const r = cm.review;
  const head = `<button class="cmback" data-act="cm-home">‹ Community packs</button>
    <div class="listhead"><h1>Review</h1><span class="muted">Only you see this: it opens with the reviewer key in Settings.</span>
      <button class="chip push" data-act="cm-review">Refresh</button></div>`;
  if (cm.reviewError) return head + `<p class="warn">${esc(cm.reviewError)}</p>`;
  if (!r) return head + '<p class="muted">Loading…</p>';
  const packLine = (p, buttons) => `<div class="cmline">${cmCover(p, 44)}<span class="cmlinename"><b>${esc(p.name)}</b>
      <span class="muted small">by ${esc(p.by)} · ${p.files} sounds · ${cmMB(p.size)} · ${esc(CM_KIND_NAME[p.kind] || p.kind)} · ${p.license === 'ccby' ? 'CC BY' : 'CC0'}${p.status !== 'pending' ? ' · ' + esc(p.status) : ''}</span></span>${buttons}</div>`;
  return head + `
    <h3>Waiting for review (${r.pending.length})</h3>
    ${r.pending.map((p) => packLine(p, `<button class="primary" data-act="cm-review-open" data-id="${esc(p.id)}">Listen</button>`)).join('') || '<p class="muted">Nothing waiting. You get an email when a pack comes in.</p>'}
    <h3>Reports (${r.reports.length})</h3>
    ${r.reports.map((x) => `<div class="cmline"><span class="cmlinename"><b>${esc(x.name || x.pack)}</b><span class="small">“${esc(x.reason)}”</span><span class="muted small">${cmAgo(x.created_at)} · pack is ${esc(x.status)}</span></span>
        ${x.status === 'live' ? `<button class="chip" data-act="cm-pause" data-id="${esc(x.pack)}">Pause pack</button>` : ''}
        <button class="chip" data-act="cm-report-done" data-id="${x.id}">Done</button></div>`).join('') || '<p class="muted">No reports.</p>'}
    <h3>Invite codes</h3>
    <p class="muted small">Make a code for each person you'd like to upload, and send it to them. The name is shown on their packs.</p>
    <div class="buttons"><input type="text" id="cminvitename" placeholder="Their producer name" maxlength="40" autocomplete="off"><button class="secondary" data-act="cm-invite">Make invite code</button></div>
    ${cm.newCode ? `<p class="cmnewcode">Code for <b>${esc(cm.newCode.name)}</b>: <span class="mono">${esc(cm.newCode.code)}</span> <button class="chip" data-act="cm-copy-code">Copy</button></p>` : ''}
    ${r.invites.map((i) => `<div class="cmline"><span class="cmlinename"><b>${esc(i.name)}</b><span class="muted small mono">${esc(i.code)}${i.active ? '' : ' · turned off'}</span></span>
        <button class="chip" data-act="cm-invite-toggle" data-id="${esc(i.code)}" data-on="${i.active ? 0 : 1}">${i.active ? 'Turn off' : 'Turn on'}</button></div>`).join('')}
    <h3>All packs</h3>
    ${r.all.map((p) => packLine(p, `<button class="chip" data-act="cm-review-open" data-id="${esc(p.id)}">Open</button>
        ${p.status === 'live' ? `<button class="chip" data-act="cm-pause" data-id="${esc(p.id)}">Pause</button>` : `<button class="chip" data-act="cm-approve" data-id="${esc(p.id)}">Put live</button>`}`)).join('') || '<p class="muted">None yet.</p>'}`;
}

async function cmAdminAction(id, action, note) {
  try {
    await cmFetch('/admin/packs/' + encodeURIComponent(id), { as: 'admin', json: { action, note: note || '' } });
    toast(action === 'approve' ? '✓ It\'s live.' : action === 'reject' ? 'Rejected. The uploader sees your note.' : 'Paused. Nobody can get it until you put it back live.', 4000);
  } catch (e) { toast(e.message); return; }
  cm.packs = null; cm.loading = null;
  cm.view = 'review';
  render();
  cmLoadReview();
}

// ---------- Buttons ----------

function communityClick(el) {
  const id = el.dataset.id;
  const findPack = (list) => (list || []).find((p) => p.id === id);
  switch (el.dataset.act) {
    case 'cm-home': stopAudio(); state.screen = 'community'; cm.view = 'list'; cmLoad(true).then(() => { if (state.screen === 'community' && cm.view === 'list') render(); }); render(); break;
    case 'cm-reload': cm.packs = null; cmLoad(true).then(render); render(); break;
    case 'cm-kind': cm.kind = id; render(); break;
    case 'cm-pack': { const p = findPack(cm.packs); if (p) cmOpenPack(p); break; }
    case 'cm-more': cm.limit += CM_PAGE; cmRedrawRows(); break;
    case 'cm-share': navigator.clipboard.writeText(cmPage(cm.pack)).then(() => toast('✓ Link copied. It opens a page with the pack\'s download.', 3500), () => toast(cmPage(cm.pack), 8000)); break;
    case 'cm-report-open': cm.reportOpen = !cm.reportOpen; render(); if (cm.reportOpen && $('#cmreason')) $('#cmreason').focus(); break;
    case 'cm-report-send': {
      const reason = ($('#cmreason') || {}).value || '';
      if (reason.trim().length < 3) { toast('Say what\'s wrong with it first.'); break; }
      cmFetch('/packs/' + encodeURIComponent(cm.pack.id) + '/report', { json: { reason } })
        .then(() => { cm.reportOpen = false; render(); toast('✓ Thanks. The report was sent and someone will look at it.', 4500); }, (e) => toast(e.message));
      break;
    }
    case 'cm-upload':
      stopAudio(); state.screen = 'community'; cm.view = 'upload'; cm.sendError = '';
      if (cm.code && !cm.me) cmSignIn(); else { if (cm.me) cmLoadMine(); render(); }
      break;
    case 'cm-signin': cmSignIn(); break;
    case 'cm-signout': Object.assign(cm, { me: null, mine: null, code: '' }); workshopDig.write('communityCode',''); render(); break;
    case 'cm-pick-folder': cmPickFolder(); break;
    case 'cm-pick-zip': cmInput({ accept: '.zip,application/zip' }, (files) => { if (files[0]) cmChoose([{ file: files[0], path: files[0].name }]); }); break;
    case 'cm-unchoose': cm.chosen = null; cm.sendError = ''; render(); break;
    case 'cm-pick-cover':
      cmInput({ accept: 'image/jpeg,image/png' }, (files) => {
        const pic = files[0];
        if (!pic) return;
        if (!/^image\/(jpeg|png)$/.test(pic.type)) toast('The cover needs to be a JPEG or PNG picture.');
        else if (pic.size > 2 * 1024 * 1024) toast('That picture is ' + cmMB(pic.size) + '. Covers can be up to 2 MB.');
        else { cm.cover = pic; render(); }
      });
      break;
    case 'cm-uncover': cm.cover = null; render(); break;
    case 'cm-submit': if (!cm.sending) cmSubmit(); break;
    case 'cm-open-mine': { const p = findPack(cm.mine); if (p) cmOpenPack(p, p.status === 'live' ? '' : 'mine'); break; }
    case 'cm-remove': cmRemove(id); break;
    case 'cm-review': stopAudio(); state.screen = 'community'; cm.view = 'review'; render(); cmLoadReview(); break;
    case 'cm-review-open': { const p = findPack(cm.review && [...cm.review.pending, ...cm.review.all]); if (p) cmOpenPack(p, p.status === 'live' ? '' : 'review'); break; }
    case 'cm-approve': cmAdminAction(id, 'approve'); break;
    case 'cm-reject': cmAdminAction(id, 'reject', ($('#cmnote-' + CSS.escape(id)) || {}).value); break;
    case 'cm-pause': cmAdminAction(id, 'pause', 'Paused by the reviewer'); break;
    case 'cm-report-done': cmFetch('/admin/reports/' + id, { as: 'admin', json: {} }).then(cmLoadReview, (e) => toast(e.message)); break;
    case 'cm-invite': {
      const name = ($('#cminvitename') || {}).value || '';
      if (!name.trim()) { toast('Type their producer name first.'); break; }
      cmFetch('/admin/invites', { as: 'admin', json: { name } }).then((j) => { cm.newCode = j; cmLoadReview(); }, (e) => toast(e.message));
      break;
    }
    case 'cm-copy-code': navigator.clipboard.writeText(cm.newCode.code).then(() => toast('✓ Copied ' + cm.newCode.code)); break;
    case 'cm-invite-toggle': cmFetch('/admin/invites/' + encodeURIComponent(id), { as: 'admin', json: { active: el.dataset.on === '1' } }).then(cmLoadReview, (e) => toast(e.message)); break;
  }
}

function communityInput(t) {
  if (t.dataset.act === 'cm-filter') { cm.filter = t.value; cm.limit = CM_PAGE; cmRedrawRows(); }
  if (t.dataset.act === 'cm-field') cm.form[t.dataset.id] = t.value;
}
function communityChange(t) {
  if (t.dataset.act === 'cm-check') cm.form.checks[Number(t.dataset.id)] = t.checked;
  if (t.dataset.act === 'cm-license') cm.form.license = t.value;
  if (t.dataset.act === 'cm-kindpick') cm.form.kind = t.value;
}
const communityDropping = () => state.screen === 'community' && cm.view === 'upload' && !!cm.me && !cm.sending;

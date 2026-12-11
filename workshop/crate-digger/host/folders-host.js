// Your sample folders, for the Live device's helper, the plugin's helper and the Mac app.
// folders.rb does the same for the browser version. You add folders of your own samples
// (on this Mac or an external drive) in the sidebar; they're remembered in
// ~/Library/Application Support/Crate-Digger/settings.json ("sampleFolders"), which every
// version of Crate-Digger shares, so a folder added in one shows up in all of them.
// Nothing is copied or changed: the files are read where they are.
//   GET  /api/folders                  -> { ok, folders: [{ id, name, path, found }] }
//   POST /api/folders/add              -> the "choose folder" window -> { ok, folder, folders } or { cancelled }
//   POST /api/folders/remove?id=       -> takes it off the list (the files stay) -> { ok, folders }
//   GET  /api/folders/list?id=         -> { ok, files: [{ p, s }], more } (p = path inside the folder, s = size)
//   GET  /api/folders/file?id=&p=      -> the sound itself (with Range, so long files can seek)
// Only audio files inside a folder on the list can be read.
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readSettings, writeSettings, osascriptChoose } = require('./save-host.js');

const AUDIO = /\.(wav|wave|aif|aiff|mp3|flac|ogg|m4a|aac)$/i;
const TYPES = { wav: 'audio/wav', wave: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', mp3: 'audio/mpeg',
  flac: 'audio/flac', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' };
const MAX_FILES = 50000;   // a whole drive would take too long to list; this is plenty for sample folders
const MAX_FOLDERS = 20000;

const idOf = (dir) => crypto.createHash('sha1').update(dir).digest('hex').slice(0, 12);
const saved = () => (Array.isArray(readSettings().sampleFolders) ? readSettings().sampleFolders : []).filter((p) => typeof p === 'string');
function isDir(p) { try { return fs.statSync(p).isDirectory(); } catch (e) { return false; } }
const describe = (dir) => ({ id: idOf(dir), name: path.basename(dir) || dir, path: dir, found: isDir(dir) });
const byId = (id) => saved().find((d) => idOf(d) === id) || null;

// Every audio file under the folder (and its folders), skipping hidden files.
async function listAudio(root) {
  const files = [];
  const queue = [''];
  let dirs = 0, more = false;
  while (queue.length) {
    const rel = queue.shift();
    if (++dirs > MAX_FOLDERS) { more = true; break; }
    let entries;
    try { entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }); } catch (e) { continue; }
    const found = [];
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === '__MACOSX') continue;
      const p = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) queue.push(p);
      else if (e.isFile() && AUDIO.test(e.name)) found.push(p);
    }
    const sizes = await Promise.all(found.map((p) => fsp.stat(path.join(root, p)).then((s) => s.size, () => null)));
    found.forEach((p, i) => { if (sizes[i] != null) files.push({ p, s: sizes[i] }); });
    if (files.length >= MAX_FILES) { files.length = MAX_FILES; more = true; break; }
  }
  return { files, more };
}

// The file for /api/folders/file, checked to be an audio file inside a listed folder.
function fileFor(id, rel) {
  const root = byId(id);
  if (!root || !rel || !AUDIO.test(rel)) return null;
  const file = path.resolve(root, rel);
  let realRoot, real;
  try { realRoot = fs.realpathSync(root); real = fs.realpathSync(file); } catch (e) { return null; }
  if (!real.startsWith(realRoot + path.sep)) return null;
  let st;
  try { st = fs.statSync(real); } catch (e) { return null; }
  if (!st.isFile()) return null;
  return { file: real, size: st.size, type: TYPES[path.extname(real).slice(1).toLowerCase()] || 'application/octet-stream' };
}

// "bytes=100-199" -> { start, end }, or null for the whole file.
function rangeOf(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (!m[1] && !m[2]) || !size) return null;
  let start, end;
  if (!m[1]) { start = Math.max(0, size - Number(m[2])); end = size - 1; }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1; }
  return start <= end && start < size ? { start, end } : 'bad';
}

// Send a file over Node's http server (the helpers).
function pipeFile(req, res, info) {
  const r = rangeOf(req.headers.range, info.size);
  if (r === 'bad') { res.writeHead(416, { 'Content-Range': 'bytes */' + info.size }); return res.end(); }
  const head = { 'Content-Type': info.type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store' };
  if (r) {
    res.writeHead(206, Object.assign(head, { 'Content-Range': `bytes ${r.start}-${r.end}/${info.size}`, 'Content-Length': r.end - r.start + 1 }));
    fs.createReadStream(info.file, r).pipe(res);
  } else {
    res.writeHead(200, Object.assign(head, { 'Content-Length': info.size }));
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(info.file).pipe(res);
  }
}

// chooseFolder(startPath) -> the folder picked, or null. The Mac app passes its own window.
function makeFolders(chooseFolder) {
  const choose = chooseFolder || ((start) => osascriptChoose(start, 'Choose a folder of your samples'));
  const all = () => saved().map(describe);
  // -> { status, json } | { file, size, type } for a sound | null (not ours)
  async function handle(method, pathname, query) {
    try {
      if (pathname === '/api/folders' && method === 'GET') return { status: 200, json: { ok: true, folders: all() } };
      if (pathname === '/api/folders/list' && method === 'GET') {
        const root = byId(query.get('id'));
        if (!root) return { status: 404, json: { ok: false, says: 'That folder isn\'t in the sidebar any more.' } };
        if (!isDir(root)) return { status: 200, json: { ok: true, missing: true, files: [] } };
        return { status: 200, json: Object.assign({ ok: true }, await listAudio(root)) };
      }
      if (pathname === '/api/folders/file' && (method === 'GET' || method === 'HEAD')) {
        const info = fileFor(query.get('id'), query.get('p'));
        return info || { status: 404, json: { ok: false, says: 'That sound isn\'t there any more.' } };
      }
      if (method !== 'POST') return null;
      if (pathname === '/api/folders/add') {
        const list = saved();
        const dir = await choose(list.length ? path.dirname(list[list.length - 1]) : path.join(os.homedir(), 'Music'));
        if (!dir) return { status: 200, json: { cancelled: true } };
        const clean = path.resolve(dir);
        if (!list.includes(clean)) writeSettings({ sampleFolders: list.concat(clean) });
        return { status: 200, json: { ok: true, folder: describe(clean), already: list.includes(clean), folders: all() } };
      }
      if (pathname === '/api/folders/remove') {
        const id = query.get('id');
        writeSettings({ sampleFolders: saved().filter((d) => idOf(d) !== id) });
        return { status: 200, json: { ok: true, folders: all() } };
      }
    } catch (e) { return { status: 500, json: { ok: false, says: e.message || String(e) } }; }
    return null;
  }
  return { handle };
}

module.exports = { makeFolders, pipeFile, rangeOf };

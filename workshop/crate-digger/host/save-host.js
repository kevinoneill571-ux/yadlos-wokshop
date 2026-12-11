// Saving exports, for the Live device's helper and the Mac app. saving.rb does the same for
// the browser version. Files go straight into the folder you picked (no new folder), and
// that folder is remembered in ~/Library/Application Support/Crate-Digger/settings.json,
// which every version of Crate-Digger shares.
//   GET  /api/export/status                  -> { ok, folder, name }   (the remembered folder, if it still exists)
//   POST /api/export/choose                  -> the "choose folder" window, starting at the remembered folder -> { token, path, name } or { cancelled }
//   POST /api/export/use                     -> { token, path, name } for the remembered folder, or { missing }
//   POST /api/export/save?token=&name=&append=   body: the file. A file that's already there gets
//                                            a -2, -3... name, except with append=1 (credits.txt), which adds to it.
// Files can only be written into a folder you picked in that window (the token says which).
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SETTINGS_DIR = path.join(os.homedir(), 'Library/Application Support/Crate-Digger');
const SETTINGS = path.join(SETTINGS_DIR, 'settings.json');
const MUSIC = path.join(os.homedir(), 'Music');

function queueSliceLab(body, root) {
  const newline = body.indexOf(10);
  if (newline < 0 || newline > 16384) throw new Error('Invalid SliceLab transfer metadata.');
  const metadata = JSON.parse(body.toString('utf8', 0, newline));
  const wav = body.subarray(newline + 1);
  if (!metadata || metadata.version !== 1 || typeof metadata.title !== 'string' || !metadata.title.trim()
      || typeof metadata.credit !== 'string' || wav.length < 44
      || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE')
    throw new Error('Invalid SliceLab transfer.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const pending = path.join(root, 'pending');
  if (fs.existsSync(pending)) throw new Error('A sample is waiting. Receive it in SliceLab before sending another.');
  const staging = fs.mkdtempSync(path.join(root, 'writing-'));
  try {
    fs.writeFileSync(path.join(staging, 'sample.wav'), wav);
    fs.writeFileSync(path.join(staging, 'sample.json'), JSON.stringify(metadata));
    fs.renameSync(staging, pending);
  } catch (e) {
    fs.rmSync(staging, { recursive: true, force: true });
    if (e.code === 'ENOTEMPTY' || e.code === 'EEXIST')
      throw new Error('A sample is waiting. Receive it in SliceLab before sending another.');
    throw e;
  }
}

function readSettings() { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')) || {}; } catch (e) { return {}; } }
function writeSettings(patch) {
  fs.mkdirSync(SETTINGS_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS, JSON.stringify(Object.assign(readSettings(), patch), null, 2) + '\n');
}
function lastFolder() {
  const f = readSettings().exportFolder;
  try { return f && fs.statSync(f).isDirectory() ? f : null; } catch (e) { return null; }
}
const clean = (s) => String(s || '').replace(/[\/\\:\x00-\x1f]+/g, '-').replace(/^[.\s-]+/, '').trim().slice(0, 150);
function freeName(dir, name) {
  const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
  let n = name;
  for (let i = 2; fs.existsSync(path.join(dir, n)); i++) n = base + '-' + i + ext;
  return n;
}

// The Mac's own "choose folder" window, through AppleScript (the folder and the prompt
// are passed as arguments, never pasted into the script).
function osascriptChoose(start, prompt) {
  const script = ['on run argv', 'activate',
    'POSIX path of (choose folder with prompt (item 2 of argv) default location (POSIX file (item 1 of argv)))', 'end run'];
  const args = [start, prompt || 'Choose where to save your WAV files'];
  return new Promise((resolve) => execFile('/usr/bin/osascript', script.flatMap((l) => ['-e', l]).concat(args), (err, out) => {
    const dir = String(out || '').trim().replace(/\/$/, '');
    resolve(err || !dir ? null : dir);
  }));
}

// chooseFolder(startPath) -> the folder picked, or null. The Mac app passes its own window.
function makeSaver(chooseFolder = osascriptChoose, digFolder = null) {
  const sliceLabFolder = digFolder || path.join(SETTINGS_DIR, 'SliceLab');
  const tokens = new Map();
  const grant = (dir) => {
    const token = crypto.randomBytes(12).toString('hex');
    tokens.set(token, dir);
    return { token, path: dir, name: path.basename(dir) };
  };
  function save(token, name, append, data) {
    const dir = tokens.get(token);
    if (!dir) throw new Error('Choose a folder first.');
    name = clean(name);
    if (!name) throw new Error('Missing file name.');
    fs.mkdirSync(dir, { recursive: true });
    if (append) { fs.appendFileSync(path.join(dir, name), data); return name; }
    const final = freeName(dir, name);
    fs.writeFileSync(path.join(dir, final), data);
    return final;
  }
  async function handle(method, pathname, query, readBody) {
    try {
      if (pathname === '/api/export/status') { const f = lastFolder(); return { status: 200, json: { ok: true, folder: f, name: f ? path.basename(f) : null, sliceLab: true, sliceLabDig: Boolean(digFolder) } }; }
      if (method !== 'POST') return null;
      if (pathname === '/api/export/slicelab') {
        queueSliceLab(await readBody(), sliceLabFolder);
        return { status: 200, json: { ok: true } };
      }
      if (pathname === '/api/export/choose') {
        const dir = await chooseFolder(lastFolder() || MUSIC);
        if (!dir) return { status: 200, json: { cancelled: true } };
        writeSettings({ exportFolder: dir });
        return { status: 200, json: grant(dir) };
      }
      if (pathname === '/api/export/use') { const f = lastFolder(); return { status: 200, json: f ? grant(f) : { missing: true } }; }
      if (pathname === '/api/export/save') {
        const name = save(query.get('token'), query.get('name'), query.get('append') === '1', await readBody());
        return { status: 200, json: { ok: true, name } };
      }
    } catch (e) { return { status: 400, json: { ok: false, says: e.message || String(e) } }; }
    return null;
  }
  return { handle, grant };
}

module.exports = { makeSaver, osascriptChoose, readSettings, writeSettings, SETTINGS };

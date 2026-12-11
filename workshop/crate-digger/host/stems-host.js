// Stem separation for Crate-Digger, using the engine of the mix[flow] app installed on
// this Mac (Demucs, run through mix[flow]'s own Python setup). Crate-Digger doesn't ship
// an engine of its own: without mix[flow], the Stems screen just says it's needed.
//
// Used by the Max for Live helper and the Mac app. server.rb has the same thing in Ruby.
// The page talks to it at:
//   GET  /api/stems/status             is mix[flow] here, and which models
//   POST /api/stems/start?model=ID     body: a WAV of the section -> { id }
//   GET  /api/stems/job?id=ID          progress, and the stems once done
//   GET  /api/stems/file?id=ID&stem=S  one stem as a WAV (32-bit float)
//   POST /api/stems/remove?id=ID       stop it if running, and delete its files

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const HOME = os.homedir();
const APPS = ['/Applications/mix[flow].app', path.join(HOME, 'Applications/mix[flow].app')];
const RUNTIME = path.join(HOME, 'Library/Application Support/@openflow/mix/runtime');
const HUB = path.join(HOME, '.cache/huggingface/hub');
const WORK = path.join(os.tmpdir(), 'crate-digger-stems');

// The same three models mix[flow] offers.
const MODELS = [
  { id: 'htdemucs_ft', label: 'Best quality · 4 stems', stems: ['vocals', 'drums', 'bass', 'other'], note: 'Slowest. About 3× faster than real time.', hub: 'htdemucs-ft' },
  { id: 'htdemucs', label: 'Fast · 4 stems', stems: ['vocals', 'drums', 'bass', 'other'], note: 'About 9× faster than real time.', hub: 'htdemucs' },
  { id: 'htdemucs_6s', label: '6 stems (adds guitar and piano)', stems: ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'], note: 'Guitar and piano are rougher than the others.', hub: 'htdemucs-6s' }
];

const jobs = new Map();

// Stems from an earlier run that wasn't closed normally: clear out anything over a day old.
try {
  for (const d of fs.readdirSync(WORK)) {
    const p = path.join(WORK, d);
    if (Date.now() - fs.statSync(p).mtimeMs > 24 * 3600 * 1000) fs.rmSync(p, { recursive: true, force: true });
  }
} catch (e) { /* no folder yet */ }

function engine() {
  const app = APPS.find((a) => fs.existsSync(path.join(a, 'Contents/Resources/app/python/separate.py')));
  if (!app) return { ok: false, says: 'Stem separation uses the mix[flow] app, and it isn\'t installed on this Mac.' };
  if (!fs.existsSync(path.join(RUNTIME, 'built.json'))) {
    return { ok: false, says: 'mix[flow] is installed but its engine isn\'t set up yet. Open mix[flow] and separate any track once, then come back.' };
  }
  const res = path.join(app, 'Contents/Resources/app');
  return { ok: true, uv: path.join(res, 'bin/uv'), bin: path.join(res, 'bin'), script: path.join(res, 'python/separate.py'), project: path.join(RUNTIME, 'env') };
}

function downloaded(hubName) {
  try { return fs.readdirSync(HUB).some((d) => d.toLowerCase().endsWith('--' + hubName)); } catch (e) { return false; }
}

function status() {
  const e = engine();
  return { ok: e.ok, says: e.says || 'Using mix[flow]\'s engine.', models: MODELS.map((m) => ({ id: m.id, label: m.label, stems: m.stems, note: m.note, downloaded: downloaded(m.hub) })) };
}

function start(modelId, wav) {
  const e = engine();
  if (!e.ok) throw new Error(e.says);
  const model = MODELS.find((m) => m.id === modelId);
  if (!model) throw new Error('Unknown model');
  if (!wav || wav.length < 100) throw new Error('No audio was sent.');
  const id = crypto.randomBytes(6).toString('hex');
  const dir = path.join(WORK, id);
  fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'input.wav'), wav);
  const job = { id, dir, state: 'running', stage: 'starting', done: 0, stems: [], says: '' };
  jobs.set(id, job);
  if (!downloaded(model.hub)) job.stage = 'downloading the ' + model.label + ' model (first time only, a few hundred MB)';
  const child = spawn(e.uv, ['run', '--project', e.project, '--quiet', 'python', e.script,
    '--input', path.join(dir, 'input.wav'), '--out', path.join(dir, 'out'), '--model', model.id],
  { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { PATH: e.bin + ':' + (process.env.PATH || '/usr/bin:/bin') }) });
  job.child = child;
  let tail = '', noise = '';
  child.stdout.on('data', (chunk) => {
    tail += chunk.toString();
    const lines = tail.split('\n');
    tail = lines.pop();
    for (const line of lines) {
      let ev; try { ev = JSON.parse(line); } catch (err) { continue; }
      if (ev.event === 'stage') job.stage = ev.stage;
      else if (ev.event === 'progress') job.done = ev.done;
      else if (ev.event === 'written') job.stems.push({ name: ev.source, rms: ev.rms });
      else if (ev.event === 'failed') job.says = ev.says;
      else if (ev.event === 'done') { job.done = 1; job.stage = 'done'; }
    }
  });
  child.stderr.on('data', (chunk) => { noise = (noise + chunk).slice(-2000); });
  child.on('error', (err) => { job.state = 'failed'; job.says = 'The engine couldn\'t start: ' + err.message; });
  child.on('exit', (code, signal) => {
    job.child = null;
    if (job.state === 'removed') return;
    if (code === 0 && job.stems.length) job.state = 'done';
    else {
      job.state = 'failed';
      const last = noise.split('\n').map((l) => l.trim()).filter(Boolean).pop();
      job.says = job.says || (signal ? 'Stopped.' : last || 'The engine stopped (code ' + code + ').');
    }
  });
  return id;
}

function view(id) {
  const j = jobs.get(id);
  if (!j) return null;
  return { id: j.id, state: j.state, stage: j.stage, done: j.done, stems: j.state === 'done' ? j.stems : [], says: j.says };
}

function filePath(id, stem) {
  const j = jobs.get(id);
  if (!j || j.state !== 'done' || !j.stems.some((s) => s.name === stem)) return null;
  return path.join(j.dir, 'out', stem + '.wav');
}

function remove(id) {
  const j = jobs.get(id);
  if (!j) return;
  j.state = 'removed';
  if (j.child) j.child.kill('SIGINT');
  jobs.delete(id);
  fs.rm(j.dir, { recursive: true, force: true }, () => {});
}

function stopAll() { for (const id of [...jobs.keys()]) remove(id); }

// One entry point for both hosts: takes the path, query and (for POSTs) the body, and
// answers with { status, json } or { status, file }.
async function handle(method, pathname, query, readBody) {
  try {
    if (pathname === '/api/stems/status') return { status: 200, json: status() };
    if (pathname === '/api/stems/start' && method === 'POST') return { status: 200, json: { id: start(query.get('model'), await readBody()) } };
    if (pathname === '/api/stems/job') { const v = view(query.get('id')); return v ? { status: 200, json: v } : { status: 404, json: { says: 'That job is gone.' } }; }
    if (pathname === '/api/stems/file') { const f = filePath(query.get('id'), query.get('stem')); return f ? { status: 200, file: f } : { status: 404, json: { says: 'No such stem.' } }; }
    if (pathname === '/api/stems/remove' && method === 'POST') { remove(query.get('id')); return { status: 200, json: { ok: true } }; }
  } catch (e) { return { status: 400, json: { says: e.message || String(e) } }; }
  return null;
}

module.exports = { handle, stopAll };

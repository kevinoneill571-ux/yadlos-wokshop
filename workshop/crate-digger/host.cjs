// Private loopback host for the embedded Crate Digger page. The random path is
// shared only with Workshop, and all routes, including media, require it.
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { makeSaver, readSettings, writeSettings } = require('./host/save-host.js');
const folderHost = require('./host/folders-host.js');
const stems = require('./host/stems-host.js');

const [session, key] = process.argv.slice(2);
if (!session || !/^[a-f0-9]{32}$/.test(key)) process.exit(1);
const prefix = '/' + key + '/';
const web = path.join(__dirname, 'web');
const saving = makeSaver();
const folders = folderHost.makeFolders();
const settingsKeys = new Set(['freesoundKey', 'europeanaKey', 'communityCode', 'communityKey']);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml',
};
const maxWavBytes = 1024 * 1024 * 1024;

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw new Error('The file is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function stageClip(req, res) {
  if (Number(req.headers['content-length']) > maxWavBytes) {
    return send(res, 413, { ok: false, says: 'The selection exceeds the 1 GB WAV limit. Try a shorter section.' });
  }
  const id = randomBytes(16).toString('hex');
  const temporary = path.join(session, id + '.part');
  let size = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size <= maxWavBytes ? null : new Error('The selection exceeds the 1 GB WAV limit.'), chunk);
    },
  });
  try {
    await pipeline(req, limit, fs.createWriteStream(temporary, { flags: 'wx', mode: 0o600 }));
    const header = Buffer.alloc(12);
    const file = await fsp.open(temporary);
    try { await file.read(header, 0, header.length, 0); } finally { await file.close(); }
    if (size <= 44 || header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      throw new Error('The selection did not produce a readable WAV.');
    }
    await fsp.rename(temporary, path.join(session, id + '.wav'));
    send(res, 200, { ok: true, id });
  } finally {
    await fsp.rm(temporary, { force: true });
  }
}

// Same sources as standalone Crate Digger, with redirects checked at each hop.
const proxyHost = /(^|\.)jamendo\.com$|^cylinders\.library\.ucsb\.edu$|^cylinders\.s3-us-west-2\.amazonaws\.com$|^cdn\.mos\.musicradar\.com$|^(www|download\d+)\.mediafire\.com$/;
function proxy(req, res, raw, hops = 0) {
  let target;
  try { target = new URL(raw); } catch { return send(res, 403, { ok: false }); }
  if (hops > 3 || target.protocol !== 'https:' || target.port || target.username || target.password || !proxyHost.test(target.hostname)) {
    return send(res, 403, { ok: false });
  }
  const headers = req.headers.range ? { Range: req.headers.range } : {};
  const request = https.request(target, { method: req.method, headers, timeout: 30_000 }, (upstream) => {
    if (upstream.statusCode >= 300 && upstream.statusCode < 400 && upstream.headers.location) {
      upstream.resume();
      try { return proxy(req, res, new URL(upstream.headers.location, target).href, hops + 1); }
      catch { return send(res, 502, { ok: false }); }
    }
    const reply = {};
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      if (upstream.headers[h]) reply[h] = upstream.headers[h];
    }
    res.writeHead(upstream.statusCode, reply);
    upstream.on('error', () => res.destroy());
    upstream.pipe(res);
  });
  request.on('error', () => { if (!res.headersSent) send(res, 502, { ok: false }); else res.destroy(); });
  request.on('timeout', () => request.destroy());
  res.once('close', () => request.destroy());
  request.end();
}

async function handle(req, res) {
  const origin = 'http://localhost:' + server.address().port;
  // Check Host as well as the secret path, so DNS rebinding cannot reach the host.
  if (req.headers.host !== new URL(origin).host || !req.url.startsWith(prefix)) return send(res, 404, { ok: false });
  if (req.method === 'POST' && req.headers.origin !== origin) return send(res, 403, { ok: false });
  const url = new URL(req.url, origin);
  if (!url.pathname.startsWith(prefix)) return send(res, 404, { ok: false });
  const route = '/' + url.pathname.slice(prefix.length);
  if (route === '/proxy' && ['GET', 'HEAD'].includes(req.method)) return proxy(req, res, url.searchParams.get('url'));
  if (route === '/api/workshop/clip' && req.method === 'POST') return stageClip(req, res);
  if (route === '/api/workshop/settings' && req.method === 'POST') {
    const { name, value } = JSON.parse((await readBody(req, 20_000)).toString('utf8'));
    if (!settingsKeys.has(name) || typeof value !== 'string' || value.length > 4096) return send(res, 400, { ok: false });
    writeSettings({ workshop: { ...readSettings().workshop, [name]: value } });
    return send(res, 200, { ok: true });
  }
  if (route === '/workshop-settings.js' && req.method === 'GET') {
    const settings = readSettings().workshop || {};
    const saved = Object.fromEntries([...settingsKeys].filter(name => typeof settings[name] === 'string').map(name => [name, settings[name]]));
    return send(res, 200, 'window.workshopDigSettings = ' + JSON.stringify(saved) + ';', types['.js']);
  }
  if (route === '/api/live') return send(res, 200, { live: false });
  let result;
  if (route.startsWith('/api/export/') && route !== '/api/export/slicelab') {
    result = await saving.handle(req.method, route, url.searchParams, () => readBody(req, maxWavBytes));
    if (route === '/api/export/status' && result) result.json.sliceLab = false;
  } else if (route === '/api/folders' || route.startsWith('/api/folders/')) {
    result = await folders.handle(req.method, route, url.searchParams);
    if (result?.file) {
      res.on('error', () => {});
      return folderHost.pipeFile(req, res, result);
    }
  } else if (route.startsWith('/api/stems/')) {
    result = await stems.handle(req.method, route, url.searchParams, () => readBody(req, 512 * 1024 * 1024));
    if (result?.file) {
      const stat = await fsp.stat(result.file);
      return folderHost.pipeFile(req, res, { file: result.file, size: stat.size, type: 'audio/wav' });
    }
  }
  if (result) return send(res, result.status, result.json);
  if (!['GET', 'HEAD'].includes(req.method)) return send(res, 405, { ok: false });
  const asset = route === '/' ? 'index.html' : decodeURIComponent(route.slice(1));
  const file = path.resolve(web, asset);
  const type = types[path.extname(file)];
  if (!type || !file.startsWith(web + path.sep)) return send(res, 404, { ok: false });
  const body = await fsp.readFile(file);
  send(res, 200, req.method === 'HEAD' ? '' : body, type);
}

const server = http.createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; connect-src 'self' blob: https:; media-src 'self' blob: data: https:; form-action 'none'; base-uri 'none'");
  handle(req, res).catch(err => {
    if (res.headersSent) res.destroy();
    else send(res, err.code === 'ENOENT' ? 404 : 400, { ok: false, says: err.message });
  });
});
server.listen(0, '127.0.0.1', () => {
  const ready = path.join(session, 'ready');
  fs.writeFileSync(ready + '.tmp', String(server.address().port), { mode: 0o600 });
  fs.renameSync(ready + '.tmp', ready);
});
function quit() { stems.stopAll(); process.exit(0); }
process.stdin.resume();
process.stdin.on('end', quit);
process.on('SIGTERM', quit);

// Waveforms for the "Grab a section" screen, and exact cutting of long records.
//
// To draw a whole record we download it once and decode it at a low sample rate
// (3,000 samples a second): plenty for a picture, and small enough that a 40-minute
// record fits easily in memory.

const WAVE_RATE = 3000;
const waveCache = new Map(); // track url -> Promise of { data, duration, bytes }

function loadWave(track, onProgress) {
  if (!waveCache.has(track.url)) {
    const p = fetchAndDecode(track, onProgress).catch((e) => { waveCache.delete(track.url); throw e; });
    waveCache.set(track.url, p);
    // Keep the last few records only.
    while (waveCache.size > 6) waveCache.delete(waveCache.keys().next().value);
  }
  return waveCache.get(track.url);
}
function waveIfReady(track) { const p = waveCache.get(track.url); return p && p.done ? p.value : null; }

async function fetchAndDecode(track, onProgress) {
  const res = await fetchTrack(track);
  if (!res.ok) throw new Error('Download failed (HTTP ' + res.status + ')');
  const total = Number(res.headers.get('content-length')) || track.size || 0;
  const reader = res.body.getReader();
  const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    if (onProgress && total) onProgress(Math.min(1, got / total));
  }
  const bytes = new Uint8Array(got);
  let o = 0; for (const c of chunks) { bytes.set(c, o); o += c.length; }
  if (onProgress) onProgress(1, 'decoding');
  const buf = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(bytes.buffer.slice(0));
  const data = mixToMono(buf);
  const entry = { data, duration: data.length / WAVE_RATE, bytes: bytes.buffer };
  const p = waveCache.get(track.url);
  if (p) { p.done = true; p.value = entry; }
  thumbFromWave(track, entry);
  return entry;
}

function mixToMono(buf) {
  if (buf.numberOfChannels === 1) return buf.getChannelData(0);
  const a = buf.getChannelData(0), b = buf.getChannelData(1), out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) / 2;
  return out;
}

// Draw the part of the record between view.start and view.end (seconds).
function drawWave(canvas, wave, view, sel, playhead) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  const colors = getComputedStyle(canvas);
  const selected = colors.getPropertyValue('--ok').trim();
  const unselected = colors.getPropertyValue('--line-strong').trim();
  g.clearRect(0, 0, w, h);
  const span = view.end - view.start;
  const xOf = (t) => (t - view.start) / span * w;
  // Selected region background.
  const sx = Math.max(0, xOf(sel.start)), ex = Math.min(w, xOf(sel.end));
  if (ex > sx) { g.fillStyle = colors.getPropertyValue('--accent-soft').trim(); g.fillRect(sx, 0, ex - sx, h); }
  // Center line.
  g.fillStyle = colors.getPropertyValue('--line').trim(); g.fillRect(0, h / 2, w, 1);
  if (wave) {
    const d = wave.data, mid = h / 2;
    // Scale to the loudest point so quiet records still fill the box.
    if (wave.peak == null) { let m = 0; for (let i = 0; i < d.length; i++) { const v = d[i] < 0 ? -d[i] : d[i]; if (v > m) m = v; } wave.peak = m || 1; }
    const gain = 0.95 / wave.peak;
    for (let x = 0; x < w; x++) {
      const t0 = view.start + x / w * span, t1 = view.start + (x + 1) / w * span;
      let i0 = Math.floor(t0 * WAVE_RATE), i1 = Math.max(i0 + 1, Math.ceil(t1 * WAVE_RATE));
      if (i1 <= 0 || i0 >= d.length) continue;
      i0 = Math.max(0, i0); i1 = Math.min(d.length, i1);
      let lo = 1, hi = -1;
      for (let i = i0; i < i1; i++) { const v = d[i]; if (v < lo) lo = v; if (v > hi) hi = v; }
      const inSel = t1 > sel.start && t0 < sel.end;
      g.fillStyle = inSel ? selected : unselected;
      const y0 = mid - hi * mid * gain, y1 = mid - lo * mid * gain;
      g.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
  }
  // Start / end lines.
  g.fillStyle = colors.color;
  if (sel.start >= view.start && sel.start <= view.end) g.fillRect(Math.round(xOf(sel.start)) - 1, 0, 2, h);
  if (sel.end >= view.start && sel.end <= view.end) g.fillRect(Math.round(xOf(sel.end)) - 1, 0, 2, h);
  // Playhead.
  if (playhead != null && playhead >= view.start && playhead <= view.end) { g.fillStyle = colors.color; g.fillRect(Math.round(xOf(playhead)), 0, 1, h); }
}

// Size of the ID3 tag block at the start of an MP3 (0 if there isn't one).
function id3Size(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(10, buffer.byteLength));
  if (b.length < 10 || b[0] !== 0x49 || b[1] !== 0x44 || b[2] !== 0x33) return 0;
  return 10 + ((b[6] & 127) << 21 | (b[7] & 127) << 14 | (b[8] & 127) << 7 | (b[9] & 127)) + (b[5] & 0x10 ? 10 : 0);
}

// ---------- Exact cuts from long records ----------
// For big MP3s we only decode the stretch around the section. MP3s don't say exactly
// which second a given byte belongs to, so we find the true position by matching that
// stretch against the record's waveform, then cut exactly at your start and end points.
async function alignedSection(track, start, end, rate) {
  const wave = await loadWave(track);
  const pad = 2;
  const dur = wave.duration;
  const from = Math.max(0, start - pad), to = Math.min(dur, end + pad);
  // Skip the tag block at the front of the file (it can hold cover art) when guessing
  // which bytes hold which seconds; the guess is then corrected by matching below.
  const audioStart = id3Size(wave.bytes);
  const bps = (wave.bytes.byteLength - audioStart) / dur;
  const chunk = wave.bytes.slice(audioStart + Math.floor(from * bps), audioStart + Math.ceil(to * bps));
  const hi = await new OfflineAudioContext(2, 1, rate).decodeAudioData(chunk.slice(0));
  const lo = mixToMono(await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(chunk.slice(0)));

  // Compare 1.5 seconds of the chunk (skipping its first half second, which can be
  // glitchy when decoding starts mid-file) against the waveform near where it should be.
  const R = WAVE_RATE, skip = Math.round(0.5 * R);
  const n = Math.min(Math.round(1.5 * R), lo.length - skip);
  let chunkStart = from, exact = false;
  if (n > R / 2) {
    const probe = lo.subarray(skip, skip + n);
    let pe = 0; for (let i = 0; i < n; i++) pe += probe[i] * probe[i];
    if (pe > 1e-4) {
      const d = wave.data;
      const score = (lag, step) => {
        let dot = 0, e = 0, p = 0;
        for (let i = 0; i < n; i += step) { const v = d[lag + i], q = probe[i]; dot += v * q; e += v * v; p += q * q; }
        return dot / Math.sqrt(e * p + 1e-12);
      };
      // Coarse pass over ±15 s around the guess (variable-bitrate files can drift),
      // then an exact pass around the best spot.
      const guess = Math.round((from + 0.5) * R);
      const lagMin = Math.max(0, guess - 15 * R), lagMax = Math.min(d.length - n, guess + 15 * R);
      let best = -Infinity, bestLag = guess;
      for (let lag = lagMin; lag <= lagMax; lag += 3) { const s = score(lag, 6); if (s > best) { best = s; bestLag = lag; } }
      const c = bestLag; best = -Infinity;
      for (let lag = Math.max(0, c - 6); lag <= Math.min(d.length - n, c + 6); lag++) { const s = score(lag, 1); if (s > best) { best = s; bestLag = lag; } }
      if (best > 0.6) { chunkStart = bestLag / R - 0.5; exact = true; }
    }
  }
  const a = Math.max(0, Math.round((start - chunkStart) * hi.sampleRate));
  const b = Math.min(hi.length, a + Math.round((end - start) * hi.sampleRate));
  const channels = [];
  for (let c = 0; c < Math.min(2, hi.numberOfChannels); c++) channels.push(hi.getChannelData(c).subarray(a, b));
  return { channels, rate: hi.sampleRate, approximate: !exact };
}

// ---------- Small waveforms in the results list ----------
// Each result shows an overview of the whole sound. Short files are downloaded and
// measured. Long MP3s (whole albums) would take too long to download just for a
// picture, so we fetch small pieces from across the file and measure those instead.
const THUMB_BARS = 64;
const THUMB_FULL_BYTES = 12 * 1024 * 1024;
const thumbs = new Map(); // track url -> Float32Array of bar heights (0..1), or null if it failed

function peaksOf(data, bars) {
  const out = new Float32Array(bars), per = data.length / bars;
  for (let b = 0; b < bars; b++) {
    let m = 0;
    for (let i = Math.floor(b * per), e = Math.min(data.length, Math.floor((b + 1) * per)); i < e; i++) { const v = Math.abs(data[i]); if (v > m) m = v; }
    out[b] = m;
  }
  return normalize(out);
}
function normalize(a) { let m = 0; for (const v of a) if (v > m) m = v; if (m > 0) for (let i = 0; i < a.length; i++) a[i] /= m; return a; }

async function fullPeaks(track) {
  const res = await fetchTrack(track);
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(await res.arrayBuffer());
  if (!track.duration) track.duration = buf.duration;
  return peaksOf(mixToMono(buf), THUMB_BARS);
}

async function sampledPeaks(track) {
  const size = track.size, piece = 24 * 1024;
  const out = new Float32Array(THUMB_BARS);
  let next = 0, got = 0;
  const one = async (b) => {
    const from = Math.floor(size * 0.01 + (size * 0.98 - piece) * b / (THUMB_BARS - 1));
    try {
      const res = await fetch(track.url, { headers: { Range: 'bytes=' + from + '-' + (from + piece - 1) } });
      if (res.status !== 206) throw new Error('no ranges');
      const buf = await new OfflineAudioContext(1, 1, WAVE_RATE).decodeAudioData(await res.arrayBuffer());
      const d = mixToMono(buf);
      let sum = 0, n = 0;
      for (let i = Math.floor(d.length * 0.15); i < d.length; i++) { sum += d[i] * d[i]; n++; }
      out[b] = n ? Math.sqrt(sum / n) : 0;
      got++;
    } catch (e) { out[b] = 0; }
  };
  const worker = async () => { while (next < THUMB_BARS) await one(next++); };
  await Promise.all([worker(), worker(), worker(), worker()]);
  if (got < THUMB_BARS / 2) throw new Error('too few pieces');
  return normalize(out);
}

// One record at a time, so the list stays quick and the archives aren't flooded.
const thumbQueue = [];
let thumbBusy = 0;
function wantThumb(track, done) {
  if (thumbs.has(track.url)) { done(); return; }
  if (thumbQueue.some((q) => q.track.url === track.url)) return;
  thumbQueue.push({ track, done });
  pumpThumbs();
}
async function pumpThumbs() {
  while (thumbBusy < 2 && thumbQueue.length) {
    const { track, done } = thumbQueue.shift();
    if (thumbs.has(track.url)) { done(); continue; }
    thumbBusy++;
    const isMp3 = /mpeg|mp3/.test(track.mime || '');
    const big = track.size && track.size > THUMB_FULL_BYTES && !track.local; // your own files are read whole
    const job = big ? (isMp3 ? sampledPeaks(track) : Promise.reject(new Error('too big'))) : fullPeaks(track);
    job.then((p) => thumbs.set(track.url, p), () => thumbs.set(track.url, null))
      .finally(() => { thumbBusy--; done(); pumpThumbs(); });
  }
}
// When a record's full waveform is loaded (for trimming), use it for the thumbnail too.
function thumbFromWave(track, wave) { if (!thumbs.get(track.url)) thumbs.set(track.url, peaksOf(wave.data, THUMB_BARS)); }

function drawThumb(canvas, peaks) {
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr)), h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, w, h);
  const mid = h / 2;
  if (!peaks) { g.fillStyle = '#333'; g.fillRect(0, mid, w, Math.max(1, dpr)); return; }
  const n = peaks.length, slot = w / n, bw = Math.max(1, slot * 0.6);
  g.fillStyle = '#8A8A8A';
  for (let i = 0; i < n; i++) {
    const bh = Math.max(dpr, peaks[i] * (h - 2));
    g.fillRect(Math.round(i * slot), Math.round(mid - bh / 2), Math.round(bw), Math.round(bh));
  }
}

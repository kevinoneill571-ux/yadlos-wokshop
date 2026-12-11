// Sounds inside sample pack ZIPs (SampleRadar, Goldbaby), without downloading the pack.
// A ZIP keeps a list of its files at the very end. Crate-Digger reads that list (a few
// KB), then fetches only the bytes of the sound you play or grab, and unpacks them here.
// The packs' servers don't let web pages read them directly, so it all goes through the
// /proxy address.
//
// A sound from a pack is a track with a `zip` field: { url, entry }. Use fetchTrack()
// and trackSrc() (below) instead of fetch(track.url) and audio.src = track.url: they
// work for every track, packed or not.

const zipLists = new Map();   // ZIP address -> promise of its file list

async function zipRange(url, range) {
  // Community packs (js/community.js) come straight from Crate-Digger's own service.
  const direct = typeof communityRequest === 'function' && communityRequest(url);
  const res = direct
    ? await fetch(direct.url, { headers: Object.assign({ Range: 'bytes=' + range }, direct.headers) })
    : await fetch(viaProxy(url), { headers: { Range: 'bytes=' + range } });
  if (res.status !== 206) throw new Error(res.ok ? 'The pack\'s server won\'t send part of the file.' : 'HTTP ' + res.status);
  return new Uint8Array(await res.arrayBuffer());
}

// The files in a ZIP: { name, method, csize, nameBytes, local }.
function zipList(url) {
  if (!zipLists.has(url)) {
    const p = (async () => {
      const tail = await zipRange(url, '-65558');
      const v = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
      let end = -1;
      for (let i = tail.length - 22; i >= 0; i--) if (v.getUint32(i, true) === 0x06054b50) { end = i; break; }
      if (end < 0) throw new Error('That pack isn\'t a ZIP file.');
      const count = v.getUint16(end + 10, true), size = v.getUint32(end + 12, true), offset = v.getUint32(end + 16, true);
      if (offset === 0xFFFFFFFF) throw new Error('That pack is too big for Crate-Digger to open.');
      const dir = size <= end ? tail.subarray(end - size, end) : await zipRange(url, offset + '-' + (offset + size - 1));
      const d = new DataView(dir.buffer, dir.byteOffset, dir.byteLength);
      const text = new TextDecoder();
      const files = [];
      for (let n = 0, p = 0; n < count && p + 46 <= dir.length && d.getUint32(p, true) === 0x02014b50; n++) {
        const nameBytes = d.getUint16(p + 28, true), extra = d.getUint16(p + 30, true), comment = d.getUint16(p + 32, true);
        files.push({
          // Packs zipped on Windows can use \ between folders.
          name: text.decode(dir.subarray(p + 46, p + 46 + nameBytes)).replace(/\\/g, '/'),
          method: d.getUint16(p + 10, true), csize: d.getUint32(p + 20, true), nameBytes,
          local: d.getUint32(p + 42, true)
        });
        p += 46 + nameBytes + extra + comment;
      }
      return files;
    })();
    p.catch(() => zipLists.delete(url));
    zipLists.set(url, p);
  }
  return zipLists.get(url);
}

// One file's bytes, unpacked.
async function zipFile(url, f) {
  // Each file starts with a short header of its own; ask for a little extra to cover it.
  let bytes = await zipRange(url, f.local + '-' + (f.local + 30 + f.nameBytes + 1024 + f.csize - 1));
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== 0x04034b50) throw new Error('That sound is damaged in the pack.');
  const start = 30 + v.getUint16(26, true) + v.getUint16(28, true);
  if (start + f.csize > bytes.length) bytes = await zipRange(url, f.local + '-' + (f.local + start + f.csize - 1));
  const packed = bytes.subarray(start, start + f.csize);
  if (f.method === 0) return packed;
  if (f.method !== 8) throw new Error('That sound is packed in a way Crate-Digger can\'t open.');
  if (typeof DecompressionStream === 'undefined') throw new Error('This browser can\'t unpack ZIP files. Try the Mac app or Chrome.');
  const out = new Blob([packed]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(out).arrayBuffer());
}

// The last few sounds pulled out of packs (or turned from AIFF into WAV), kept so
// replaying one doesn't fetch it again.
const packedSounds = new Map();   // track.url -> promise of a Blob
const PACKED_KEEP = 24;

function trackBlob(t) {
  if (!packedSounds.has(t.url)) {
    const p = t.aiff
      ? fetch(t.url).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.arrayBuffer(); }).then((b) => new Blob([aiffToWav(b)], { type: 'audio/wav' }))
      : zipFile(t.zip.url, t.zip.entry).then((bytes) => /\.aiff?$/i.test(t.zip.entry.name)
        ? new Blob([aiffToWav(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength))], { type: 'audio/wav' })
        : new Blob([bytes], { type: t.mime || 'audio/wav' }));
    p.catch(() => packedSounds.delete(t.url));
    packedSounds.set(t.url, p);
    // Let go of the oldest ones (but never the one that's playing).
    for (const [key] of packedSounds) {
      if (packedSounds.size <= PACKED_KEEP) break;
      const old = findTrackByUrl(key);
      if (old && old.blobUrl && audio.src === old.blobUrl) continue;
      if (old && old.blobUrl) { URL.revokeObjectURL(old.blobUrl); old.blobUrl = null; }
      packedSounds.delete(key);
    }
  }
  return packedSounds.get(t.url);
}

function findTrackByUrl(url) {
  for (const f of [...state.finds, ...folderFinds.values(), ...communityFinds.values()]) for (const t of f.tracks) if (t.url === url) return t;
  return null;
}

// fetch() for a track, packed or not.
async function fetchTrack(t, init) {
  if (!t.zip && !t.aiff) return fetch(t.url, init);
  const blob = await trackBlob(t);
  return new Response(blob, { headers: { 'Content-Type': blob.type, 'Content-Length': String(blob.size) } });
}

// An address the <audio> player can play, packed or not.
async function trackSrc(t) {
  if (!t.zip && !t.aiff) return t.url;
  if (!t.blobUrl) t.blobUrl = URL.createObjectURL(await trackBlob(t));
  return t.blobUrl;
}

// ---------- AIFF ----------
// Lots of sample libraries are AIFF, which Chrome (and so the Mac app and Live device)
// can't play. Sounds marked `aiff` (your folders, js/folders.js) are turned into WAV here:
// same samples, same bit depth, nothing lost. Plain AIFF and uncompressed AIFF-C work.
function aiffToWav(buffer) {
  const v = new DataView(buffer), tag = (o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));
  if (buffer.byteLength < 12 || tag(0) !== 'FORM' || !/^AIF[FC]$/.test(tag(8))) throw new Error('That isn\'t an AIFF file.');
  let channels, frames, bits, rate, data, little = false, float = false;
  for (let o = 12; o + 8 <= buffer.byteLength;) {
    const id = tag(o), size = v.getUint32(o + 4), body = o + 8;
    if (id === 'COMM') {
      channels = v.getInt16(body); frames = v.getUint32(body + 2); bits = v.getInt16(body + 6);
      // The sample rate is an 80-bit "extended" number.
      const exp = (v.getUint16(body + 8) & 0x7fff) - 16383, hi = v.getUint32(body + 10), lo = v.getUint32(body + 14);
      rate = Math.round((hi * 2 ** 32 + lo) * 2 ** (exp - 63));
      if (tag(8) === 'AIFC' && size >= 22) {
        const kind = tag(body + 18);
        if (kind === 'sowt') little = true;
        else if (kind === 'fl32' || kind === 'FL32') { float = true; bits = 32; }
        else if (kind !== 'NONE' && kind !== 'twos') throw new Error('That AIFF is compressed (' + kind.trim() + '), which Crate-Digger can\'t open. Convert it to WAV.');
      }
    } else if (id === 'SSND') {
      data = new Uint8Array(buffer, body + 8 + v.getUint32(body), Math.max(0, Math.min(size - 8 - v.getUint32(body), buffer.byteLength - body - 8 - v.getUint32(body))));
    }
    o = body + size + (size & 1);
  }
  if (!channels || !rate || !data || ![8, 16, 24, 32].includes(bits)) throw new Error('That AIFF file is damaged or an unusual kind.');
  const bytes = bits / 8, length = Math.min(data.length, frames * channels * bytes) - (Math.min(data.length, frames * channels * bytes) % bytes);
  const out = new Uint8Array(44 + length), w = new DataView(out.buffer);
  const str = (o, t) => { for (let i = 0; i < 4; i++) out[o + i] = t.charCodeAt(i); };
  str(0, 'RIFF'); w.setUint32(4, 36 + length, true); str(8, 'WAVE'); str(12, 'fmt ');
  w.setUint32(16, 16, true); w.setUint16(20, float ? 3 : 1, true); w.setUint16(22, channels, true); w.setUint32(24, rate, true);
  w.setUint32(28, rate * channels * bytes, true); w.setUint16(32, channels * bytes, true); w.setUint16(34, bits, true);
  str(36, 'data'); w.setUint32(40, length, true);
  // AIFF stores samples big-endian (and 8-bit ones signed); WAV little-endian (8-bit unsigned).
  if (bits === 8) for (let i = 0; i < length; i++) out[44 + i] = (data[i] + 128) & 255;
  else if (little) out.set(data.subarray(0, length), 44);
  else for (let i = 0; i < length; i += bytes) for (let b = 0; b < bytes; b++) out[44 + i + b] = data[i + bytes - 1 - b];
  return out;
}

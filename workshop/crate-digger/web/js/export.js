// Turning crate items into WAV files in a folder.

const FORMATS = {
  wav44: { label: 'WAV · 44.1 kHz / 16-bit', rate: 44100, bits: 16 },
  wav48: { label: 'WAV · 48 kHz / 24-bit', rate: 48000, bits: 24 }
};

// Long MP3s (whole albums, 40-minute live sets) are too big to decode at full quality
// in one go, so for those we decode just the stretch around the section and line it up
// exactly (see alignedSection in waveform.js). Shorter files are decoded whole.
const BIG_FILE_BYTES = 8 * 1024 * 1024;

async function renderSection(item, format) {
  const t = item.track;
  const isMp3 = /mpeg|mp3/.test(t.mime || '');
  const big = (t.size || 0) > BIG_FILE_BYTES || (t.duration || 0) > 600;
  if (isMp3 && big && !item.whole) {
    const { channels, rate, approximate } = await alignedSection(t, item.start, item.end, format.rate);
    return { wav: encodeWav(channels, rate, format.bits), approximate };
  }
  const cached = waveIfReady(t);
  let bytes;
  if (cached) bytes = cached.bytes.slice(0);
  else { const res = await fetchTrack(t); if (!res.ok) throw new Error('Download failed (HTTP ' + res.status + ')'); bytes = await res.arrayBuffer(); }
  const buffer = await new OfflineAudioContext(2, format.rate, format.rate).decodeAudioData(bytes);
  const from = item.whole ? 0 : Math.min(buffer.length, Math.round(item.start * buffer.sampleRate));
  const to = item.whole ? buffer.length : Math.min(buffer.length, Math.round(item.end * buffer.sampleRate));
  const channels = [];
  for (let c = 0; c < Math.min(2, buffer.numberOfChannels); c++) channels.push(buffer.getChannelData(c).subarray(from, to));
  return { wav: encodeWav(channels, buffer.sampleRate, format.bits), approximate: false };
}

function encodeWav(channels, rate, bits) {
  const frames = channels[0].length, nch = channels.length, bytesPer = bits / 8;
  const dataSize = frames * nch * bytesPer;
  const view = new DataView(new ArrayBuffer(44 + dataSize));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); view.setUint32(4, 36 + dataSize, true); str(8, 'WAVE');
  str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, nch, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * nch * bytesPer, true);
  view.setUint16(32, nch * bytesPer, true); view.setUint16(34, bits, true);
  str(36, 'data'); view.setUint32(40, dataSize, true);
  let o = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < nch; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      if (bits === 16) { view.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true); o += 2; }
      else { const v = Math.round(s < 0 ? s * 0x800000 : s * 0x7fffff); view.setUint8(o, v & 255); view.setUint8(o + 1, (v >> 8) & 255); view.setUint8(o + 2, (v >> 16) & 255); o += 3; }
    }
  }
  return new Blob([view.buffer], { type: 'audio/wav' });
}

function safeName(s, max = 40) {
  return String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, max) || 'sample';
}
function clock(t) { t = Math.max(0, t || 0); const m = Math.floor(t / 60), s = Math.floor(t % 60); return m + ':' + String(s).padStart(2, '0'); }
// Stems keep the section's name and times, with _STEM-drums (etc.) after the title.
// Exports of several files are numbered 01_, 02_...; a single file has no number.
function fileName(i, item, total = 2) {
  const tag = item.stem ? '_STEM-' + safeName(item.stem) : '';
  const times = (item.stem ? item.sectionWhole : item.whole) ? '' : '_' + clock(item.start).replace(':', 'm') + 's-' + clock(item.end).replace(':', 'm') + 's';
  return (total > 1 ? String(i + 1).padStart(2, '0') + '_' : '') + safeName(item.title) + tag + times + '.wav';
}

function creditsText(items, query) {
  const lines = ['Crate-Digger export', ...(query ? ['Search: ' + query] : []), 'Exported: ' + new Date().toLocaleString(), ''];
  items.forEach((it, i) => {
    lines.push(fileName(i, it, items.length));
    lines.push('  Title:   ' + it.title + (it.album ? ' (from ' + it.album + ')' : ''));
    if (it.creator) lines.push('  By:      ' + it.creator);
    lines.push(it.local ? '  Source:  your own file (' + it.localFile + ')' : '  Source:  ' + it.sourceName + ' - ' + it.pageUrl);
    lines.push('  Section: ' + ((it.stem ? it.sectionWhole : it.whole) ? 'whole file' : clock(it.start) + ' to ' + clock(it.end)));
    if (it.stem) lines.push('  Stem:    ' + it.stem + ' (separated with mix[flow], ' + it.stemModel + ')');
    if (it.license) lines.push('  License: ' + it.license.label + (it.license.text ? ' (' + it.license.text + ')' : '') + (it.license.url ? ' ' + it.license.url : ''));
    lines.push('');
  });
  return lines.join('\n');
}

// Where exports go. Files are saved straight into the folder you pick (no new folder is
// made), and Crate-Digger remembers that folder, so the next export goes to the same place
// without picking it again. "Change…" in the Export window picks another one.
//
// Crate-Digger's own helper on this Mac does the saving (server.rb / the Mac app / the Live
// device, see saving.rb and live/save-host.js): it shows the Mac's "choose folder" window
// and remembers the folder for every version of Crate-Digger. If the helper isn't there,
// Chrome can still save into a folder you pick (remembered until you close the page), and
// any other browser puts the WAVs in Downloads.
const canPickFolder = () => typeof window.showDirectoryPicker === 'function';
const saveTo = { helper: false, sliceLab: false, sliceLabDig: false, path: null, name: null, handle: null };
fetch('api/export/status').then((r) => (r.ok ? r.json() : null)).then((j) => {
  if (j && j.ok) {
    Object.assign(saveTo, { helper: true, sliceLab: j.sliceLab === true, sliceLabDig: j.sliceLabDig === true, path: j.folder || null, name: j.name || null });
    if (saveTo.sliceLab && typeof render === 'function') render();
  }
}).catch(() => {});
const canChooseFolder = () => saveTo.helper || canPickFolder();
const hasFolder = () => (saveTo.helper ? !!saveTo.path : !!saveTo.handle);
// "~/Music/Beats" rather than "/Users/someone/Music/Beats".
function folderLabel() {
  if (saveTo.helper) {
    if (!saveTo.path) return null;
    const p = saveTo.path.replace(/^\/Users\/[^/]+/, '~');
    return p.length > 46 ? '…/' + p.split('/').slice(-3).join('/') : p; // keep the end, where the folder's name is
  }
  return saveTo.handle ? saveTo.handle.name : null;
}

async function helperPost(what, params, body) {
  const res = await fetch('api/export/' + what + (params ? '?' + new URLSearchParams(params) : ''), { method: 'POST', body });
  return res.json().catch(() => ({ says: 'HTTP ' + res.status }));
}
// Pick a folder now (the Change… button, or the first export).
async function chooseExportFolder() {
  if (saveTo.helper) {
    const pick = await helperPost('choose');
    if (pick.cancelled) return null;
    if (!pick.token) throw new Error(pick.says || 'The folder window didn\'t open.');
    Object.assign(saveTo, { path: pick.path, name: pick.name });
    return pick;
  }
  if (canPickFolder()) {
    saveTo.handle = await window.showDirectoryPicker({ mode: 'readwrite', id: 'crate-digger', startIn: 'music' });
    return saveTo.handle;
  }
  return null;
}

// Write every file. onProgress(i, total, message) keeps the screen updated.
async function exportCrate(items, opts, onProgress) {
  let save, where;
  if (saveTo.helper) {
    let pick = saveTo.path ? await helperPost('use') : null;
    if (!pick || !pick.token) pick = await chooseExportFolder(); // first time, or the folder is gone
    if (!pick) throw new DOMException('No folder chosen', 'AbortError');
    save = async (name, blob, append) => {
      const r = await helperPost('save', { token: pick.token, name, append: append ? '1' : '' }, blob);
      if (!r.ok) throw new Error(r.says || 'Couldn\'t save');
      return r.name || name;
    };
    where = { kind: 'folder', path: folderLabel(), name: pick.name };
  } else if (canPickFolder()) {
    const dir = saveTo.handle || await chooseExportFolder();
    save = async (name, blob) => { const fh = await dir.getFileHandle(name, { create: true }); const w = await fh.createWritable(); await w.write(blob); await w.close(); return name; };
    where = { kind: 'folder', path: dir.name, name: dir.name };
  } else {
    save = async (name, blob) => { downloadBlob(blob, name); await new Promise((r) => setTimeout(r, 400)); return name; };
    where = { kind: 'downloads', path: 'Downloads', name: 'Downloads' };
  }
  const format = FORMATS[opts.format];
  const written = [], failed = [];
  for (let i = 0; i < items.length; i++) {
    const name = fileName(i, items[i], items.length);
    onProgress(i, items.length, 'Saving ' + name);
    try {
      const { wav, approximate } = await renderSection(items[i], format);
      written.push({ name: await save(name, wav), approximate });
    } catch (e) { failed.push({ name, error: e.message || String(e) }); }
  }
  // credits.txt is added to (not replaced) when it's already in the folder.
  if (opts.credits) await save('credits.txt', new Blob([creditsText(items, opts.query) + '\n'], { type: 'text/plain' }), true);
  onProgress(items.length, items.length, 'Finishing');
  return { where, folder: where.path, written, failed };
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

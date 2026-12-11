// Your own samples: add audio files from your computer. They appear under "Your files",
// above the search results, and work like any result: play them, open the trim panel,
// grab sections or add the whole file to your crate. Added on the Stems screen, they go
// straight into Stem separation as whole files. Press "Add your own files…" or drag files
// from Finder onto the window. The files are read where they are: nothing is uploaded
// anywhere, and they stay listed until you close Crate-Digger.

const LOCAL_ACCEPT = 'audio/*,.wav,.aif,.aiff,.mp3,.flac,.ogg,.m4a,.aac';
const localInput = document.createElement('input');
localInput.type = 'file';
localInput.multiple = true;
localInput.accept = LOCAL_ACCEPT;
localInput.hidden = true;
document.body.appendChild(localInput);
let localTarget = 'crate';

function pickLocalFiles(to) {
  localTarget = to || 'crate';
  localInput.value = '';
  localInput.click();
}
localInput.addEventListener('change', () => addLocalFiles([...localInput.files], localTarget));

// Each file becomes a "find" like a search result, so the trim panel works on it.
// It's read once first, to check it can be played and to learn its length.
let localCount = 0;
const localKey = (file) => file.name + ':' + file.size + ':' + file.lastModified;
async function localFind(file) {
  const bytes = await file.arrayBuffer();
  const buf = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes);
  const title = file.name.replace(/\.[^.]+$/, '') || file.name;
  return {
    id: 'mine' + (++localCount), source: 'mine', fileKey: localKey(file),
    local: true, localFile: file.name, title, creator: '', sourceName: 'Your file', pageUrl: '', license: null,
    tracks: [{ name: file.name, title, url: URL.createObjectURL(file), mime: file.type || 'audio/wav', size: file.size, duration: buf.duration, local: true }],
    trackIndex: 0, resolved: true, duration: buf.duration
  };
}

async function addLocalFiles(files, to) {
  files = files.filter((f) => /^audio\//.test(f.type) || /\.(wav|aiff?|mp3|flac|ogg|m4a|aac)$/i.test(f.name));
  if (!files.length) { toast('Those aren\'t audio files. Try WAV, MP3, FLAC, OGG or M4A.'); return; }
  toast('Reading ' + (files.length > 1 ? files.length + ' files' : files[0].name) + '…', 60000);
  let added = 0, dupes = 0;
  const bad = [];
  for (const file of files) {
    let f = state.mine.find((m) => m.fileKey === localKey(file));
    if (f) dupes++;
    else {
      try { f = await localFind(file); } catch (e) { bad.push(file.name); continue; }
      state.mine.push(f);
      added++;
    }
    if (to === 'stems') stemsQueue(crateItemFrom(f, true));
  }
  if (to === 'stems') stemsEngine();
  else if (added || dupes) { stopAudio(); state.screen = 'results'; }
  render();
  const msg = [];
  if (added) msg.push('✓ Added ' + (added > 1 ? added + ' files' : '“' + state.mine[state.mine.length - 1].title + '”') + (to === 'stems' ? ' to Stem separation.' : ' to Your files. Open one to trim it, or add it to your crate.'));
  if (dupes && !added) msg.push(dupes > 1 ? 'Those are already in Your files.' : 'That one is already in Your files.');
  if (bad.length) msg.push('Couldn\'t read ' + bad.join(', ') + ' (AIFF and some formats can\'t be opened here; WAV, MP3 and FLAC work).');
  toast(msg.join(' '), bad.length ? 8000 : 4500);
}

// Drag files from Finder anywhere onto the window. On the Stems screen they go straight in.
let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
document.addEventListener('dragenter', (e) => { if (!hasFiles(e)) return; dragDepth++; document.body.classList.add('dropping'); document.body.classList.toggle('droppack', communityDropping()); });
document.addEventListener('dragleave', (e) => { if (!hasFiles(e)) return; if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropping'); } });
document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dropping');
  if (communityDropping()) { cmDrop(e.dataTransfer); return; }   // a pack, on the Upload screen (js/community.js)
  addLocalFiles([...e.dataTransfer.files], state.screen === 'stems' ? 'stems' : 'crate');
});

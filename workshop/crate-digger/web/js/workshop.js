// Bridge between the embedded Crate Digger page and the Workshop window.
const workshopDig = {
  busy: false,
  settings: window.workshopDigSettings || {},
  read(name) { return this.settings[name] || ''; },
  write(name, value) {
    this.settings[name] = value;
    fetch('api/workshop/settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, value }),
    }).catch(() => {});
  },
};

let awaitingWorkshopClip;
const workshopOriginParam = new URLSearchParams(location.search).get('workshopOrigin');
const workshopOrigin = workshopOriginParam && workshopOriginParam !== 'null' ? workshopOriginParam : '*';
function notifyWorkshop(message) { parent.postMessage(message, workshopOrigin); }

window.addEventListener('message', ({ source, origin, data }) => {
  if (source !== parent || (workshopOrigin !== '*' && origin !== workshopOrigin)) return;
  if (data?.type === 'workshop:dig-pause') {
    stopAudio();
    stemStop();
  }
  if (data?.type === 'workshop:dig-clip-result' && awaitingWorkshopClip?.id === data.id) {
    awaitingWorkshopClip.finish(data.error);
  }
});

document.addEventListener('click', event => {
  const link = event.target.closest('a[target="_blank"]');
  if (!link || !/^https?:$/.test(link.protocol)) return;
  event.preventDefault();
  notifyWorkshop({ type: 'workshop:dig-open-link', url: link.href });
});

function addToWorkshop(id, title) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer);
      awaitingWorkshopClip = null;
      if (error) reject(new Error(error));
      else resolve();
    };
    const timer = setTimeout(() => finish('Workshop did not confirm the clip.'), 30_000);
    awaitingWorkshopClip = { id, finish };
    notifyWorkshop({ type: 'workshop:dig-clip', id, title });
  });
}

async function createWorkshopClip(item) {
  if (workshopDig.busy) return;
  const title = item.album && item.album !== item.title ? item.album + ' — ' + item.title : item.title;
  workshopDig.busy = true;
  render();
  toast('Creating audio clip…', 60_000);
  try {
    const { wav, approximate } = await renderSection(item, FORMATS.wav48);
    const answer = await fetch('api/workshop/clip', { method: 'POST', body: wav });
    const result = await answer.json();
    if (!answer.ok || !result.ok) throw new Error(result.says || 'The audio clip could not be prepared.');
    await addToWorkshop(result.id, title);
    toast('Added “' + title + '” to Clip Library.' + (approximate ? ' This source required approximate trimming.' : ''), 6500);
  } catch (error) {
    toast('Could not create the audio clip: ' + (error.message || String(error)), 6500);
  } finally {
    workshopDig.busy = false;
    render();
  }
}

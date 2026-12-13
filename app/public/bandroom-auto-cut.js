(() => {
  const angles = ['A','B','C'];
  const seconds = value => Number(value.toFixed(3));
  const displayTime = value => value.toFixed(3).replace(/\.?0+$/,'');
  const selection = (source,start,end) => ({token:source.asset,start:seconds(start),end:seconds(end)});

  function localCut(length,peaks) {
    const count = Math.max(3,Math.round(length / 5));
    const spacing = length / count;
    return Array.from({length:count},(_,index) => {
      const target = index * spacing;
      let start = target;
      let score = 0;
      if (index) {
        for (const [bin,peak] of peaks.entries()) {
          const time = (bin + .5) * length / peaks.length;
          if (Math.abs(time - target) > spacing / 5) continue;
          const onset = peak - (peaks[bin - 1] ?? peak);
          if (onset > score) {
            score = onset;
            start = time;
          }
        }
      }
      return {start:seconds(start),angle:angles[index % angles.length]};
    });
  }

  globalThis.YadloAutoCut = {
    mount(room,native,listRecordings,pauseOtherPreviews) {
      const get = name => room.querySelector('[data-auto-cut-' + name + ']');
      const dialog = room.querySelector('[data-dialog="auto-cut"]');
      const cameras = [...room.querySelectorAll('[data-auto-cut-camera]')];
      const starts = [...room.querySelectorAll('[data-auto-cut-start]')];
      const sound = get('sound');
      const soundStart = get('sound-start');
      const preview = get('preview');
      const status = get('status');
      let draft;
      let busy = false;

      function option(value,label) {
        const node = document.createElement('option');
        node.value = value;
        node.textContent = label;
        return node;
      }

      function updateSoundStart() {
        const angle = angles.indexOf(sound.value);
        if (angle >= 0) soundStart.value = starts[angle].value;
        soundStart.disabled = angle >= 0;
      }

      function clearPreview() {
        if (preview.hidden) return;
        preview.pause();
        preview.removeAttribute('src');
        preview.hidden = true;
        preview.load();
      }

      function clearDraft() {
        draft = undefined;
        get('edit').hidden = true;
        status.textContent = '';
        clearPreview();
      }

      function setup() {
        const recordings = listRecordings().filter(source => source.asset);
        return new Map(recordings.map(source => [String(source.id),source]));
      }

      function settings() {
        const recordings = setup();
        const video = cameras.map(camera => recordings.get(camera.value));
        if (video.some(source => source?.type !== 'video') || new Set(video).size !== angles.length) {
          throw new Error('Choose three different videos from the File Library.');
        }
        const angle = angles.indexOf(sound.value);
        const audio = video[angle] ?? recordings.get(sound.value);
        if (!audio) throw new Error('Choose a soundtrack.');
        const enteredOffsets = [...starts,soundStart].map(field => field.valueAsNumber);
        if (enteredOffsets.some(offset => !Number.isFinite(offset) || offset < 0)) {
          throw new Error('Enter a start time of zero or more for each recording.');
        }
        const offsets = enteredOffsets.map(seconds);
        const length = get('length').valueAsNumber;
        if (!Number.isFinite(length) || length < 6 || length > 60) {
          throw new Error('Choose a draft length from 6 to 60 seconds.');
        }
        const rounded = seconds(length);
        const sources = [...video,audio];
        const available = Math.min(...sources.map((source,index) => source.length - offsets[index]));
        if (available + 1e-6 < rounded) {
          throw new Error('The selected ranges share ' + Math.max(0,Math.floor(available * 100) / 100) +
            ' seconds. Shorten the draft or adjust the start times.');
        }
        const clips = sources.map((source,index) => selection(source,offsets[index],offsets[index] + rounded));
        return {length:rounded,video:clips.slice(0,3),audio:clips[3]};
      }

      function showDraft(config,shots) {
        clearPreview();
        draft = {config,shots};
        const list = get('shots');
        list.replaceChildren();
        shots.forEach((shot,index) => {
          const item = document.createElement('li');
          const label = document.createElement('label');
          label.className = 'cluster';
          const end = shots[index + 1]?.start ?? config.length;
          label.append(displayTime(shot.start) + '–' + displayTime(end) + ' s ');
          const select = document.createElement('select');
          select.setAttribute('aria-label','Camera for shot ' + (index + 1) + ' at ' + displayTime(shot.start) + ' seconds');
          select.append(...angles.map(angle => option(angle,'Camera ' + angle)));
          select.value = shot.angle;
          select.addEventListener('change',() => {
            shot.angle = select.value;
            clearPreview();
            status.textContent = 'Shot updated. Render a new preview to play it.';
          });
          label.append(select);
          item.append(label);
          list.append(item);
        });
        get('edit').hidden = false;
        status.textContent = 'Rough cut ready. Swap angles or render a preview.';
      }

      function videoSelections() {
        return draft.shots.reduce((clips,shot,index,shots) => {
          const source = draft.config.video[angles.indexOf(shot.angle)];
          const start = seconds(source.start + shot.start);
          const end = seconds(source.start + (shots[index + 1]?.start ?? draft.config.length));
          if (index && shot.angle === shots[index - 1].angle) clips.at(-1).end = end;
          else clips.push({token:source.token,start,end});
          return clips;
        },[]);
      }

      function setBusy(value) {
        busy = value;
        for (const name of ['settings','close','generate','generate-ai','direction','render','save']) get(name).disabled = value;
        for (const select of get('shots').querySelectorAll('select')) select.disabled = value;
        dialog.setAttribute('aria-busy',String(value));
      }

      async function run(message,operation) {
        if (busy) return;
        setBusy(true);
        status.textContent = message;
        try {
          await operation();
        } catch (error) {
          status.textContent = error?.message || String(error);
        } finally {
          setBusy(false);
        }
      }

      get('open').hidden = false;
      get('open').addEventListener('click',() => {
        pauseOtherPreviews();
        const recordings = [...setup().values()];
        const videos = recordings.filter(source => source.type === 'video');
        const previous = [...cameras,sound].map(field => field.value);
        cameras.forEach((camera,index) => {
          camera.replaceChildren(option('','Choose a video'),...videos.map(source => option(source.id,source.name)));
          if (videos.some(source => String(source.id) === previous[index])) camera.value = previous[index];
          else {
            camera.value = videos[index] ? String(videos[index].id) : '';
            starts[index].value = '0';
          }
        });
        const audio = recordings.filter(source => source.type === 'audio');
        sound.replaceChildren(...angles.map(angle => option(angle,'Camera ' + angle + ' audio')),
          ...audio.map(source => option(source.id,source.name)));
        sound.value = [...angles,...audio.map(source => String(source.id))].includes(previous[3]) ? previous[3] : 'A';
        if ([...cameras,sound].some((field,index) => field.value !== previous[index])) clearDraft();
        updateSoundStart();
        if (videos.length < angles.length) status.textContent = 'Import three videos of the same performance in the File Library first.';
        dialog.showModal();
      });
      get('close').addEventListener('click',() => dialog.close());
      dialog.addEventListener('cancel',event => { if (busy) event.preventDefault(); });
      dialog.addEventListener('close',() => preview.pause());
      for (const field of [...cameras,...starts,sound,soundStart,get('length')]) {
        field.addEventListener('input',() => {
          if (field === sound) soundStart.value = '0';
          const angle = cameras.indexOf(field);
          if (angle >= 0) starts[angle].value = '0';
          updateSoundStart();
          clearDraft();
        });
      }
      async function waveform(config) {
        try {
          const artwork = await native.clipArtwork(config.audio,'audio');
          return artwork.peaks;
        } catch {
          throw new Error('Could not read the soundtrack. Choose a recording with audio at the selected start time.');
        }
      }
      get('generate').addEventListener('click',() => run('Reading the soundtrack…',async () => {
        const config = settings();
        showDraft(config,localCut(config.length,await waveform(config)));
      }));
      async function renderPreview() {
        clearPreview();
        const recording = await native.mergeForEffects(videoSelections(),[draft.config.audio]);
        preview.src = recording.url;
        preview.hidden = false;
        status.textContent = 'Preview ready.';
      }
      get('ai-form').addEventListener('submit',event => {
        event.preventDefault();
        run('Analyzing your clips and planning an AI cut…',async () => {
          const config = settings();
          const direction = get('direction').value.trim();
          if (!direction) throw new Error('Enter an editing direction.');
          const hints = localCut(config.length,await waveform(config)).slice(1).map(shot => shot.start);
          const shots = await native.planAutoCut(config.video,direction,hints);
          showDraft(config,shots);
          status.textContent = 'AI cut ready. Rendering the preview…';
          await renderPreview();
        });
      });
      get('render').addEventListener('click',() => run('Rendering the preview…',async () => {
        if (draft) await renderPreview();
      }));
      preview.addEventListener('error',() => {
        if (!preview.hidden) status.textContent = 'The rendered preview could not play.';
      });
      get('save').addEventListener('click',() => run('Choose where to save the MP4…',async () => {
        if (!draft) return;
        preview.pause();
        const result = await native.merge(videoSelections(),[draft.config.audio],'mp4');
        status.textContent = result ? 'Saved ' + result.path : 'Save canceled.';
      }));
    }
  };
})();

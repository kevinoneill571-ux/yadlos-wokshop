(() => {
  'use strict';

  const tauri = globalThis.__TAURI_INTERNALS__;
  if (!tauri) return;
  const invoke = (command, args) => tauri.invoke(command, args);

  globalThis.YadloVisualFlow = {
    mount(root) {
      const get = key => root.querySelector('[data-' + key + ']');
      const samples = new Float32Array(1024);
      const packet = new Uint8Array(4 + samples.length * 4);
      const bytes = new DataView(packet.buffer);
      const nodes = new WeakMap();
      let context, analyser, audioNode, active = false, playing = false, generation = 0;
      let signal = false;
      let modeChange = Promise.resolve();

      function status(message) {
        const label = get('fx-native-preview-status');
        if (label.textContent !== message) label.textContent = message;
      }
      function connectAudio(player) {
          context ??= new AudioContext();
          if (!analyser) {
            analyser = context.createAnalyser();
            analyser.fftSize = samples.length;
            analyser.connect(context.destination);
          }
          let node = nodes.get(player);
          if (!node) {
            node = context.createMediaElementSource(player);
            nodes.set(player,node);
          }
          if (node !== audioNode) {
            audioNode?.disconnect();
            node.connect(analyser);
            audioNode = node;
          }
          return context.state === 'running' ? Promise.resolve() : context.resume();
      }
      function audio(player) {
        try {
          if (!player) {
            audioNode?.disconnect();
            audioNode = undefined;
            return;
          }
          connectAudio(player).catch(() => status('Select Play to enable clip audio.'));
        } catch {
          status('Clip audio analysis is unavailable.');
        }
      }
      function draw(data) {
        const frame = data instanceof ArrayBuffer ? data : ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset,data.byteOffset + data.byteLength) : Uint8Array.from(data).buffer;
        if (!frame.byteLength) {
          status('Choose a preset in Visual Flow controls.');
          return;
        }
        if (frame.byteLength < 8) return;
        const header = new DataView(frame);
        const width = header.getUint32(0,true);
        const height = header.getUint32(4,true);
        if (width !== 640 || height !== 360 || frame.byteLength !== 8 + width * height * 4) return;
        const canvas = get('fx-canvas');
        if (canvas.width !== width || canvas.height !== height) {
          canvas.width = width;
          canvas.height = height;
        }
        const rgba = new Uint8ClampedArray(frame,8);
        canvas.getContext('2d').putImageData(new ImageData(rgba,width,height),0,0);
        canvas.dataset.liveFrame = 'true';
        status(!playing ? 'Live visualizer' : signal ? 'Live · reacting to clip audio' : 'Live · waiting for clip audio');
      }
      async function pump(epoch) {
        if (!active || epoch !== generation) return;
        try {
          signal = false;
          if (playing && context?.state === 'running' && analyser) {
            analyser.getFloatTimeDomainData(samples);
            signal = samples.some(sample => Math.abs(sample) > .002);
            bytes.setUint32(0,context.sampleRate,true);
            for (let i = 0; i < samples.length; i++) bytes.setFloat32(4 + i * 4,samples[i],true);
            await invoke('bandroom_audio',packet);
          }
          const frame = await invoke('bandroom_frame');
          if (active && epoch === generation) draw(frame);
        } catch {
          if (epoch === generation) status('Waiting for the native Visual Flow renderer…');
        } finally {
          if (active && epoch === generation) setTimeout(() => pump(epoch),45);
        }
      }
      function update(page,live,transportRunning) {
        const shouldRun = live && page === 'effects';
        playing = transportRunning;
        if (active === shouldRun) return;
        active = shouldRun;
        const epoch = ++generation;
        modeChange = modeChange.catch(() => {}).then(() => invoke('bandroom_audio_mode',{active:shouldRun}));
        if (active) modeChange.catch(() => {}).then(() => pump(epoch));
        else status('');
      }
      async function writeChunk(key,blob) {
        const token = new TextEncoder().encode(key);
        for (let start = 0; start < blob.size; start += 512 * 1024) {
          const bytes = new Uint8Array(await blob.slice(start,start + 512 * 1024).arrayBuffer());
          const message = new Uint8Array(token.length + bytes.length);
          message.set(token);
          message.set(bytes,token.length);
          await invoke('bandroom_overlay_append',message);
        }
      }
      async function recordPreview({canvas,media,duration,prepare,start,paint,position,playing,stop,progress,finalizing,signal}) {
        if (!canvas.captureStream || !globalThis.MediaRecorder) throw new Error('This version of macOS cannot record the preview.');
        const codecs = media ? 'avc1,mp4a.40.2' : 'avc1';
        const mimeType = ['video/mp4;codecs=' + codecs,'video/mp4'].find(type => MediaRecorder.isTypeSupported(type));
        if (!mimeType) throw new Error('MP4 recording is unavailable on this version of macOS.');
        const audioReady = media ? connectAudio(media) : Promise.resolve();
        // Keep the initial user activation even while the native save sheet is open.
        audioReady.catch(() => {});
        const key = await invoke('bandroom_overlay_begin');
        if (!key) return null;
        let audioSink, stream, recorder, raf, onCancel;
        let saved = false;
        try {
          await audioReady;
          await prepare(signal);
          signal.throwIfAborted();
          paint();
          stream = canvas.captureStream(30);
          if (media) {
            audioSink = context.createMediaStreamDestination();
            analyser.connect(audioSink);
            for (const track of audioSink.stream.getAudioTracks()) stream.addTrack(track);
          }
          recorder = new MediaRecorder(stream,{mimeType,videoBitsPerSecond:8_000_000,audioBitsPerSecond:192_000});
          let chunks = Promise.resolve();
          let inFlight = 0, writeFailure;
          const finished = new Promise((resolve,reject) => {
            recorder.addEventListener('error',event => reject(event.error || new Error('The MP4 encoder stopped.')),{once:true});
            recorder.addEventListener('dataavailable',({data}) => {
              if (!data.size || writeFailure) return;
              inFlight += data.size;
              if (inFlight > 64 * 1024 * 1024) {
                writeFailure = new Error('The save location is too slow to keep up with the export.');
                if (recorder.state !== 'inactive') recorder.stop();
                return;
              }
              chunks = chunks.then(async () => {
                if (!signal.aborted && !writeFailure) await writeChunk(key,data);
              }).catch(error => {
                writeFailure = error;
                if (recorder.state !== 'inactive') recorder.stop();
              }).finally(() => { inFlight -= data.size; });
            });
            recorder.addEventListener('stop',() => {
              chunks.then(() => writeFailure ? reject(writeFailure) : resolve());
            },{once:true});
          });
          onCancel = () => {
            if (recorder.state !== 'inactive') recorder.stop();
            stop();
          };
          signal.addEventListener('abort',onCancel,{once:true});
          recorder.start(1000);
          start();
          if (!playing()) throw new Error('The preview could not start.');
          let reported = -1;
          function frame() {
            if (recorder.state === 'inactive') return;
            try {
              paint();
              const elapsed = position();
              if (Math.floor(elapsed) !== reported) {
                reported = Math.floor(elapsed);
                progress(elapsed);
              }
              if (!playing()) recorder.stop();
              else raf = requestAnimationFrame(frame);
            } catch (error) {
              writeFailure = error;
              if (recorder.state !== 'inactive') recorder.stop();
            }
          }
          raf = requestAnimationFrame(frame);
          await finished;
          signal.throwIfAborted();
          if (position() < duration - .15) throw new Error('Playback ended before the export finished.');
          finalizing();
          const destination = await invoke('bandroom_overlay_finish',{key,duration,withAudio:Boolean(media)});
          saved = true;
          return destination;
        } finally {
          if (raf !== undefined) cancelAnimationFrame(raf);
          if (recorder && recorder.state !== 'inactive') recorder.stop();
          if (onCancel) signal.removeEventListener('abort',onCancel);
          if (stream) for (const track of stream.getTracks()) track.stop();
          if (audioSink) analyser.disconnect(audioSink);
          stop();
          if (!saved) await invoke('bandroom_overlay_cancel',{key}).catch(() => {});
        }
      }
      get('fx-controls').addEventListener('click',() => {
        invoke('bandroom_open_controls').catch(() => status('Visual Flow controls could not open.'));
      });
      return {
        update,
        audio,
        recordPreview,
        cutClip: (clip,name,kind) => invoke('bandroom_cut_clip',{clip,name,kind}),
        exportClip: (clip,name,kind,format) => invoke('bandroom_export_clip',{clip,name,kind,format}),
        pickRecordings: () => invoke('bandroom_pick_recordings'),
        restoreRecordings: () => invoke('bandroom_restore_recordings'),
        removeRecording: token => invoke('bandroom_remove_recording',{token}),
        pickEffectsVideo: () => invoke('bandroom_pick_effects_video'),
        openDig: () => invoke('bandroom_dig_open'),
        importDigClip: (id,title) => invoke('bandroom_dig_clip',{id,title}),
        openDigLink: url => invoke('bandroom_dig_open_link',{url}),
        clipArtwork: (clip,kind) => invoke('bandroom_clip_artwork',{clip,kind}),
        planAutoCut: (video,direction,hints) => invoke('bandroom_plan_auto_cut',{video,direction,hints}),
        merge: (video,audio,format) => invoke('bandroom_merge',{video,audio,format}),
        mergeForEffects: (video,audio) => invoke('bandroom_merge_for_effects',{video,audio})
      };
    }
  };
})();

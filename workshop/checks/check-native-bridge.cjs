const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const raw = new ArrayBuffer(8 + 640 * 360 * 4);
new DataView(raw).setUint32(0,640,true);
new DataView(raw).setUint32(4,360,true);
let image, next, connections = 0;
const commands = [];
const elements = new Map();
const browser = {
  __TAURI_INTERNALS__: { async invoke(name,arg) {
    commands.push(name);
    if (name === 'bandroom_audio') {
      const bytes = new DataView(arg.buffer);
      assert.equal(bytes.getUint32(0,true),48000);
      assert.equal(bytes.getFloat32(4,true),.5);
    }
    if (name === 'bandroom_frame') return raw;
  }},
  AudioContext: class {
    state = 'running'; sampleRate = 48000; destination = {};
    createAnalyser() { return {connect() {},getFloatTimeDomainData(samples) { samples[0] = .5; }}; }
    createMediaElementSource() { return {connect() { connections++; },disconnect() { connections--; }}; }
  },
  ImageData: class {constructor(data,width,height) {Object.assign(this,{data,width,height});}},
  ArrayBuffer, Uint8Array, Uint8ClampedArray, Float32Array, DataView,
  setTimeout(fn) { next = fn; }
};
vm.runInNewContext(fs.readFileSync('app/public/bandroom-native.js','utf8'),browser);
const controls = browser.YadloVisualFlow.mount({querySelector(key) {
  if (!elements.has(key)) elements.set(key,{textContent:'',dataset:{},addEventListener() {},getContext() {return {putImageData(frame) {image = frame;}};}});
  return elements.get(key);
}});
(async () => {
  const player = {};
  controls.audio(player);
  controls.update('effects',true,true);
  await new Promise(setImmediate);
  assert.deepEqual(commands,['bandroom_audio_mode','bandroom_audio','bandroom_frame']);
  assert.equal(image.width,640);
  assert.equal(elements.get('[data-fx-canvas]').dataset.liveFrame,'true');
  assert.equal(image.height,360);
  assert.match(elements.get('[data-fx-native-preview-status]').textContent,/reacting/);
  assert.equal(connections,1);
  controls.audio(null);
  assert.equal(connections,0);
  controls.audio(player);
  assert.equal(connections,1);
  controls.update('studio',true,false);
  await new Promise(setImmediate);
  next();
  assert.deepEqual(commands,['bandroom_audio_mode','bandroom_audio','bandroom_frame','bandroom_audio_mode']);
  console.log('Verified clip PCM packet, live frame compositing input, and shutdown outside effects.');
})().catch(error => {console.error(error); process.exitCode = 1;});

'use strict';
// Hidden page that turns the PC's sound into PCM blocks.
const RAW = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };

let context = null;
let worklet = null;
let sound = null; // { stream, node }
let mic = null;
let cannotMute = false;
const silentWhenMuted = new Set(); // outputs already found out, so the next cast starts at once
let config = { active: false, mic: false, source: 'system', muteLocal: true };
let queue = Promise.resolve();

async function openContext() {
  // Nothing is played here, but do not use a context without an output (sinkId none):
  // it is not driven by the sound card's clock and drops samples when the PC is busy.
  context = new AudioContext({ sampleRate: 48000 });
  await context.audioWorklet.addModule('capture-worklet.js');
  worklet = new AudioWorkletNode(context, 'capture', { numberOfInputs: 2, numberOfOutputs: 0 });
  worklet.port.onmessage = ({ data }) => bridge.block(data.pcm, data.mic);
  await context.resume();
}

function connect(stream, input) {
  const node = context.createMediaStreamSource(stream);
  node.connect(worklet, 0, input);
  return { stream, node };
}

function disconnect(source) {
  if (!source) return null;
  source.stream.getTracks().forEach((track) => { track.onended = null; track.stop(); });
  source.node.disconnect();
  return null;
}

async function openLoopback(allowMute) {
  await bridge.allowMute(allowMute);
  // The main process answers this request with loopback audio. The video is mandatory, and unused.
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: RAW });
  stream.getVideoTracks().forEach((track) => { track.stop(); stream.removeTrack(track); });
  return stream;
}

/**
 * Some outputs (many Bluetooth ones) also silence what we capture when Windows mutes them.
 * Play a faint tone into the muted output, where nobody can hear it, and see if it arrives.
 */
async function hearsMutedOutput(stream) {
  const test = new AudioContext({ sampleRate: 48000 });
  try {
    const tone = new OscillatorNode(test, { frequency: 997 });
    const quiet = new GainNode(test, { gain: 0.003 });
    tone.connect(quiet).connect(test.destination);
    const analyser = new AnalyserNode(test, { fftSize: 2048 });
    test.createMediaStreamSource(stream).connect(analyser);
    tone.start();
    const samples = new Float32Array(analyser.fftSize);
    const end = performance.now() + 2000;
    while (performance.now() < end) {
      await new Promise((r) => setTimeout(r, 50));
      analyser.getFloatTimeDomainData(samples);
      if (samples.some((v) => Math.abs(v) > 2e-4)) return true;
    }
    return false;
  } finally {
    await test.close();
  }
}

async function defaultOutput() {
  const devices = await navigator.mediaDevices.enumerateDevices();
  const device = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === 'default');
  return device ? `${device.groupId} ${device.label}` : '';
}

async function closeContext() {
  if (context) await context.close();
  context = worklet = null;
}

async function openSound() {
  let stream;
  cannotMute = false;
  if (config.source === 'system') {
    const output = await defaultOutput();
    cannotMute = config.muteLocal && silentWhenMuted.has(output);
    stream = await openLoopback(!cannotMute);
    if (config.muteLocal && !cannotMute && !(await hearsMutedOutput(stream))) {
      stream.getTracks().forEach((track) => track.stop());
      silentWhenMuted.add(output);
      cannotMute = true;
      stream = await openLoopback(false);
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...RAW, deviceId: { exact: config.source } } });
  }
  // Windows ends the track when the default output device changes: pick up the new one.
  stream.getAudioTracks()[0].onended = () => setTimeout(() => update(config, true), 300);
  sound = connect(stream, 0);
}

function update(next, force = false) {
  queue = queue.then(async () => {
    const restart = force || next.source !== config.source || next.muteLocal !== config.muteLocal;
    config = next;
    if (sound && (!config.active || restart)) sound = disconnect(sound);
    if (mic && (!config.mic || force)) mic = disconnect(mic);
    if (!config.active || force) await closeContext(); // after a device change the old clock may be gone
    if (config.active) {
      if (!context) await openContext();
      if (!sound) await openSound();
      if (config.mic && !mic) mic = connect(await navigator.mediaDevices.getUserMedia({ audio: RAW }), 1);
    }
    bridge.state({ running: Boolean(sound), error: null, cannotMute: Boolean(sound) && cannotMute });
  }).catch((err) => {
    bridge.state({ running: Boolean(sound), error: err.message || err.name, cannotMute: false });
  });
}

let deviceTimer;
navigator.mediaDevices.addEventListener('devicechange', () => {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(() => { if (config.active) update(config, true); }, 500);
});

bridge.onConfigure((next) => update(next));
bridge.ready();

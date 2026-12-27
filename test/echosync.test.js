'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AudioHub } = require('../src/core/audio-hub');
const { Manager } = require('../src/core/manager');
const { ProbeDetector, makeProbe, planDelays } = require('../src/core/echosync');
const { FakeChromecast } = require('./fake-chromecast');
const { until, StubDiscovery, FAST } = require('./helpers');

const BLOCK = 1024;
const MIC_LATENCY = 960;

/** A room: every speaker plays its stream after its own buffer, one microphone hears them all. */
class Room {
  constructor(hub, speakers) {
    Object.assign(this, { hub, speakers });
    this.seed = 1;
  }

  noise() {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648;
    return this.seed / 1073741824 - 1;
  }

  /** One block of time: PCM goes out, and the mic records what the speakers play meanwhile. */
  async step(programme) {
    const { hub } = this;
    const mic = new Int16Array(BLOCK);
    const now = hub.frame;
    for (const s of this.speakers) {
      const audio = s.fake.audio();
      for (let i = 0; i < BLOCK; i++) {
        const at = now + i - MIC_LATENCY - s.startFrame - s.fake.bufferFrames;
        const play = (k) => (k >= 0 && k * 4 + 1 < audio.length ? audio.readInt16LE(k * 4) : 0);
        // The direct sound, then a louder reflection 9 ms later.
        mic[i] += Math.round(s.gain * (play(at) + 1.3 * play(at - 432)));
      }
    }
    for (let i = 0; i < BLOCK; i++) mic[i] += Math.round(this.noise() * 300);
    const expected = this.speakers.map((s) => s.fake.frames + BLOCK);
    hub.write(programme(now), mic);
    await until(() => this.speakers.every((s, i) => s.fake.frames >= expected[i]), 'audio delivered');
  }
}

function music(frame) {
  const pcm = Buffer.alloc(BLOCK * 4);
  for (let i = 0; i < BLOCK; i++) {
    const t = (frame + i) / 48000;
    const v = Math.round(9000 * (Math.sin(2 * Math.PI * 440 * t) + 0.5 * Math.sin(2 * Math.PI * 1320 * t)));
    pcm.writeInt16LE(v, i * 4);
    pcm.writeInt16LE(v, i * 4 + 2);
  }
  return pcm;
}

async function setup(t, specs) {
  const hub = new AudioHub({ token: 'tok' });
  await hub.listen(0, '127.0.0.1');
  const speakers = [];
  for (const [name, spec] of Object.entries(specs)) {
    const fake = await new FakeChromecast({ bufferFrames: spec.buffer }).listen();
    speakers.push({ id: name, gain: spec.gain, fake });
  }
  const discovery = new StubDiscovery(speakers.map((s) => ({
    id: s.id, name: s.id, model: 'Chromecast', host: '127.0.0.1', port: s.fake.port,
  })));
  const manager = new Manager({ hub, discovery, timing: { ...FAST, heartbeat: 5000 } });
  t.after(async () => {
    await manager.shutdown();
    for (const s of speakers) s.fake.close();
  });
  for (const s of speakers) {
    manager.cast(s.id);
    await until(() => hub.listeners.some((l) => l.id === s.id), 'listener');
    s.startFrame = hub.listeners.find((l) => l.id === s.id).startFrame;
  }
  const room = new Room(hub, speakers);
  const allPlaying = () => manager.snapshot().speakers.every((s) => s.state === 'playing');
  while (!allPlaying()) {
    await room.step(music);
    await new Promise((r) => setImmediate(r));
  }
  return { hub, manager, room };
}

async function runSync(manager, room) {
  let done = false;
  const result = manager.echoSync().finally(() => { done = true; });
  result.catch(() => {});
  while (!done) {
    await room.step(music);
    await new Promise((r) => setImmediate(r));
  }
  return result;
}

test('aligns three speakers that were seconds apart to within a millisecond', async (t) => {
  const { manager, room } = await setup(t, {
    tv: { buffer: 101234, gain: 0.25 },
    kitchen: { buffer: 24000, gain: 0.12 },
    hall: { buffer: 60321, gain: 0.05 },
  });
  const mic = [];
  manager.on('mic', (on) => mic.push(on));
  const result = await runSync(manager, room);
  assert.deepEqual(result.heard.sort(), ['hall', 'kitchen', 'tv']);
  assert.deepEqual(result.missed, []);
  assert.ok(Math.abs(result.spreadBefore - (101234 - 24000) / 48000) < 0.001, `before ${result.spreadBefore}`);
  assert.ok(result.spreadAfter < 0.001, `after ${result.spreadAfter}`);
  assert.deepEqual(mic, [true, false]);
  const tv = manager.snapshot().speakers.find((s) => s.id === 'tv');
  assert.ok(Math.abs(tv.latency - (101234 + MIC_LATENCY) / 48000) < 0.001, `latency ${tv.latency}`);
});

test('reports a speaker the microphone cannot hear and leaves it alone', async (t) => {
  const { manager, room } = await setup(t, {
    kitchen: { buffer: 24000, gain: 0.2 },
    garage: { buffer: 9600, gain: 0 },
  });
  const result = await runSync(manager, room);
  assert.deepEqual(result.heard, ['kitchen']);
  assert.deepEqual(result.missed, ['garage']);
});

test('never "finds" a probe in noise or music', () => {
  const detector = new ProbeDetector([makeProbe(0), makeProbe(1)]);
  const samples = new Float32Array(48000 * 12);
  for (let i = 0; i < samples.length; i++) {
    const loud = i > 200000 && i < 300000;
    samples[i] = (Math.random() - 0.5) * 0.05 + (loud ? 0.5 * Math.sin(i * 0.2) + 0.3 * (Math.random() - 0.5) : 0);
  }
  detector.push(samples);
  detector.flush();
  assert.equal(detector.find(0), null);
  assert.equal(detector.find(1), null);
});

test('needs something playing, and a working microphone', async (t) => {
  const hub = new AudioHub({ token: 'tok' });
  const manager = new Manager({ hub, discovery: new StubDiscovery() });
  await assert.rejects(manager.echoSync(), /Start playing/);
  const ready = await setup(t, { kitchen: { buffer: 4800, gain: 0.2 } });
  const failed = ready.manager.echoSync();
  failed.catch(() => {});
  for (let i = 0; i < 200; i++) ready.hub.write(Buffer.alloc(BLOCK * 4));
  await assert.rejects(failed, /microphone/);
  assert.equal(ready.manager.snapshot().sync, null);
});

test('everyone waits for the slowest speaker', () => {
  assert.deepEqual([...planDelays(new Map([['a', 10], ['b', 25], ['c', 25]]))], [['a', 15], ['b', 0], ['c', 0]]);
});

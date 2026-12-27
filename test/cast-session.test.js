'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AudioHub } = require('../src/core/audio-hub');
const { Manager } = require('../src/core/manager');
const { FakeChromecast } = require('./fake-chromecast');
const { until, StubDiscovery, FAST } = require('./helpers');

async function setup(t, { fake: fakeOptions, settings } = {}) {
  const fake = await new FakeChromecast({ bufferFrames: 480, ...fakeOptions }).listen();
  const hub = new AudioHub({ token: 'tok' });
  await hub.listen(0, '127.0.0.1');
  const device = { id: 'k', name: 'Kitchen', model: 'Chromecast Audio', host: '127.0.0.1', port: fake.port };
  const discovery = new StubDiscovery([device]);
  const manager = new Manager({ hub, discovery, timing: FAST, settings });
  const feed = setInterval(() => hub.write(Buffer.alloc(480 * 4, 1)), 5);
  t.after(async () => {
    clearInterval(feed);
    await manager.shutdown();
    fake.close();
  });
  const speaker = () => manager.snapshot().speakers.find((s) => s.id === 'k');
  return { fake, hub, manager, discovery, device, speaker };
}

test('casts, plays, and stops for good', async (t) => {
  const { fake, manager, hub, speaker } = await setup(t);
  const active = [];
  manager.on('active', (a) => active.push(a));
  manager.cast('k');
  await until(() => speaker().state === 'playing', 'playing');
  assert.equal(fake.loads[0].contentId, hub.streamUrl('127.0.0.1', 'k'));
  assert.equal(fake.loads[0].contentType, 'audio/wav');
  assert.equal(speaker().volume, 0.4);

  await manager.stop('k');
  assert.ok(fake.received.some((m) => m.type === 'STOP' && m.sessionId === 'session-1'));
  assert.equal(speaker().state, 'idle');
  await until(() => hub.listeners.length === 0, 'stream closed');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.loads.length, 1);
  assert.deepEqual(active, [true, false]);
});

test('volume and mute reach the speaker, and changes made elsewhere come back', async (t) => {
  const { fake, manager, speaker } = await setup(t);
  manager.cast('k');
  await until(() => speaker().state === 'playing');
  manager.stepVolume(1);
  await until(() => Math.abs(fake.volume.level - 0.45) < 1e-9, 'volume step');
  manager.toggleMute();
  await until(() => fake.volume.muted, 'mute');
  assert.ok(Math.abs(fake.volume.level - 0.45) < 1e-9);
  fake.volume = { level: 0.9, muted: false };
  fake.broadcastStatus();
  await until(() => speaker().volume === 0.9 && !speaker().muted, 'external change');
});

test('reconnects after the network drops, at the new address', async (t) => {
  const { fake, manager, device, discovery, speaker } = await setup(t);
  manager.cast('k');
  await until(() => speaker().state === 'playing');
  const moved = await new FakeChromecast({ bufferFrames: 480 }).listen();
  t.after(() => moved.close());
  discovery.devices.set('k', { ...device, port: moved.port });
  fake.dropConnections();
  await until(() => moved.loads.length === 1 && speaker().state === 'playing', 'playing again');
});

test('notices a speaker that silently disappears', async (t) => {
  const { fake, manager, speaker } = await setup(t);
  manager.cast('k');
  await until(() => speaker().state === 'playing');
  fake.silent = true;
  await until(() => speaker().state === 'retrying', 'heartbeat timeout');
  fake.silent = false;
  await until(() => speaker().state === 'playing', 'recovery');
});

test('lets go when something else is cast to the speaker', async (t) => {
  const { fake, manager, speaker } = await setup(t);
  manager.cast('k');
  await until(() => speaker().state === 'playing');
  fake.apps = [{ appId: 'OTHER', sessionId: 'other', transportId: 'x' }];
  fake.broadcastStatus();
  await until(() => speaker().state === 'idle', 'release');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fake.loads.length, 1);
});

test('restarts a stream that ends, and catches up after a pause', async (t) => {
  const { fake, manager, speaker } = await setup(t);
  manager.cast('k');
  await until(() => speaker().state === 'playing');
  fake.broadcastMedia('IDLE', { idleReason: 'FINISHED' });
  await until(() => fake.loads.length === 2 && speaker().state === 'playing', 'reload');
  fake.broadcastMedia('PAUSED');
  await until(() => speaker().state === 'paused');
  fake.broadcastMedia('PLAYING');
  await until(() => fake.loads.length === 3 && speaker().state === 'playing', 'catch up');
});

test('says so when the speaker cannot reach this PC', async (t) => {
  const { manager, speaker } = await setup(t, { fake: { fetchStream: false } });
  manager.cast('k');
  await until(() => speaker().problem === 'blocked', 'firewall hint');
});

test('survives an unreachable speaker, malformed and empty messages', async (t) => {
  const { fake, manager, device, discovery, speaker } = await setup(t);
  discovery.devices.set('k', { ...device, port: 1 });
  manager.cast('k');
  await until(() => speaker().state === 'retrying' && speaker().error, 'retry');
  discovery.devices.set('k', device);
  await until(() => speaker().state === 'playing', 'playing');
  const [client] = fake.clients;
  fake.server.send(client, 'web-1', '*', 'urn:x-cast:com.google.cast.media', 'not json');
  fake._reply(client, 'web-1', '*', 'urn:x-cast:com.google.cast.media', { type: 'MEDIA_STATUS', requestId: 0, status: [] });
  fake._reply(client, 'receiver-0', '*', 'urn:x-cast:com.google.cast.receiver', { type: 'LAUNCH_ERROR', requestId: 0 });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(speaker().state, 'playing');
});

test('resumes the speakers that were playing last time, once found', async (t) => {
  const { manager, discovery, device, speaker } = await setup(t, { settings: { resume: true, lastCast: ['k'] } });
  assert.equal(speaker().state, 'idle');
  discovery.emit('up', device);
  await until(() => speaker().state === 'playing');
  let saved = manager.settings;
  manager.on('settings', (s) => { saved = s; });
  await manager.shutdown();
  assert.deepEqual(saved.lastCast, ['k']); // quitting is not the same as pressing stop
});

test('renaming and adding by address', async (t) => {
  const { manager, speaker } = await setup(t);
  manager.rename('k', ' Bar ');
  assert.equal(speaker().name, 'Bar');
  manager.rename('k', '');
  assert.equal(speaker().name, 'Kitchen');
  manager.addManual('192.168.1.20');
  assert.equal(manager.device('manual:192.168.1.20').port, 8009);
  assert.throws(() => manager.addManual('http://x/'), /IP address/);
  await manager.removeManual('manual:192.168.1.20');
  assert.equal(manager.device('manual:192.168.1.20'), undefined);
});

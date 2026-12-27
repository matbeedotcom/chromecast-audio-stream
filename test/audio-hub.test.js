'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { AudioHub, MAX_BACKLOG_BYTES } = require('../src/core/audio-hub');
const { until } = require('./helpers');

async function setup(t) {
  const hub = new AudioHub({ token: 'secret' });
  await hub.listen(0, '127.0.0.1');
  t.after(() => hub.close());
  return hub;
}

function listen(hub, id) {
  const client = { chunks: [], ended: false };
  client.bytes = () => Buffer.concat(client.chunks);
  client.req = http.get(hub.streamUrl('127.0.0.1', id), { agent: false }, (res) => {
    client.res = res;
    res.on('data', (c) => client.chunks.push(c));
    res.on('end', () => { client.ended = true; });
    res.on('error', () => {});
  });
  client.req.on('error', () => {});
  return client;
}

const tone = (frames, value) => Buffer.from(new Int16Array(frames * 2).fill(value).buffer);

test('streams a WAV header followed by untouched PCM', async (t) => {
  const hub = await setup(t);
  const a = listen(hub, 'Küche / 1');
  await until(() => hub.listeners.length === 1);
  assert.equal(hub.listeners[0].id, 'Küche / 1');
  hub.write(tone(480, 1234));
  await until(() => a.bytes().length === 44 + 480 * 4);
  assert.equal(a.res.headers['content-type'], 'audio/wav');
  assert.equal(a.bytes().toString('latin1', 0, 4), 'RIFF');
  assert.equal(a.bytes().readUInt32LE(24), 48000);
  assert.deepEqual(a.bytes().subarray(44), tone(480, 1234));
});

test('needs the right token', async (t) => {
  const hub = await setup(t);
  for (const path of ['/', '/wrong/stream/a.wav', '/secret/other', '/secret/stream/%E0%A4%A.wav']) {
    const res = await fetch(`http://127.0.0.1:${hub.port}${path}`);
    assert.ok([400, 404].includes(res.status), path);
  }
  const page = await fetch(hub.listenUrl('127.0.0.1'));
  assert.match(await page.text(), /Start listening/);
  assert.equal(hub.listeners.length, 0);
});

test('delay() holds back one listener by exactly that many frames', async (t) => {
  const hub = await setup(t);
  const a = listen(hub, 'a');
  const b = listen(hub, 'b');
  await until(() => hub.listeners.length === 2);
  hub.write(tone(100, 1));
  hub.delay('b', 333);
  hub.write(tone(100, 2));
  await until(() => a.bytes().length === 44 + 800 && b.bytes().length === 44 + 800 + 333 * 4);
  assert.equal(a.bytes().readInt16LE(44 + 400), 2);
  assert.equal(b.bytes().readInt16LE(44 + 400), 0);
  assert.equal(b.bytes().readInt16LE(44 + 433 * 4), 2);
});

test('a stalled speaker loses old audio instead of building up lag', async (t) => {
  const hub = await setup(t);
  const slow = listen(hub, 'slow');
  const fast = listen(hub, 'fast');
  await until(() => hub.listeners.length === 2 && slow.res && fast.res);
  slow.res.pause();
  const second = tone(48000, 5);
  for (let i = 0; i < 60; i++) {
    hub.write(second);
    await new Promise((r) => setImmediate(r));
  }
  const listener = hub.listeners.find((l) => l.id === 'slow');
  assert.ok(listener.droppedFrames > 0);
  assert.equal(listener.droppedFrames % 48000, 0);
  assert.ok(listener.res.writableLength <= MAX_BACKLOG_BYTES + second.length);
  await until(() => fast.bytes().length === 44 + 60 * second.length);
});

test('probes replace the programme, each on its own stream', async (t) => {
  const hub = await setup(t);
  const a = listen(hub, 'a');
  const b = listen(hub, 'b');
  await until(() => hub.listeners.length === 2);
  hub.playProbes(new Map([['a', { frame: 5, samples: new Float32Array(10).fill(0.5) }]]));
  hub.write(tone(10, 99));
  hub.write(tone(10, 99));
  hub.stopProbes();
  hub.write(tone(10, 99));
  await until(() => a.bytes().length === 44 + 120 && b.bytes().length === 44 + 120);
  const left = (c) => Array.from({ length: 30 }, (_, i) => c.bytes().readInt16LE(44 + i * 4));
  assert.deepEqual(left(a), [...Array(5).fill(0), ...Array(10).fill(16384), ...Array(5).fill(0), ...Array(10).fill(99)]);
  assert.deepEqual(left(b), [...Array(20).fill(0), ...Array(10).fill(99)]);
});

test('uses the preferred port, or another one when it is taken', async (t) => {
  const first = await setup(t);
  const second = new AudioHub({ token: 'x' });
  t.after(() => second.close());
  await second.listen(first.port, '127.0.0.1');
  assert.notEqual(second.port, first.port);
});

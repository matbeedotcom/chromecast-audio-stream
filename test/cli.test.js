'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawn } = require('child_process');
const { FakeChromecast } = require('./fake-chromecast');

const CLI = path.join(__dirname, '../src/cli.js');

function run(args, input) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args]);
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => resolve({ code, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

test('casts PCM from stdin completely, at playing speed, then exits', async (t) => {
  const fake = await new FakeChromecast({ bufferFrames: 4800 }).listen();
  t.after(() => fake.close());
  const pcm = Buffer.alloc(48000 * 4 + 1000 * 4);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE((i * 7) % 30000, i * 2);
  const started = Date.now();
  const { code, stderr } = await run(['play', `127.0.0.1:${fake.port}`, '--port', '0'], pcm);
  assert.equal(code, 0, stderr);
  assert.match(stderr, /playing/);
  assert.ok(Date.now() - started > 950, 'sent faster than real time');
  assert.deepEqual(fake.audio(), pcm);
});

test('explains itself, and says which speaker is missing', async () => {
  const usage = await run([]);
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /Usage/);
  const missing = await run(['play', 'No such speaker', '--wait', '0.2', '--port', '0']);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /Not found: No such speaker/);
});

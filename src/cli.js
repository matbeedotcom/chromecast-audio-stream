#!/usr/bin/env node
'use strict';
// Casting without the app, on any OS: reads raw PCM (48 kHz, 16-bit, stereo) from stdin.
const crypto = require('crypto');
const { parseArgs } = require('util');
const { RATE, FRAME_BYTES } = require('./core/pcm');
const { AudioHub } = require('./core/audio-hub');
const { Discovery } = require('./core/discovery');
const { Manager } = require('./core/manager');

const USAGE = `Usage:
  audio-cast list                      Show the speakers on this network
  audio-cast play <speaker> [...]      Cast raw PCM from stdin (s16le, 48000 Hz, stereo)

<speaker> is a name from "list" or an IP address. Examples:
  ffmpeg -i song.mp3 -f s16le -ar 48000 -ac 2 - | audio-cast play Kitchen
  parec --format=s16le --rate=48000 --channels=2 -d @DEFAULT_MONITOR@ | audio-cast play "Living room"

Options:
  --port <n>    Port the speaker fetches the stream from (default 8010)
  --wait <s>    How long to look for speakers (default 5)`;

/** Hands stdin to the hub at playing speed, so a file does not race ahead of real time. */
function pump(input, hub, onEnd) {
  const block = (RATE / 50) * FRAME_BYTES;
  let next = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - next > 1000) next = Date.now(); // the machine slept: do not catch up
    while (next <= Date.now()) {
      const chunk = input.read(block); // at the end this returns whatever is left
      if (!chunk) { next = Date.now(); break; }
      hub.write(chunk.subarray(0, chunk.length - (chunk.length % FRAME_BYTES)));
      next += 20;
    }
  }, 5);
  input.on('end', () => { clearInterval(timer); onEnd(); });
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { port: { type: 'string', default: '8010' }, wait: { type: 'string', default: '5' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command, ...names] = positionals;
  if (values.help || !['list', 'play'].includes(command) || (command === 'play' && !names.length)) {
    console.error(USAGE);
    process.exitCode = values.help ? 0 : 2;
    return;
  }
  const wait = Number(values.wait) * 1000;
  const discovery = new Discovery();

  if (command === 'list') {
    discovery.start();
    await new Promise((r) => setTimeout(r, wait));
    discovery.stop();
    for (const d of discovery.devices.values()) console.log(`${d.name}\t${d.host}:${d.port}\t${d.model}`);
    if (!discovery.devices.size) console.error('No speakers found.');
    return;
  }

  const hub = new AudioHub({ token: crypto.randomBytes(12).toString('hex') });
  await hub.listen(Number(values.port));
  const manager = new Manager({ hub, discovery });
  manager.start();
  const quit = async (code) => { await manager.shutdown(); process.exit(code); };
  process.on('SIGINT', () => quit(0));

  const find = (name) => {
    if (/^\d+(\.\d+){3}(:\d+)?$/.test(name)) { manager.addManual(name); return `manual:${name}`; }
    return [...discovery.devices.values()].find((d) => d.name.toLowerCase() === name.toLowerCase())?.id;
  };
  const deadline = Date.now() + wait;
  while (names.some((n) => !find(n)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  const missing = names.filter((n) => !find(n));
  if (missing.length) {
    console.error(`Not found: ${missing.join(', ')}`);
    await quit(1);
  }

  const reported = new Map();
  manager.on('change', () => {
    for (const [id, session] of manager.sessions) {
      const line = session.problem === 'blocked'
        ? `cannot reach this computer on port ${hub.port}; check the firewall`
        : session.state + (session.state === 'retrying' ? ` (${session.lastError})` : '');
      if (reported.get(id) !== line) console.error(`${manager.nameOf(id)}: ${line}`);
      reported.set(id, line);
    }
    if (reported.size && !manager.sessions.size) quit(0);
  });
  for (const name of names) manager.cast(find(name));
  await new Promise((resolve) => {
    if (hub.listeners.length) resolve();
    else hub.once('listener', resolve);
  });
  pump(process.stdin, hub, () => {
    // Let the speakers play what they have buffered; they report back when done.
    for (const session of manager.sessions.values()) session.finite = true;
    hub.endAll();
  });
}

main().catch((err) => { console.error(err.message); process.exit(1); });

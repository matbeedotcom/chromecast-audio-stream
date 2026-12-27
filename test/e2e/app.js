'use strict';
// Runs the real app against a simulated Chromecast: `npx electron test/e2e/app.js`
// Plays a 997 Hz tone at -60 dB, too faint to hear, and checks it arrives intact.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { app, BrowserWindow } = require('electron');
const { FakeChromecast } = require('../fake-chromecast');
const { until } = require('../helpers');

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-cast-e2e-'));
process.env.AUDIO_CAST_DATA = data;
const marker = path.join(data, 'pc-is-muted');
const shots = process.env.SHOTS;

function fail(err) {
  console.error('E2E FAILED:', err.message);
  app.exit(1);
}
process.on('unhandledRejection', fail);
setTimeout(() => fail(new Error('timed out')), 40000);

(async () => {
  const fake = await new FakeChromecast({ bufferFrames: 9600 }).listen();
  const id = `manual:127.0.0.1:${fake.port}`;
  fs.writeFileSync(path.join(data, 'settings.json'), JSON.stringify({
    manual: [`127.0.0.1:${fake.port}`], names: { [id]: 'Test speaker' }, resume: true, lastCast: [id],
  }));
  require('../../src/app/main.js');
  await app.whenReady();
  const panel = () => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('panel.html'));
  await until(() => panel() && !panel().webContents.isLoading(), 'panel', 10000);
  await until(() => fake.loads.length === 1, 'resumed cast', 10000);
  await until(() => fs.existsSync(marker), 'mute marker', 5000);
  await until(() => fake.frames > 9600, 'audio', 10000);
  const ui = (js) => panel().webContents.executeJavaScript(js);
  // Capture may take a few seconds: the app first finds out whether this output can be muted.
  let capturing = false;
  for (let i = 0; i < 100 && !capturing; i++) {
    await new Promise((r) => setTimeout(r, 100));
    ({ capturing } = await ui('audioCast.call("state")'));
  }
  if (!capturing) throw new Error('capture did not start');

  const player = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  await player.loadURL('data:text/html,<title>tone</title>');
  await player.webContents.executeJavaScript(`{
    const c = new AudioContext(), o = c.createOscillator(), g = c.createGain();
    o.frequency.value = 997; g.gain.value = 0.001; o.connect(g).connect(c.destination); o.start(); c.resume(); }`, true);
  await new Promise((r) => setTimeout(r, 1500));
  const from = fake.frames;
  await until(() => fake.frames >= from + 3 * 48000, '3 s of tone', 8000);
  report(fake.audio(), from);

  console.log(fs.existsSync(marker) ? 'casting with this PC muted' : 'this output cannot be muted: casting unmuted');
  const text = await ui('document.getElementById("speakers").innerText');
  if (!/Test speaker/.test(text) || !/Playing/.test(text)) throw new Error(`Panel shows: ${text}`);
  if (shots) {
    // Other people's speakers on this network do not belong in a screenshot.
    await ui('document.querySelectorAll("#speakers li:not(.on)").forEach((n) => n.remove())');
    panel().showInactive();
    await new Promise((r) => setTimeout(r, 400));
    fs.writeFileSync(path.join(shots, 'panel.png'), (await panel().webContents.capturePage()).toPNG());
    await ui('document.getElementById("toggle-settings").click()');
    await new Promise((r) => setTimeout(r, 400));
    await ui('document.querySelectorAll("#links input").forEach((n) => { n.value = "http://192.168.1.10:8010/…/listen"; })');
    fs.writeFileSync(path.join(shots, 'settings.png'), (await panel().webContents.capturePage()).toPNG());
  }

  // Any browser can be a speaker too.
  const [link] = await ui('audioCast.call("state").then((s) => s.listenUrls)');
  const browser = new BrowserWindow({ show: false });
  browser.webContents.setAudioMuted(true);
  await browser.loadURL(link);
  await browser.webContents.executeJavaScript('document.getElementById("b").click()', true);
  let page = '';
  for (let i = 0; i < 100 && !/Playing\./.test(page); i++) {
    await new Promise((r) => setTimeout(r, 100));
    page = await browser.webContents.executeJavaScript('document.getElementById("s").textContent');
  }
  if (!/Playing\./.test(page)) throw new Error(`Browser speaker says: ${page}`);
  if (!/Browser at/.test(await ui('document.getElementById("speakers").innerText'))) throw new Error('Browser speaker is not listed');
  browser.destroy();
  console.log('browser speaker works');

  // Stop from the panel: the speaker is released and Windows gets its sound back.
  await ui(`document.querySelector('[aria-label="Stop Test speaker"]').click()`);
  await until(() => fake.received.some((m) => m.type === 'STOP'), 'stop', 5000);
  await until(() => !fs.existsSync(marker), 'marker removed', 5000);
  console.log('E2E OK');
  fake.close();
  app.quit();
})().catch(fail);

/** Fits the tone second by second; a click, gap or resampling fault leaves a large residual. */
function report(audio, from) {
  const RATE = 48000;
  const w = (2 * Math.PI * 997) / RATE;
  for (let s = 0; s < 3; s++) {
    let a = 0, b = 0, energy = 0;
    const at = (i) => audio.readInt16LE((from + s * RATE + i) * 4) / 32768;
    for (let i = 0; i < RATE; i++) { a += at(i) * Math.cos(w * i); b += at(i) * Math.sin(w * i); energy += at(i) ** 2; }
    a *= 2 / RATE; b *= 2 / RATE;
    const tone = (a * a + b * b) / 2;
    const residual = Math.max(energy / RATE - tone, 1e-12);
    const snr = 10 * Math.log10(tone / residual);
    console.log(`second ${s + 1}: level ${Math.hypot(a, b).toFixed(4)}, tone to noise ${snr.toFixed(1)} dB`);
    if (!(snr > 25)) throw new Error('The tone did not arrive cleanly');
  }
}

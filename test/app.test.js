'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { placePanel } = require('../src/app/placement');
const { loadSettings, saveSettings, DEFAULTS } = require('../src/app/settings');

test('the panel is always fully on screen, wherever the taskbar is', () => {
  const panel = { width: 380, height: 580 };
  const taskbars = {
    bottom: [{ x: 1700, y: 1040, width: 24, height: 40 }, { x: 0, y: 0, width: 1920, height: 1040 }],
    top: [{ x: 1700, y: 0, width: 24, height: 40 }, { x: 0, y: 40, width: 1920, height: 1040 }],
    left: [{ x: 0, y: 1000, width: 60, height: 24 }, { x: 60, y: 0, width: 1860, height: 1080 }],
    right: [{ x: 1860, y: 1000, width: 60, height: 24 }, { x: 0, y: 0, width: 1860, height: 1080 }],
    secondScreenAbove: [{ x: -300, y: -40, width: 24, height: 40 }, { x: -1920, y: -1080, width: 1920, height: 1040 }],
    unknown: [{ x: 0, y: 0, width: 0, height: 0 }, { x: 0, y: 0, width: 1366, height: 728 }],
  };
  for (const [name, [tray, area]] of Object.entries(taskbars)) {
    const { x, y } = placePanel(tray, panel, area);
    assert.ok(x >= area.x && x + panel.width <= area.x + area.width, `${name} x=${x}`);
    assert.ok(y >= area.y && y + panel.height <= area.y + area.height, `${name} y=${y}`);
  }
  assert.equal(placePanel(...[taskbars.top[0], panel, taskbars.top[1]]).y, 48);
});

test('settings survive a restart and a damaged file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-cast-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'settings.json');
  const first = loadSettings(file);
  assert.match(first.token, /^[0-9a-f]{24}$/);
  saveSettings(file, { ...first, resume: true });
  assert.deepEqual(loadSettings(file), { ...first, resume: true });
  fs.writeFileSync(file, '{"resume": tr');
  assert.equal(loadSettings(file).resume, DEFAULTS.resume);
});

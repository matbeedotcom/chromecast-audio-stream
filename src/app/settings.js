'use strict';
const fs = require('fs');
const crypto = require('crypto');

const DEFAULTS = {
  names: {},
  manual: [],
  lastCast: [],
  resume: false,
  muteLocal: true,
  shortcuts: false,
  source: 'system',
};

function loadSettings(file) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    // First start, or a damaged file: begin with the defaults.
  }
  // A stable token keeps browser and Raspberry Pi links working after a restart.
  return { ...DEFAULTS, token: crypto.randomBytes(12).toString('hex'), ...saved };
}

function saveSettings(file, settings) {
  // Write then rename, so a crash can never leave half a file behind.
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(settings, null, 2));
  fs.renameSync(`${file}.tmp`, file);
}

module.exports = { loadSettings, saveSettings, DEFAULTS };

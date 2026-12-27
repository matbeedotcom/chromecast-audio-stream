'use strict';
// Everything in the app is 48 kHz, 16-bit, stereo PCM. One format, no transcoding.
const RATE = 48000;
const FRAME_BYTES = 4;

/** A WAV header for a stream with no known end (sizes are the "unknown" value). */
function wavHeader() {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(0xffffffff, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(2, 22); // channels
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * FRAME_BYTES, 28);
  h.writeUInt16LE(FRAME_BYTES, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(0xffffffff, 40);
  return h;
}

module.exports = { RATE, FRAME_BYTES, wavHeader };

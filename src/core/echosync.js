'use strict';
/**
 * EchoSync: line up speakers by listening to them.
 *
 * Every speaker buffers a different amount, so the same stream comes out at
 * different times. Each speaker gets its own noise burst; the PC's microphone
 * records the room; cross-correlating the recording with each burst tells how
 * late that speaker is. The fast ones are then held back with silence.
 *
 * The microphone and the stream share one audio clock, so the numbers are
 * sample-accurate. The microphone's own delay is the same for every speaker
 * and cancels out.
 */
const { RATE } = require('./pcm');

const PROBE_FRAMES = RATE / 2;
const PROBE_GAP_FRAMES = Math.round(RATE * 0.7);
const FFT_SIZE = 1 << 16;
const HOP = FFT_SIZE - PROBE_FRAMES;
const BAND = [800, 6000].map((hz) => Math.round((hz * FFT_SIZE) / RATE));
// Similarity between probe and recording, 0..1. Unrelated sound stays below ~0.07.
const MIN_SCORE = 0.1;
// A reflection can be louder than the direct sound, but it is always later.
const DIRECT_WINDOW = Math.round(RATE * 0.03);

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** In-place radix-2 FFT. */
function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const { cos, sin } = twiddles(len);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wi = inverse ? sin[k] : -sin[k];
        const a = i + k;
        const b = a + half;
        const xr = re[b] * cos[k] - im[b] * wi;
        const xi = re[b] * wi + im[b] * cos[k];
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const twiddleCache = new Map();
function twiddles(len) {
  let t = twiddleCache.get(len);
  if (!t) {
    const half = len >> 1;
    t = { cos: new Float64Array(half), sin: new Float64Array(half) };
    for (let k = 0; k < half; k++) {
      t.cos[k] = Math.cos((2 * Math.PI * k) / len);
      t.sin[k] = Math.sin((2 * Math.PI * k) / len);
    }
    twiddleCache.set(len, t);
  }
  return t;
}

/** Noise limited to 800 Hz - 6 kHz: small speakers can play it and laptop mics can hear it. */
function makeProbe(index, level = 0.3) {
  const random = mulberry32(0x5eed + index * 7919);
  const re = new Float64Array(FFT_SIZE);
  const im = new Float64Array(FFT_SIZE);
  for (let k = BAND[0]; k < BAND[1]; k++) {
    const phase = 2 * Math.PI * random();
    re[k] = Math.cos(phase);
    im[k] = Math.sin(phase);
  }
  fft(re, im, true);
  const out = new Float32Array(PROBE_FRAMES);
  const fade = RATE / 100;
  let peak = 0;
  for (let i = 0; i < PROBE_FRAMES; i++) {
    out[i] = re[i] * Math.min(1, i / fade, (PROBE_FRAMES - 1 - i) / fade);
    peak = Math.max(peak, Math.abs(out[i]));
  }
  for (let i = 0; i < PROBE_FRAMES; i++) out[i] *= level / peak;
  return out;
}

/** Correlates a recording with several probes as it comes in, in short slices of work. */
class ProbeDetector {
  constructor(probes) {
    this.tracks = probes.map((probe) => {
      const norm = Math.sqrt(probe.reduce((sum, v) => sum + v * v, 0));
      const samples = probe.map((v) => v / norm);
      const re = new Float64Array(FFT_SIZE);
      const im = new Float64Array(FFT_SIZE);
      re.set(samples);
      fft(re, im);
      return { re, im, corr: [] };
    });
    this.buffer = new Float64Array(FFT_SIZE);
    this.filled = 0;
  }

  /** Feed microphone samples (Float32Array, -1..1). */
  push(samples) {
    for (let at = 0; at < samples.length;) {
      const n = Math.min(samples.length - at, FFT_SIZE - this.filled);
      this.buffer.set(samples.subarray(at, at + n), this.filled);
      this.filled += n;
      at += n;
      if (this.filled === FFT_SIZE) this._process();
    }
  }

  flush() {
    this.buffer.fill(0, this.filled);
    this._process();
  }

  _process() {
    const re = Float64Array.from(this.buffer);
    const im = new Float64Array(FFT_SIZE);
    fft(re, im);
    // Keep only the band the probes use, so hum and rumble cannot hide them.
    for (let k = 0; k < FFT_SIZE; k++) {
      const bin = Math.min(k, FFT_SIZE - k);
      if (bin < BAND[0] || bin >= BAND[1]) re[k] = im[k] = 0;
    }
    const level = localLevel(re, im);
    for (const track of this.tracks) {
      const cr = new Float64Array(FFT_SIZE);
      const ci = new Float64Array(FFT_SIZE);
      for (let k = 0; k < FFT_SIZE; k++) {
        cr[k] = re[k] * track.re[k] + im[k] * track.im[k];
        ci[k] = im[k] * track.re[k] - re[k] * track.im[k];
      }
      fft(cr, ci, true);
      const corr = new Float32Array(HOP);
      // Dividing by the local loudness makes music in one part of the recording harmless.
      for (let i = 0; i < HOP; i++) corr[i] = Math.abs(cr[i]) / level[i];
      track.corr.push(corr);
    }
    this.buffer.copyWithin(0, HOP);
    this.filled = PROBE_FRAMES;
  }

  /** @returns {frame, score} of the probe's arrival, or null when it was not heard */
  find(index) {
    const { corr } = this.tracks[index];
    let score = 0;
    let at = -1;
    corr.forEach((block, b) => {
      for (let i = 0; i < HOP; i++) if (block[i] > score) { score = block[i]; at = b * HOP + i; }
    });
    if (score < MIN_SCORE) return null;
    const value = (i) => (corr[Math.floor(i / HOP)] || [])[i % HOP] || 0;
    for (let i = Math.max(0, at - DIRECT_WINDOW); i < at; i++) {
      if (value(i) < score * 0.5) continue;
      // Climb from the threshold crossing to the top of that first arrival.
      while (value(i + 1) > value(i) || value(i + 2) > value(i) || value(i + 3) > value(i)) i++;
      return { frame: i, score };
    }
    return { frame: at, score };
  }
}

/** Loudness of the recording under the probe, for every probe position in the slice. */
function localLevel(spectrumRe, spectrumIm) {
  const x = Float64Array.from(spectrumRe);
  const y = Float64Array.from(spectrumIm);
  fft(x, y, true);
  const level = new Float64Array(HOP);
  let energy = 0;
  for (let i = 0; i < PROBE_FRAMES; i++) energy += x[i] * x[i];
  for (let i = 0; i < HOP; i++) {
    level[i] = Math.sqrt(Math.max(energy, 0)) + 1e-3; // the floor keeps digital silence at zero
    energy += x[i + PROBE_FRAMES] ** 2 - x[i] ** 2;
  }
  return level;
}

/** How much silence each speaker needs so that all match the slowest one. */
function planDelays(latencies) {
  const slowest = Math.max(...latencies.values());
  return new Map([...latencies].map(([id, latency]) => [id, slowest - latency]));
}

/**
 * Plays one probe per listener and measures when the microphone hears it.
 * @returns Map(id -> latency in frames); listeners that were not heard are missing
 */
function measure(hub, ids, { maxLatency = 12 * RATE, onProgress = () => {} } = {}) {
  const probes = ids.map((_, i) => makeProbe(i));
  const detector = new ProbeDetector(probes);
  // Give the stream a moment of silence so the programme does not run into the first probe.
  const start = hub.frame + Math.round(RATE * 0.25);
  const offsets = ids.map((_, i) => i * PROBE_GAP_FRAMES);
  const total = offsets[offsets.length - 1] + PROBE_FRAMES + maxLatency;
  hub.playProbes(new Map(ids.map((id, i) => [id, { frame: start + offsets[i], samples: probes[i] }])));

  return new Promise((resolve, reject) => {
    let slices = 0;
    let micSeen = false;
    const finish = (error) => {
      hub.off('block', onBlock);
      hub.stopProbes();
      if (error) reject(error);
      else resolve(results());
    };
    const results = () => {
      const found = new Map();
      ids.forEach((id, i) => {
        const hit = detector.find(i);
        if (hit && hit.frame >= offsets[i]) found.set(id, hit.frame - offsets[i]);
      });
      return found;
    };
    const onBlock = ({ frame, pcm, mic }) => {
      const frames = pcm.length / 4;
      if (frame + frames <= start) return;
      if (mic) micSeen = true;
      const samples = new Float32Array(frames);
      if (mic) for (let i = 0; i < frames; i++) samples[i] = mic[i] / 32768;
      detector.push(samples.subarray(Math.max(0, start - frame)));
      const elapsed = frame + frames - start;
      onProgress(Math.min(1, elapsed / total));
      if (!micSeen && elapsed > 3 * RATE) {
        finish(new Error('No sound is coming from the microphone'));
        return;
      }
      // Stop early once everyone has been heard and nobody can still be talking.
      if (Math.floor(elapsed / HOP) > slices && elapsed > offsets[offsets.length - 1] + PROBE_FRAMES) {
        slices = Math.floor(elapsed / HOP);
        if (results().size === ids.length) { finish(); return; }
      }
      if (elapsed >= total) {
        detector.flush();
        finish();
      }
    };
    hub.on('block', onBlock);
  });
}

module.exports = { fft, makeProbe, ProbeDetector, planDelays, measure, PROBE_FRAMES, HOP };

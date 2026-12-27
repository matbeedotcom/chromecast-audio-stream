'use strict';
const http = require('http');
const { EventEmitter } = require('events');
const { RATE, FRAME_BYTES, wavHeader } = require('./pcm');
const listenPage = require('./listen-page');

// A speaker that stops reading (paused, weak Wi-Fi) must not build up lag:
// past this much unsent audio we skip ahead instead of queueing more.
const MAX_BACKLOG_BYTES = 2 * RATE * FRAME_BYTES;

/**
 * Fans live PCM out to any number of HTTP listeners.
 *
 * Every listener has its own timeline, so silence can be inserted into one of
 * them (`delay`) or a test sound played on one of them (`playProbes`) without
 * touching the others. EchoSync is built on those two operations.
 *
 * Events: 'listener' (listener), 'listener-gone' (listener), 'block' ({frame, pcm, mic})
 */
class AudioHub extends EventEmitter {
  constructor({ token }) {
    super();
    this.token = token;
    this.listeners_ = new Set();
    this.frame = 0;
    this.probes = null;
    this.server = http.createServer((req, res) => this._onRequest(req, res));
    // Streams last for hours; never let node time them out.
    this.server.requestTimeout = 0;
    this.server.timeout = 0;
  }

  /** Prefers a fixed port (so one firewall rule is enough) and falls back to any free one. */
  async listen(preferredPort = 0, host = '0.0.0.0') {
    const tryPort = (port) => new Promise((resolve, reject) => {
      const onError = (err) => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    try {
      await tryPort(preferredPort);
    } catch (err) {
      if (!preferredPort || !['EADDRINUSE', 'EACCES'].includes(err.code)) throw err;
      await tryPort(0);
    }
    this.port = this.server.address().port;
    return this.port;
  }

  streamUrl(address, id) {
    return `http://${address}:${this.port}/${this.token}/stream/${encodeURIComponent(id)}.wav`;
  }

  listenUrl(address) {
    return `http://${address}:${this.port}/${this.token}/listen`;
  }

  get listeners() {
    return [...this.listeners_];
  }

  /** Feed one block of PCM. `mic` is the microphone audio recorded over the same frames. */
  write(pcm, mic = null) {
    const frame = this.frame;
    const frames = pcm.length / FRAME_BYTES;
    for (const listener of this.listeners_) {
      const probe = this.probes && this.probes.get(listener.id);
      this._send(listener, this.probes ? renderProbe(probe, frame, frames) : pcm);
    }
    this.frame += frames;
    this.emit('block', { frame, pcm, mic });
  }

  /** Push one listener back by inserting silence into its stream. */
  delay(id, frames) {
    const silence = Buffer.alloc(Math.round(frames) * FRAME_BYTES);
    for (const listener of this.listeners_) {
      if (listener.id !== id) continue;
      // The silence sits in the queue on purpose, so it must not count as lag.
      listener.allowance += silence.length;
      listener.res.write(silence);
    }
  }

  /** Replace the programme with silence plus one probe per listener: Map(id -> {frame, samples}). */
  playProbes(probes) {
    this.probes = probes;
  }

  stopProbes() {
    this.probes = null;
  }

  /** Ends every stream; receivers play out what they have and stop by themselves. */
  endAll() {
    for (const listener of this.listeners_) listener.res.end();
  }

  close() {
    for (const listener of this.listeners_) listener.res.destroy();
    this.server.closeAllConnections();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  _send(listener, buf) {
    if (listener.res.writableLength > MAX_BACKLOG_BYTES + listener.allowance) {
      listener.droppedFrames += buf.length / FRAME_BYTES;
      return;
    }
    listener.res.write(buf);
  }

  _onRequest(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const [token, kind, file] = url.pathname.split('/').slice(1);
    // The token keeps the rest of the network from listening in by guessing the port.
    if (token !== this.token || !['GET', 'HEAD'].includes(req.method)) {
      res.writeHead(404).end();
      return;
    }
    if (kind === 'listen') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(listenPage);
      return;
    }
    if (kind !== 'stream' || !file) {
      res.writeHead(404).end();
      return;
    }
    let id;
    try {
      id = decodeURIComponent(file.replace(/\.wav$/, ''));
    } catch {
      res.writeHead(400).end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'audio/wav',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
      Connection: 'close',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    req.socket.setNoDelay(true);
    const listener = {
      id,
      res,
      address: (req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
      allowance: 0,
      droppedFrames: 0,
      startFrame: this.frame,
    };
    res.on('error', () => {});
    res.on('close', () => {
      if (this.listeners_.delete(listener)) this.emit('listener-gone', listener);
    });
    res.write(wavHeader());
    this.listeners_.add(listener);
    this.emit('listener', listener);
  }
}

function renderProbe(probe, frame, frames) {
  const out = Buffer.alloc(frames * FRAME_BYTES);
  if (!probe) return out;
  const from = Math.max(frame, probe.frame);
  const to = Math.min(frame + frames, probe.frame + probe.samples.length);
  for (let f = from; f < to; f++) {
    const v = Math.round(probe.samples[f - probe.frame] * 32767);
    const at = (f - frame) * FRAME_BYTES;
    out.writeInt16LE(v, at);
    out.writeInt16LE(v, at + 2);
  }
  return out;
}

module.exports = { AudioHub, MAX_BACKLOG_BYTES };

'use strict';
// A Chromecast stand-in that speaks the real protocol (TLS + CASTV2) and really
// downloads the stream. `bufferFrames` is how much it buffers before it starts playing.
const http = require('http');
const { Server } = require('castv2');
const selfsigned = require('selfsigned');
const { NS, DEFAULT_MEDIA_RECEIVER } = require('../src/core/cast-session');

const pems = selfsigned.generate([{ name: 'commonName', value: 'fake' }], { keySize: 2048, days: 2 });

class FakeChromecast {
  constructor({ bufferFrames = 9600, fetchStream = true } = {}) {
    Object.assign(this, { bufferFrames, fetchStream });
    this.received = [];
    this.loads = [];
    this.pcm = [];
    this.pcmBytes = 0;
    this.volume = { level: 0.4, muted: false };
    this.apps = [];
    this.mediaSessionId = 0;
    this.clients = new Set();
  }

  async listen(port = 0) {
    this.server = new Server({ key: pems.private, cert: pems.cert });
    this.server.on('error', () => {});
    // castv2's server leaves its sockets without an error handler.
    this.server.server.on('secureConnection', (socket) => socket.on('error', () => {}));
    this.server.on('message', (...args) => this._onMessage(...args));
    await new Promise((resolve) => this.server.listen(port, '127.0.0.1', resolve));
    this.port = this.server.server.address().port;
    return this;
  }

  _reply(client, source, destination, ns, data) {
    if (this.server.clients[client]) this.server.send(client, source, destination, ns, JSON.stringify(data));
  }

  _status(requestId = 0) {
    return { type: 'RECEIVER_STATUS', requestId, status: { volume: this.volume, applications: this.apps } };
  }

  broadcastStatus() {
    for (const c of this.clients) this._reply(c, 'receiver-0', '*', NS.receiver, this._status());
  }

  broadcastMedia(playerState, extra = {}) {
    for (const c of this.clients) {
      this._reply(c, 'web-1', '*', NS.media, {
        type: 'MEDIA_STATUS', requestId: 0, status: [{ mediaSessionId: this.mediaSessionId, playerState, ...extra }],
      });
    }
  }

  _onMessage(client, source, destination, ns, payload) {
    const data = JSON.parse(payload);
    this.received.push({ ns, destination, ...data });
    this.clients.add(client);
    if (ns === NS.heartbeat && data.type === 'PING') {
      if (!this.silent) this._reply(client, destination, source, ns, { type: 'PONG' });
    } else if (data.type === 'LAUNCH') {
      this.apps = [{ appId: data.appId, sessionId: 'session-1', transportId: 'web-1' }];
      if (data.appId === DEFAULT_MEDIA_RECEIVER) this._reply(client, 'receiver-0', source, ns, this._status(data.requestId));
    } else if (data.type === 'STOP') {
      this.apps = [];
      this.stopStream();
      this._reply(client, 'receiver-0', source, ns, this._status(data.requestId));
    } else if (data.type === 'SET_VOLUME') {
      this.volume = { ...this.volume, ...data.volume };
      this._reply(client, 'receiver-0', source, ns, this._status(data.requestId));
    } else if (data.type === 'LOAD') {
      this.loads.push(data.media);
      this.mediaSessionId++;
      this._reply(client, 'web-1', source, ns, {
        type: 'MEDIA_STATUS', requestId: data.requestId,
        status: [{ mediaSessionId: this.mediaSessionId, playerState: 'BUFFERING' }],
      });
      if (this.fetchStream) this._fetch(data.media.contentId);
    }
  }

  _fetch(url) {
    this.stopStream();
    this.pcm = [];
    this.pcmBytes = 0;
    let started = false;
    this.stream = http.get(url, { agent: false }, (res) => {
      this.headers = res.headers;
      res.on('error', () => {});
      res.on('data', (chunk) => {
        this.pcm.push(chunk);
        this.pcmBytes += chunk.length;
        if (!started && this.frames >= this.bufferFrames) {
          started = true;
          this.broadcastMedia('PLAYING');
        }
      });
      res.on('end', () => this.broadcastMedia('IDLE', { idleReason: 'FINISHED' }));
    });
    this.stream.on('error', () => {});
  }

  /** Whole audio frames received, without the 44-byte WAV header. */
  get frames() {
    return Math.max(0, Math.floor((this.pcmBytes - 44) / 4));
  }

  audio() {
    const all = Buffer.concat(this.pcm);
    this.pcm = [all];
    return all.subarray(44);
  }

  stopStream() {
    if (this.stream) this.stream.destroy();
    this.stream = null;
  }

  dropConnections() {
    for (const c of Object.values(this.server.clients)) c.socket.destroy();
    this.clients.clear();
  }

  close() {
    this.stopStream();
    this.dropConnections();
    this.server.close();
  }
}

module.exports = { FakeChromecast };

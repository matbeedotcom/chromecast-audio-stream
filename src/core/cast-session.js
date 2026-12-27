'use strict';
const { EventEmitter } = require('events');
const { CastChannel } = require('./cast-channel');

const NS = {
  connection: 'urn:x-cast:com.google.cast.tp.connection',
  heartbeat: 'urn:x-cast:com.google.cast.tp.heartbeat',
  receiver: 'urn:x-cast:com.google.cast.receiver',
  media: 'urn:x-cast:com.google.cast.media',
};
const DEFAULT_MEDIA_RECEIVER = 'CC1AD845';
const SENDER = 'sender-audio-cast';

const DEFAULT_TIMING = {
  connect: 8000,
  request: 10000,
  load: 30000,
  stream: 10000, // how long the speaker gets to fetch the stream before we suspect a firewall
  heartbeat: 5000,
  retryMin: 1000,
  retryMax: 30000,
};

/**
 * Keeps one speaker playing until told otherwise.
 *
 * States: connecting, loading, buffering, playing, paused, retrying, stopped.
 * Events: 'change' on any state/volume change, 'end' (reason) once when finished.
 */
class CastSession extends EventEmitter {
  /**
   * @param getDevice returns the device's *current* {host, port}; asked again on every retry,
   *                  so a speaker that comes back with a new address is still found
   * @param getMedia  (localAddress) => media object to load
   */
  constructor({ getDevice, getMedia, timing = {} }) {
    super();
    this.getDevice = getDevice;
    this.getMedia = getMedia;
    this.timing = { ...DEFAULT_TIMING, ...timing };
    this.state = 'stopped';
    this.problem = null;
    this.volume = null;
    this.muted = false;
    this.wanted = false;
    this.failures = 0;
    this.requestId = 0;
    this.pending = new Map();
  }

  start() {
    if (this.wanted) return;
    this.wanted = true;
    this._run();
  }

  async stop() {
    if (!this.wanted) return;
    this.wanted = false;
    if (this.sessionId) {
      await this._request(NS.receiver, 'receiver-0', { type: 'STOP', sessionId: this.sessionId }, 2000)
        .catch(() => {});
    }
    this._finish('stopped');
  }

  setVolume(level) {
    const clamped = Math.min(1, Math.max(0, level));
    this.volume = clamped;
    this.emit('change');
    return this._request(NS.receiver, 'receiver-0', { type: 'SET_VOLUME', volume: { level: clamped } });
  }

  setMuted(muted) {
    this.muted = muted;
    this.emit('change');
    return this._request(NS.receiver, 'receiver-0', { type: 'SET_VOLUME', volume: { muted } });
  }

  /** The hub tells us the speaker has actually fetched the stream. */
  streamOpened() {
    clearTimeout(this.streamTimer);
    if (this.problem) {
      this.problem = null;
      this.emit('change');
    }
  }

  async _run() {
    const client = (this.client = new CastChannel());
    let lost = false;
    const onLost = (reason) => {
      if (lost) return;
      lost = true;
      this._teardown(client);
      if (this.wanted) this._retry(reason);
    };
    client.on('close', onLost);
    client.on('message', ({ source, namespace, payload }) => {
      if (this.client === client) this._onMessage(source, namespace, payload);
    });
    try {
      this._setState('connecting');
      await this._connect(client);
      this._send(NS.connection, 'receiver-0', { type: 'CONNECT' });
      this._startHeartbeat(onLost);
      await this._launch();
      await this._load();
    } catch (err) {
      onLost(err.message);
    }
  }

  _connect(client) {
    const device = this.getDevice();
    if (!device) return Promise.reject(new Error('The speaker is not on the network'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The speaker did not answer')), this.timing.connect);
      client.once('close', (reason) => { clearTimeout(timer); reject(new Error(reason)); });
      client.connect({ host: device.host, port: device.port }, () => { clearTimeout(timer); resolve(); });
    });
  }

  _startHeartbeat(onLost) {
    this.lastHeard = Date.now();
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastHeard > this.timing.heartbeat * 3) onLost('The speaker stopped responding');
      else this._send(NS.heartbeat, 'receiver-0', { type: 'PING' });
    }, this.timing.heartbeat);
  }

  async _launch() {
    this._setState('loading');
    this.sessionId = null;
    const launched = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The speaker did not start its player')), this.timing.request);
      this.onApp = (app) => { clearTimeout(timer); this.onApp = null; resolve(app); };
      this.onAppFailed = (err) => { clearTimeout(timer); reject(err); };
    });
    this._request(NS.receiver, 'receiver-0', { type: 'LAUNCH', appId: DEFAULT_MEDIA_RECEIVER })
      .catch((err) => this.onAppFailed(err));
    const app = await launched;
    this.sessionId = app.sessionId;
    this.transportId = app.transportId;
    this._send(NS.connection, app.transportId, { type: 'CONNECT' });
  }

  async _load() {
    this._setState('loading');
    this.mediaSessionId = null;
    clearTimeout(this.streamTimer);
    this.streamTimer = setTimeout(() => {
      this.problem = 'blocked';
      this.emit('change');
    }, this.timing.stream);
    // The address we already use to talk to the speaker is by definition one it can reach.
    const media = this.getMedia(this.client.localAddress);
    const reply = await this._request(
      NS.media, this.transportId, { type: 'LOAD', autoplay: true, currentTime: 0, media }, this.timing.load,
    );
    this._onMediaStatus(reply, true);
  }

  _onMessage(source, namespace, payload) {
    this.lastHeard = Date.now();
    let data;
    try {
      data = JSON.parse(payload);
    } catch {
      return; // binary or malformed: nothing we need
    }
    if (namespace === NS.heartbeat) {
      if (data.type === 'PING') this._send(NS.heartbeat, source, { type: 'PONG' });
      return;
    }
    if (data.type === 'RECEIVER_STATUS') this._onReceiverStatus(data.status || {});
    const request = this.pending.get(data.requestId);
    if (request) {
      this.pending.delete(data.requestId);
      clearTimeout(request.timer);
      if (/_(FAILED|CANCELLED|ERROR)$|^INVALID_/.test(data.type)) {
        request.reject(new Error(`The speaker answered ${data.type}`));
      } else {
        request.resolve(data);
      }
    } else if (data.type === 'MEDIA_STATUS') {
      this._onMediaStatus(data, false);
    }
  }

  _onReceiverStatus(status) {
    if (status.volume) {
      if (typeof status.volume.level === 'number') this.volume = status.volume.level;
      if (typeof status.volume.muted === 'boolean') this.muted = status.volume.muted;
      this.emit('change');
    }
    const apps = status.applications || [];
    if (this.onApp) {
      const app = apps.find((a) => a.appId === DEFAULT_MEDIA_RECEIVER && a.transportId);
      if (app) this.onApp(app);
    } else if (this.sessionId && this.wanted && !apps.some((a) => a.sessionId === this.sessionId)) {
      // Someone stopped it or cast something else. Fighting over the speaker would be rude.
      this._finish('taken-over');
    }
  }

  _onMediaStatus(data, isLoadReply) {
    const status = (data.status || [])[0];
    if (!status || !this.wanted) return;
    if (isLoadReply) this.mediaSessionId = status.mediaSessionId;
    // Ignore the farewell messages of a stream we have already replaced.
    else if (this.mediaSessionId === null || status.mediaSessionId !== this.mediaSessionId) return;

    if (status.playerState === 'IDLE' && status.idleReason) {
      if (status.idleReason === 'CANCELLED' || status.idleReason === 'INTERRUPTED') this._finish('taken-over');
      else if (this.finite) this._finish('finished');
      else this._reload();
    } else if (status.playerState === 'PLAYING') {
      // After a pause the speaker holds stale audio; reload to get back to "now".
      if (this.state === 'paused') this._reload();
      else {
        this.failures = 0;
        this._setState('playing');
      }
    } else if (status.playerState === 'PAUSED') {
      this._setState('paused');
    } else if (status.playerState === 'BUFFERING' && this.state !== 'paused') {
      this._setState('buffering');
    }
  }

  _reload() {
    this._load().catch((err) => {
      if (this.client) this._teardown(this.client);
      if (this.wanted) this._retry(err.message);
    });
  }

  _retry(reason) {
    if (this.retryTimer) return;
    this.lastError = reason;
    const wait = Math.min(this.timing.retryMin * 2 ** this.failures++, this.timing.retryMax);
    this._setState('retrying');
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      if (this.wanted) this._run();
    }, wait);
  }

  _finish(reason) {
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    if (this.client) this._teardown(this.client);
    this.problem = null;
    this._setState('stopped');
    this.emit('end', reason);
  }

  _teardown(client) {
    clearInterval(this.heartbeat);
    clearTimeout(this.streamTimer);
    this.onApp = null;
    this.sessionId = null;
    if (this.client === client) this.client = null;
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(new Error('The connection was closed'));
    }
    this.pending.clear();
    client.close();
  }

  _setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('change');
  }

  _send(namespace, destination, data) {
    if (!this.client || !this.client.connected) return false;
    this.client.send({ source: SENDER, destination, namespace, payload: JSON.stringify(data) });
    return true;
  }

  _request(namespace, destination, data, timeout = this.timing.request) {
    return new Promise((resolve, reject) => {
      const requestId = ++this.requestId;
      if (!this._send(namespace, destination, { ...data, requestId })) {
        reject(new Error('Not connected'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`The speaker did not answer ${data.type}`));
      }, timeout);
      this.pending.set(requestId, { resolve, reject, timer });
    });
  }
}

module.exports = { CastSession, NS, DEFAULT_MEDIA_RECEIVER };

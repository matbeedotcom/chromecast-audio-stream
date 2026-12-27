'use strict';
const { EventEmitter } = require('events');
const os = require('os');
const { RATE } = require('./pcm');
const { CastSession } = require('./cast-session');
const { lanAddresses } = require('./discovery');
const { measure, planDelays } = require('./echosync');

const VOLUME_STEP = 0.05;
const SETTLE_FRAMES = RATE / 2;

/**
 * Ties discovery, casting, the audio hub and EchoSync together. No UI, no Electron.
 *
 * settings: { names: {id: name}, manual: [host], resume: boolean, lastCast: [id] }
 * Events: 'change', 'active' (boolean: someone is listening), 'mic' (boolean: needed),
 *         'settings' (settings) when they should be saved
 */
class Manager extends EventEmitter {
  constructor({ hub, discovery, settings = {}, timing }) {
    super();
    this.hub = hub;
    this.discovery = discovery;
    this.timing = timing;
    this.settings = { names: {}, manual: [], resume: false, lastCast: [], ...settings };
    this.sessions = new Map();
    this.latency = new Map(); // id -> seconds behind the PC, from the last EchoSync
    this.sync = null; // progress of a running EchoSync
    this.active = false;
    this.resumable = new Set(this.settings.resume ? this.settings.lastCast : []);

    discovery.on('up', (device) => {
      if (this.resumable.delete(device.id)) this.cast(device.id);
      this._changed();
    });
    discovery.on('down', () => this._changed());
    hub.on('listener', (listener) => {
      this.latency.delete(listener.id); // a new connection buffers differently
      this.sessions.get(listener.id)?.streamOpened();
      this._changed();
    });
    hub.on('listener-gone', (listener) => {
      this.latency.delete(listener.id);
      this._changed();
    });
  }

  start() {
    this.discovery.start();
    // Speakers added by address are never announced, so there is nothing to wait for.
    for (const id of [...this.resumable]) {
      if (id.startsWith('manual:') && this.resumable.delete(id)) this.cast(id);
    }
  }

  device(id) {
    const found = this.discovery.devices.get(id);
    if (found) return found;
    const host = this.settings.manual.find((h) => `manual:${h}` === id);
    if (!host) return undefined;
    const [address, port] = host.split(':');
    return { id, name: host, model: 'Added by address', host: address, port: Number(port) || 8009, isGroup: false, manual: true };
  }

  nameOf(id) {
    if (this.settings.names[id]) return this.settings.names[id];
    const device = this.device(id);
    if (device) return device.name;
    const listener = this.hub.listeners.find((l) => l.id === id);
    return listener ? `Browser at ${listener.address}` : id;
  }

  cast(id) {
    if (this.sessions.has(id) || !this.device(id)) return;
    const session = new CastSession({
      getDevice: () => this.device(id),
      getMedia: (address) => ({
        contentId: this.hub.streamUrl(address, id),
        contentType: 'audio/wav',
        streamType: 'LIVE',
        metadata: { metadataType: 0, title: `Audio from ${os.hostname()}`, subtitle: 'Audio Cast' },
      }),
      timing: this.timing,
    });
    session.on('change', () => this._changed());
    session.on('end', () => {
      if (this.sessions.get(id) === session) this.sessions.delete(id);
      this._remember();
      this._changed();
    });
    this.sessions.set(id, session);
    session.start();
    this._remember();
    this._changed();
  }

  async stop(id) {
    await this.sessions.get(id)?.stop();
  }

  /** Stop everything but remember what was playing, for "resume on start". */
  async shutdown() {
    this.closing = true;
    this.discovery.stop();
    await Promise.all([...this.sessions.values()].map((s) => s.stop()));
    await this.hub.close();
  }

  setVolume(id, level) {
    this.sessions.get(id)?.setVolume(level).catch(() => {});
  }

  setMuted(id, muted) {
    this.sessions.get(id)?.setMuted(muted).catch(() => {});
  }

  stepVolume(direction) {
    for (const session of this.sessions.values()) {
      if (session.volume !== null) session.setVolume(session.volume + direction * VOLUME_STEP).catch(() => {});
    }
  }

  toggleMute() {
    const sessions = [...this.sessions.values()];
    const muted = sessions.some((s) => !s.muted);
    for (const session of sessions) session.setMuted(muted).catch(() => {});
  }

  rename(id, name) {
    const names = { ...this.settings.names };
    if (name.trim()) names[id] = name.trim();
    else delete names[id];
    this.updateSettings({ names });
  }

  addManual(host) {
    const clean = host.trim();
    if (!/^[\w.-]+(:\d{1,5})?$/.test(clean)) throw new Error('Enter an IP address or host name, for example 192.168.1.20');
    if (!this.settings.manual.includes(clean)) this.updateSettings({ manual: [...this.settings.manual, clean] });
  }

  async removeManual(id) {
    await this.stop(id);
    this.updateSettings({ manual: this.settings.manual.filter((h) => `manual:${h}` !== id) });
  }

  updateSettings(patch) {
    this.settings = { ...this.settings, ...patch };
    this.emit('settings', this.settings);
    this._changed();
  }

  /**
   * Measure every speaker with the microphone, hold back the early ones, then measure
   * again to check. @returns { heard, missed, spreadBefore, spreadAfter } (names, seconds)
   */
  async echoSync() {
    if (this.sync) throw new Error('EchoSync is already running');
    const ids = this._audibleIds();
    if (!ids.length) throw new Error('Start playing on at least one speaker first');
    const progress = (from) => (p) => {
      const value = Math.round((from + p / 2) * 100);
      if (this.sync && this.sync.percent !== value) {
        this.sync.percent = value;
        this._changed();
      }
    };
    this.sync = { percent: 0 };
    this.emit('mic', true);
    this._changed();
    try {
      const before = await measure(this.hub, ids, { onProgress: progress(0) });
      const heard = ids.filter((id) => before.has(id));
      if (!heard.length) throw new Error('No speaker was heard. Turn them up or move the microphone closer.');
      const slowest = Math.max(...before.values());
      let after = before;
      if (heard.length > 1) {
        for (const [id, frames] of planDelays(before)) if (frames > 0) this.hub.delay(id, frames);
        // Wait until the inserted silence has been played before listening again.
        await this._frames(slowest + SETTLE_FRAMES);
        after = await measure(this.hub, heard, { onProgress: progress(0.5) });
      }
      for (const [id, frames] of after) this.latency.set(id, frames / RATE);
      return {
        heard: heard.map((id) => this.nameOf(id)),
        missed: ids.filter((id) => !before.has(id)).map((id) => this.nameOf(id)),
        spreadBefore: spread(before),
        spreadAfter: after.size === heard.length ? spread(after) : null,
      };
    } finally {
      this.sync = null;
      this.emit('mic', false);
      this._changed();
    }
  }

  snapshot() {
    const ids = new Set([
      ...this.discovery.devices.keys(),
      ...this.settings.manual.map((h) => `manual:${h}`),
      ...this.sessions.keys(),
      ...this.hub.listeners.map((l) => l.id),
    ]);
    const speakers = [...ids].map((id) => {
      const device = this.device(id);
      const session = this.sessions.get(id);
      return {
        id,
        name: this.nameOf(id),
        detail: device ? device.model : 'Listening over the network',
        isGroup: Boolean(device && device.isGroup),
        isManual: Boolean(device && device.manual),
        isBrowser: !device && !session,
        state: session ? session.state : device ? 'idle' : 'playing',
        problem: session ? session.problem : null,
        error: session && session.state === 'retrying' ? session.lastError : null,
        volume: session ? session.volume : null,
        muted: session ? session.muted : false,
        latency: this.latency.get(id) ?? null,
      };
    }).sort((a, b) => a.name.localeCompare(b.name));
    return {
      speakers,
      sync: this.sync,
      port: this.hub.port,
      listenUrls: lanAddresses().map((address) => this.hub.listenUrl(address)),
      settings: this.settings,
    };
  }

  _audibleIds() {
    return [...new Set(this.hub.listeners.map((l) => l.id))].filter((id) => {
      const session = this.sessions.get(id);
      return !session || (session.state === 'playing' && !session.muted);
    });
  }

  _frames(count) {
    const until = this.hub.frame + count;
    return new Promise((resolve) => {
      const onBlock = () => {
        if (this.hub.frame < until) return;
        this.hub.off('block', onBlock);
        resolve();
      };
      this.hub.on('block', onBlock);
    });
  }

  _remember() {
    if (this.closing) return;
    const lastCast = [...this.sessions.keys()];
    if (lastCast.join() !== this.settings.lastCast.join()) this.updateSettings({ lastCast });
  }

  _changed() {
    const active = this.sessions.size > 0 || this.hub.listeners.length > 0;
    if (active !== this.active) {
      this.active = active;
      this.emit('active', active);
    }
    this.emit('change');
  }
}

function spread(latencies) {
  const values = [...latencies.values()];
  return (Math.max(...values) - Math.min(...values)) / RATE;
}

module.exports = { Manager };

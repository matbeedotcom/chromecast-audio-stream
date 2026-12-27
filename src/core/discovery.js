'use strict';
const os = require('os');
const { EventEmitter } = require('events');
const createMdns = require('multicast-dns');

const SERVICE = '_googlecast._tcp.local';
const EXPIRE_MS = 3 * 60 * 1000;

function lanAddresses(interfaces = os.networkInterfaces()) {
  return Object.values(interfaces).flat()
    .filter((a) => a && !a.internal && (a.family === 'IPv4' || a.family === 4))
    .map((a) => a.address);
}

function parseTxt(data) {
  const out = {};
  for (const entry of [].concat(data || [])) {
    const text = entry.toString('utf8');
    const eq = text.indexOf('=');
    if (eq > 0) out[text.slice(0, eq)] = text.slice(eq + 1);
  }
  return out;
}

/**
 * Finds Cast devices and speaker groups with mDNS.
 *
 * Devices are keyed by the id they advertise, so a new IP address or a second
 * network card never creates a duplicate, and groups keep the port they announce.
 *
 * Events: 'up' (device) when found or changed, 'down' (device)
 */
class Discovery extends EventEmitter {
  constructor({ mdnsFactory = createMdns, addresses = lanAddresses, now = Date.now } = {}) {
    super();
    this.mdnsFactory = mdnsFactory;
    this.addresses = addresses;
    this.now = now;
    this.sockets = new Map(); // local address -> mdns instance
    this.devices = new Map();
    this.services = new Map(); // instance name -> {srv, txt}
    this.hosts = new Map(); // host name -> address
  }

  start() {
    this.stopped = false;
    this.refresh();
    // Ask often at first, then keep asking so devices added later show up by themselves.
    let wait = 1000;
    const tick = () => {
      this.refresh();
      wait = Math.min(wait * 2, 30000);
      this.timer = setTimeout(tick, wait);
    };
    this.timer = setTimeout(tick, wait);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    for (const socket of this.sockets.values()) socket.destroy();
    this.sockets.clear();
  }

  /** Query on every network card, picking up cards that appeared since the last call. */
  refresh() {
    const current = new Set(this.addresses());
    for (const [address, socket] of this.sockets) {
      if (current.has(address)) continue;
      socket.destroy();
      this.sockets.delete(address);
    }
    for (const address of current) {
      if (!this.sockets.has(address)) this._open(address);
      this.sockets.get(address)?.query([{ name: SERVICE, type: 'PTR' }]);
    }
    for (const [id, device] of this.devices) {
      if (this.now() - device.lastSeen > EXPIRE_MS) this._remove(id);
    }
  }

  _open(address) {
    const socket = this.mdnsFactory({ interface: address, bind: '0.0.0.0' });
    // One unusable card (VPN, virtual switch) must not take the others down.
    socket.on('error', () => {
      if (this.sockets.get(address) === socket) this.sockets.delete(address);
      socket.destroy();
    });
    socket.on('warning', () => {});
    socket.on('response', (packet, from) => this.handleResponse(packet, from));
    this.sockets.set(address, socket);
  }

  handleResponse(packet, from) {
    if (this.stopped) return;
    const records = [...(packet.answers || []), ...(packet.additionals || [])];
    const touched = new Set();
    for (const record of records) {
      if (record.type === 'A') this.hosts.set(record.name, record.data);
    }
    for (const record of records) {
      if (record.type === 'PTR' && record.name === SERVICE) {
        if (record.ttl === 0) this._goodbye(record.data);
        else touched.add(record.data);
      } else if ((record.type === 'SRV' || record.type === 'TXT') && record.name.endsWith(`.${SERVICE}`)) {
        const service = this.services.get(record.name) || {};
        if (record.type === 'SRV') service.srv = record.data;
        else service.txt = parseTxt(record.data);
        this.services.set(record.name, service);
        touched.add(record.name);
      }
    }
    for (const name of touched) this._announce(name, from);
  }

  _announce(instance, from) {
    const service = this.services.get(instance);
    if (!service || !service.srv || !service.txt) return;
    const host = this.hosts.get(service.srv.target) || (from && from.address);
    if (!host) return;
    const id = service.txt.id || instance;
    const device = {
      id,
      instance,
      name: service.txt.fn || instance.slice(0, -SERVICE.length - 1),
      model: service.txt.md || '',
      isGroup: service.txt.md === 'Google Cast Group',
      host,
      port: service.srv.port,
      lastSeen: this.now(),
    };
    const known = this.devices.get(id);
    this.devices.set(id, device);
    const changed = !known || ['name', 'host', 'port', 'model'].some((k) => known[k] !== device[k]);
    if (changed) this.emit('up', device);
  }

  _goodbye(instance) {
    for (const [id, device] of this.devices) {
      if (device.instance === instance) this._remove(id);
    }
    this.services.delete(instance);
  }

  _remove(id) {
    const device = this.devices.get(id);
    if (this.devices.delete(id)) this.emit('down', device);
  }
}

module.exports = { Discovery, lanAddresses, SERVICE, EXPIRE_MS };

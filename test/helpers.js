'use strict';
const { EventEmitter } = require('events');

async function until(check, what = 'condition', timeout = 5000) {
  const end = Date.now() + timeout;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Discovery without a network. */
class StubDiscovery extends EventEmitter {
  constructor(devices = []) {
    super();
    this.devices = new Map(devices.map((d) => [d.id, d]));
  }
  start() {}
  stop() {}
}

const FAST = { connect: 1000, request: 1000, load: 1000, stream: 150, heartbeat: 50, retryMin: 20, retryMax: 100 };

module.exports = { until, StubDiscovery, FAST };

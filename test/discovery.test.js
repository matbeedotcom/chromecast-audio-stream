'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { Discovery, lanAddresses, SERVICE, EXPIRE_MS } = require('../src/core/discovery');

function announcement({ instance, id, fn, md = 'Chromecast Audio', host = 'dev.local', ip = '10.173.20.130', port = 8009 }) {
  const name = `${instance}.${SERVICE}`;
  return {
    answers: [{ type: 'PTR', name: SERVICE, ttl: 120, data: name }],
    additionals: [
      { type: 'TXT', name, data: [`id=${id}`, `fn=${fn}`, `md=${md}`].map((s) => Buffer.from(s)) },
      { type: 'SRV', name, data: { target: host, port } },
      { type: 'A', name: host, data: ip },
    ],
  };
}

function create(options) {
  const discovery = new Discovery(options);
  const events = [];
  discovery.on('up', (d) => events.push(['up', d.name]));
  discovery.on('down', (d) => events.push(['down', d.name]));
  return { discovery, events };
}

test('uses the name given in Google Home, not the long id', () => {
  const { discovery } = create();
  discovery.handleResponse(announcement({ instance: 'Chromecast-Audio-9f3b', id: '9f3b', fn: 'Küche = Kitchen' }));
  const device = discovery.devices.get('9f3b');
  assert.equal(device.name, 'Küche = Kitchen');
  assert.equal(device.host, '10.173.20.130');
});

test('finds speaker groups on the port they announce', () => {
  const { discovery } = create();
  discovery.handleResponse(announcement({ instance: 'one', id: '1', fn: 'Kitchen' }));
  discovery.handleResponse(announcement({ instance: 'grp', id: '2', fn: 'Upstairs', md: 'Google Cast Group', port: 42123 }));
  assert.equal(discovery.devices.size, 2);
  const group = discovery.devices.get('2');
  assert.equal(group.isGroup, true);
  assert.equal(group.port, 42123);
});

test('repeats, a second network card and a new address never create duplicates', () => {
  const { discovery, events } = create();
  const base = { instance: 'one', id: '1', fn: 'Kitchen' };
  discovery.handleResponse(announcement(base));
  discovery.handleResponse(announcement(base));
  discovery.handleResponse(announcement({ ...base, ip: '10.0.0.9' }));
  assert.equal(discovery.devices.size, 1);
  assert.equal(discovery.devices.get('1').host, '10.0.0.9');
  assert.deepEqual(events, [['up', 'Kitchen'], ['up', 'Kitchen']]);
});

test('joins records that arrive in separate packets, without an A record', () => {
  const { discovery } = create();
  const { answers, additionals } = announcement({ instance: 'one', id: '1', fn: 'Kitchen' });
  discovery.handleResponse({ answers });
  discovery.handleResponse({ answers: [additionals[0]] });
  assert.equal(discovery.devices.size, 0);
  discovery.handleResponse({ answers: [additionals[1]] }, { address: '192.168.7.7' });
  assert.equal(discovery.devices.get('1').host, '192.168.7.7');
});

test('ignores other services such as _apple-mobdev2', () => {
  const { discovery } = create();
  discovery.handleResponse({ answers: [{ type: 'PTR', name: '_services._dns-sd._udp.local', data: '_apple-mobdev2._tcp.local' }] });
  discovery.handleResponse({});
  assert.equal(discovery.devices.size, 0);
});

test('removes speakers that say goodbye or go quiet', () => {
  let now = 0;
  const { discovery, events } = create({ now: () => now, addresses: () => [] });
  discovery.handleResponse(announcement({ instance: 'one', id: '1', fn: 'Kitchen' }));
  discovery.handleResponse(announcement({ instance: 'two', id: '2', fn: 'Hall' }));
  discovery.handleResponse({ answers: [{ type: 'PTR', name: SERVICE, ttl: 0, data: `one.${SERVICE}` }] });
  now = EXPIRE_MS + 1;
  discovery.refresh();
  assert.deepEqual(events.slice(2), [['down', 'Kitchen'], ['down', 'Hall']]);
});

test('asks on every network card and survives one that fails', () => {
  const made = new Map();
  let addresses = ['192.168.1.5', '10.8.0.2'];
  const mdnsFactory = ({ interface: address }) => {
    const socket = Object.assign(new EventEmitter(), {
      queries: 0, destroyed: false, query() { this.queries++; }, destroy() { this.destroyed = true; },
    });
    made.set(address, socket);
    return socket;
  };
  const { discovery } = create({ mdnsFactory, addresses: () => addresses });
  discovery.refresh();
  made.get('10.8.0.2').emit('error', new Error('EADDRNOTAVAIL'));
  assert.equal(made.get('192.168.1.5').queries, 1);
  addresses = ['172.20.4.4'];
  discovery.refresh();
  assert.equal(made.get('192.168.1.5').destroyed, true);
  assert.equal(made.get('172.20.4.4').queries, 1);
  discovery.stop();
});

test('accepts every private address range', () => {
  const v4 = (address, internal = false) => [{ family: 'IPv4', address, internal }];
  assert.deepEqual(
    lanAddresses({ a: v4('10.173.20.130'), b: v4('172.31.9.9'), c: v4('192.168.0.4'), lo: v4('127.0.0.1', true), v6: [{ family: 'IPv6', address: 'fe80::1' }] }),
    ['10.173.20.130', '172.31.9.9', '192.168.0.4'],
  );
});

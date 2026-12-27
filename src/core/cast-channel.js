'use strict';
const tls = require('tls');
const { EventEmitter } = require('events');

// CastMessage has seven fields, so a full protobuf library would be a lot of code
// (and attack surface) for very little. Wire format: field number << 3 | type.
const VARINT = 0;
const BYTES = 2;
const FIELDS = { 2: 'source', 3: 'destination', 4: 'namespace', 6: 'payload' };
const MAX_MESSAGE = 1 << 20; // Cast messages are limited to 64 KB; anything near this is garbage

function varint(value) {
  const out = [];
  for (; value > 127; value = Math.floor(value / 128)) out.push((value % 128) | 128);
  out.push(value);
  return Buffer.from(out);
}

function encode({ source, destination, namespace, payload }) {
  const text = (field, value) => {
    const bytes = Buffer.from(value);
    return Buffer.concat([varint((field << 3) | BYTES), varint(bytes.length), bytes]);
  };
  return Buffer.concat([
    Buffer.from([1 << 3, 0]), // protocol_version = CASTV2_1_0
    text(2, source), text(3, destination), text(4, namespace),
    Buffer.from([5 << 3, 0]), // payload_type = STRING
    text(6, payload),
  ]);
}

function decode(buf) {
  const message = { source: '', destination: '', namespace: '', payload: '' };
  let at = 0;
  const readVarint = () => {
    let value = 0;
    for (let scale = 1, i = 0; i < 10; i++, scale *= 128) {
      if (at >= buf.length) throw new Error('Truncated message');
      const byte = buf[at++];
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
    throw new Error('Malformed number');
  };
  while (at < buf.length) {
    const tag = readVarint();
    const type = tag % 8;
    if (type === VARINT) {
      readVarint();
    } else if (type === BYTES) {
      const length = readVarint();
      if (at + length > buf.length) throw new Error('Truncated message');
      const field = FIELDS[Math.floor(tag / 8)];
      if (field) message[field] = buf.toString('utf8', at, at + length);
      at += length;
    } else {
      throw new Error('Unexpected field type');
    }
  }
  return message;
}

/** One TLS connection to a Cast device. Events: 'message' ({source, namespace, payload}), 'close' (reason). */
class CastChannel extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.buffer = Buffer.alloc(0);
    this.reason = 'The connection was closed';
  }

  connect({ host, port }, onConnect) {
    // Cast devices use self-signed certificates; there is nothing to check them against.
    this.socket = tls.connect({ host, port, rejectUnauthorized: false }, () => {
      this.connected = true;
      this.localAddress = this.socket.localAddress.replace(/^::ffff:/, '');
      onConnect();
    });
    this.socket.on('data', (chunk) => this._onData(chunk));
    this.socket.on('error', (err) => { this.reason = err.message; });
    this.socket.on('close', () => {
      this.connected = false;
      this.emit('close', this.reason);
    });
  }

  send(message) {
    const body = encode(message);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    this.socket.write(Buffer.concat([head, body]));
  }

  close() {
    this.connected = false;
    if (this.socket) this.socket.destroy();
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 4) {
      const length = this.buffer.readUInt32BE(0);
      if (length > MAX_MESSAGE) {
        this.socket.destroy(new Error('The speaker sent something that is not a Cast message'));
        return;
      }
      if (this.buffer.length < 4 + length) return;
      const body = this.buffer.subarray(4, 4 + length);
      this.buffer = this.buffer.subarray(4 + length);
      let message;
      try {
        message = decode(body);
      } catch {
        continue; // skip one damaged message rather than losing the speaker
      }
      this.emit('message', message);
    }
  }
}

module.exports = { CastChannel, encode, decode };

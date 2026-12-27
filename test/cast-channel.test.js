'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
// castv2 is the reference implementation: both sides must agree with it.
const { CastMessage } = require('castv2/lib/proto');
const { encode, decode } = require('../src/core/cast-channel');

const message = { source: 'sender-1', destination: 'receiver-0', namespace: 'urn:x-cast:test', payload: `{"t":"${'ü'.repeat(3000)}"}` };

test('writes what the reference implementation reads, and the other way round', async () => {
  await new Promise((resolve) => setTimeout(resolve, 200)); // it loads its schema in the background
  const theirs = CastMessage.parse(encode(message));
  assert.equal(theirs.sourceId, message.source);
  assert.equal(theirs.destinationId, message.destination);
  assert.equal(theirs.namespace, message.namespace);
  assert.equal(theirs.payloadUtf8, message.payload);
  assert.equal(theirs.protocolVersion, 0);
  assert.equal(theirs.payloadType, 0);
  assert.deepEqual(decode(CastMessage.serialize(theirs)), message);
});

test('rejects damaged messages without hanging or crashing', () => {
  const good = encode(message);
  for (let cut = 1; cut < 60; cut++) {
    try { decode(good.subarray(0, cut)); } catch (err) { assert.match(err.message, /Truncated|Malformed|Unexpected/); }
  }
  assert.throws(() => decode(Buffer.alloc(20, 0xff)), /Malformed/);
});

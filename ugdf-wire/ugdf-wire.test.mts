import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UGDF_HEADER_BYTES,
  UGDF_WIRE_VERSION,
  UgdfFlightRecorder,
  UgdfMode,
  UgdfRing,
  decodeUgdfHeader,
  encodeUgdfHeader,
  packSinkCapId,
  packStreamId,
  unpackSinkCapId,
  unpackStreamId,
} from './index.mts';

test('UGDF 1.0 64-byte header round-trip, bit-packing & CRC verification', () => {
  const streamId = packStreamId({ baseEpoch: 5, subScene: 1234, headId: 3, planeId: 2 });
  assert.deepEqual(unpackStreamId(streamId), {
    baseEpoch: 5,
    subScene: 1234,
    headId: 3,
    planeId: 2,
  });

  const sinkCapId = packSinkCapId({ epoch: 42, scope: 7, sinkSlot: 9, capHash: 0xdeadbeef });
  assert.deepEqual(unpackSinkCapId(sinkCapId), {
    epoch: 42,
    scope: 7,
    sinkSlot: 9,
    capHash: 0xdeadbeef,
  });

  const buf = encodeUgdfHeader({
    mode: UgdfMode.RISF_CMD,
    flags: 0x0003,
    extLen: 16,
    payloadLen: 512,
    streamId,
    frameSeq: 99,
    sinkCapId,
    ptsNs: 123_456_789n,
    echoFrameSeq: 98,
    width: 3840,
    height: 2160,
    color: 1,
    tile: 4,
    seqExt: 2,
    authTag64: 0x1122334455667788n,
  });

  assert.equal(buf.byteLength, UGDF_HEADER_BYTES);
  const decoded = decodeUgdfHeader(buf);
  assert.equal(decoded.ver, UGDF_WIRE_VERSION);
  assert.equal(decoded.mode, UgdfMode.RISF_CMD);
  assert.equal(decoded.width, 3840);
  assert.equal(decoded.height, 2160);
  assert.equal(decoded.sinkCapId, sinkCapId);

  // Flip a bit and verify CRC32 detects corruption
  buf[0x10] ^= 0x01;
  assert.throws(() => decodeUgdfHeader(buf), /CRC32 mismatch/);
});

test('UgdfRing lock-free SAB enqueue/dequeue + passive flight-recorder tap & replay', () => {
  const ring = new UgdfRing({ slotCapacity: 16, arenaBytes: 8192 });
  const attached = new UgdfRing(ring.sab); // Attach second view over same SAB
  const recorder = new UgdfFlightRecorder();

  const payloadA = new TextEncoder().encode('frame-alpha');
  const payloadB = new TextEncoder().encode('frame-beta');

  ring.enqueue(
    {
      mode: UgdfMode.LOCAL_CMA,
      streamId: packStreamId({ baseEpoch: 1, subScene: 1, headId: 0, planeId: 1 }),
      frameSeq: 1,
      sinkCapId: 0x1001n,
      ptsNs: 1000n,
      width: 1920,
      height: 1080,
    },
    payloadA,
  );
  ring.enqueue(
    {
      mode: UgdfMode.HID_KEYMAP,
      streamId: packStreamId({ baseEpoch: 1, subScene: 1, headId: 0, planeId: 5 }),
      frameSeq: 2,
      sinkCapId: 0x1001n,
      ptsNs: 2000n,
    },
    payloadB,
  );

  assert.equal(attached.pendingCount(), 2);

  // Passive tap captures both packets independently of consumer dequeue
  assert.equal(recorder.captureFromRing(attached), 2);
  assert.equal(attached.pendingCount(), 2);

  const p1 = attached.dequeue();
  const p2 = attached.dequeue();
  assert.ok(p1 && p2);
  assert.equal(new TextDecoder().decode(p1.payload), 'frame-alpha');
  assert.equal(new TextDecoder().decode(p2.payload), 'frame-beta');
  assert.equal(attached.dequeue(), null);

  // Export & replay .ugdf container
  const container = recorder.exportContainer();
  const replayed = UgdfFlightRecorder.replayContainer(container);
  assert.equal(replayed.length, 2);
  assert.equal(replayed[0]!.header.frameSeq, 1);
  assert.equal(new TextDecoder().decode(replayed[1]!.payload), 'frame-beta');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ChunkPriority,
  FrameCreditPacer,
  PingWatchdog,
  PriorityChunkScheduler,
} from './pacer.mts';
import {
  FrameCreditPacer as ReExportedPacer,
  PingWatchdog as ReExportedWatchdog,
  PriorityChunkScheduler as ReExportedScheduler,
} from './index.mts';

test('index.mts cleanly re-exports pacer primitives', () => {
  assert.equal(ReExportedPacer, FrameCreditPacer);
  assert.equal(ReExportedScheduler, PriorityChunkScheduler);
  assert.equal(ReExportedWatchdog, PingWatchdog);
});

test('FrameCreditPacer enforces maxInFlight = 4 default and rejects overflow', () => {
  const pacer = new FrameCreditPacer();
  assert.equal(pacer.maxInFlight, 4);
  assert.equal(pacer.inFlightCount(), 0);
  assert.equal(pacer.canSendFrame(), true);

  assert.equal(pacer.sendFrame(1, 1000), true);
  assert.equal(pacer.sendFrame(2, 2000), true);
  assert.equal(pacer.sendFrame(3, 3000), true);
  assert.equal(pacer.sendFrame(4, 4000), true);

  assert.equal(pacer.inFlightCount(), 4);
  assert.equal(pacer.canSendFrame(), false);
  assert.equal(pacer.sendFrame(5, 5000), false);
  assert.equal(pacer.inFlightCount(), 4);

  // Ack head releases exactly one credit
  assert.deepEqual(pacer.ackFrame(1, 1234), {
    ok: true,
    frameId: 1,
    sentAtUs: 1000,
    decodeUs: 1234,
    rttOrDecodeUs: 1234,
  });
  assert.equal(pacer.inFlightCount(), 3);
  assert.equal(pacer.canSendFrame(), true);
  assert.equal(pacer.sendFrame(5, 5000), true);
  assert.equal(pacer.inFlightCount(), 4);
});

test('FrameCreditPacer validates FIFO ack order and empty state', () => {
  const pacer = new FrameCreditPacer(2);

  assert.deepEqual(pacer.ackFrame(1, 500), {
    ok: false,
    reason: 'empty',
    receivedFrameId: 1,
  });

  assert.equal(pacer.sendFrame(10, 100), true);
  assert.equal(pacer.sendFrame(11, 200), true);

  // Out-of-order ack does not release credit
  assert.deepEqual(pacer.ackFrame(11, 250), {
    ok: false,
    reason: 'out-of-order',
    receivedFrameId: 11,
    expectedFrameId: 10,
  });
  assert.equal(pacer.inFlightCount(), 2);

  // In-order acks drain cleanly
  assert.equal(pacer.ackFrame(10, 150).ok, true);
  assert.equal(pacer.ackFrame(11, 250).ok, true);
  assert.equal(pacer.inFlightCount(), 0);

  // Reset clears state
  assert.equal(pacer.sendFrame(20, 300), true);
  pacer.reset();
  assert.equal(pacer.inFlightCount(), 0);
  assert.equal(pacer.canSendFrame(), true);
});

test('FrameCreditPacer rejects invalid maxInFlight', () => {
  assert.throws(() => new FrameCreditPacer(0), RangeError);
  assert.throws(() => new FrameCreditPacer(-2), RangeError);
  assert.throws(() => new FrameCreditPacer(1.5), RangeError);
});

test('PriorityChunkScheduler drains priority then media in FIFO order', () => {
  const sched = new PriorityChunkScheduler<string>();
  assert.equal(sched.bulkFairnessThreshold, 8);
  assert.equal(sched.dequeue(), null);

  sched.enqueue(ChunkPriority.MEDIA, 'm1');
  sched.enqueue(ChunkPriority.BULK, 'b1');
  sched.enqueue(ChunkPriority.PRIORITY, 'p1');
  sched.enqueue(ChunkPriority.MEDIA, 'm2');
  sched.enqueue(ChunkPriority.PRIORITY, 'p2');

  assert.deepEqual(sched.counts(), { priority: 2, media: 2, bulk: 1 });
  assert.equal(sched.size(), 5);

  assert.deepEqual(sched.dequeue(), { priority: 'priority', item: 'p1' });
  assert.deepEqual(sched.dequeue(), { priority: 'priority', item: 'p2' });
  assert.deepEqual(sched.dequeue(), { priority: 'media', item: 'm1' });
  assert.deepEqual(sched.dequeue(), { priority: 'media', item: 'm2' });
  assert.deepEqual(sched.dequeue(), { priority: 'bulk', item: 'b1' });
  assert.equal(sched.dequeue(), null);
});

test('PriorityChunkScheduler prevents bulk starvation after bulkFairnessThreshold turns', () => {
  const sched = new PriorityChunkScheduler<string>(8);

  // Enqueue 12 priority + 6 media + 2 bulk
  for (let i = 1; i <= 12; i++) {
    sched.enqueue(ChunkPriority.PRIORITY, `p${i}`);
  }
  for (let i = 1; i <= 6; i++) {
    sched.enqueue(ChunkPriority.MEDIA, `m${i}`);
  }
  sched.enqueue(ChunkPriority.BULK, 'b1');
  sched.enqueue(ChunkPriority.BULK, 'b2');

  const out: string[] = [];
  let item = sched.dequeue();
  while (item !== null) {
    out.push(item.item);
    item = sched.dequeue();
  }

  // After 8 non-bulk turns (p1..p8), b1 gets 1 turn
  assert.deepEqual(out.slice(0, 9), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'b1']);
  // Next 8 non-bulk turns (p9..p12, m1..m4), then b2 gets 1 turn
  assert.deepEqual(out.slice(9, 18), ['p9', 'p10', 'p11', 'p12', 'm1', 'm2', 'm3', 'm4', 'b2']);
  // Remaining media
  assert.deepEqual(out.slice(18), ['m5', 'm6']);
});

test('PriorityChunkScheduler does not carry over stale non-bulk streak before bulk arrives', () => {
  const sched = new PriorityChunkScheduler<string>(2);

  // Drain 5 priority chunks while no bulk is waiting
  for (let i = 1; i <= 5; i++) {
    sched.enqueue(ChunkPriority.PRIORITY, `early-${i}`);
    assert.deepEqual(sched.dequeue(), { priority: 'priority', item: `early-${i}` });
  }

  // Now bulk arrives alongside 3 priority chunks: must wait 2 non-bulk turns first
  sched.enqueue(ChunkPriority.BULK, 'b1');
  sched.enqueue(ChunkPriority.PRIORITY, 'p1');
  sched.enqueue(ChunkPriority.PRIORITY, 'p2');
  sched.enqueue(ChunkPriority.PRIORITY, 'p3');

  assert.deepEqual(sched.dequeue(), { priority: 'priority', item: 'p1' });
  assert.deepEqual(sched.dequeue(), { priority: 'priority', item: 'p2' });
  assert.deepEqual(sched.dequeue(), { priority: 'bulk', item: 'b1' });
  assert.deepEqual(sched.dequeue(), { priority: 'priority', item: 'p3' });
});

test('PriorityChunkScheduler clear and validation', () => {
  const sched = new PriorityChunkScheduler<number>(3);
  sched.enqueue(ChunkPriority.PRIORITY, 1);
  sched.enqueue(ChunkPriority.MEDIA, 2);
  sched.enqueue(ChunkPriority.BULK, 3);
  sched.clear();
  assert.equal(sched.size(), 0);
  assert.equal(sched.dequeue(), null);

  assert.throws(() => new PriorityChunkScheduler(0), RangeError);
  assert.throws(() => new PriorityChunkScheduler(-1), RangeError);
});

test('PingWatchdog expires after maxUnanswered = 8 and tracks pongs strictly', () => {
  const wd = new PingWatchdog();
  assert.equal(wd.maxUnanswered, 8);
  assert.equal(wd.isExpired(), false);
  assert.equal(wd.unansweredCount(), 0);

  const ids: number[] = [];
  for (let i = 0; i < 7; i++) {
    ids.push(wd.nextPingId());
  }
  assert.deepEqual(ids, [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(wd.unansweredCount(), 7);
  assert.equal(wd.isExpired(), false);

  // Unknown and out-of-range pongs do not reduce unanswered count
  assert.equal(wd.recordPong(999), false);
  assert.equal(wd.unansweredCount(), 7);

  // 8th unanswered ping expires watchdog
  ids.push(wd.nextPingId());
  assert.equal(wd.unansweredCount(), 8);
  assert.equal(wd.isExpired(), true);

  // Receiving a valid pong brings count back below threshold
  assert.equal(wd.recordPong(ids[0]!), true);
  assert.equal(wd.recordPong(ids[0]!), false); // duplicate ignored
  assert.equal(wd.unansweredCount(), 7);
  assert.equal(wd.lastPongId(), 1);
  assert.equal(wd.isExpired(), false);

  // Reset restores initial state
  wd.reset();
  assert.equal(wd.unansweredCount(), 0);
  assert.equal(wd.lastPongId(), 0);
  assert.equal(wd.isExpired(), false);
  assert.equal(wd.nextPingId(), 1);
});

test('PingWatchdog rejects invalid maxUnanswered', () => {
  assert.throws(() => new PingWatchdog(0), RangeError);
  assert.throws(() => new PingWatchdog(-5), RangeError);
});

/**
 * @file sections/ugdf-wire/pacer.mts
 * @description Pure zero-dependency latency, backpressure, priority scheduling,
 * and ping watchdog primitives ported from Omaportal PORTAL2 into UGDF.
 *
 * Independent module: zero `node:*` or external imports.
 * Strictly `erasableSyntaxOnly: true` for native Node.js TypeScript execution.
 */

export interface InFlightFrame {
  frameId: number;
  sentAtUs: number;
}

export interface FrameAckOk {
  ok: true;
  frameId: number;
  sentAtUs: number;
  decodeUs: number;
  rttOrDecodeUs: number;
}

export interface FrameAckError {
  ok: false;
  reason: 'empty' | 'out-of-order';
  receivedFrameId: number;
  expectedFrameId?: number;
}

export type FrameAckResult = FrameAckOk | FrameAckError;

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer (got ${value})`);
  }
}

/**
 * Bounded FIFO credit-based frame pacer preventing encoder/network queue bloat.
 * Mirrors Omaportal PORTAL2's in-flight frame cap (`maxInFlight = 4`).
 */
export class FrameCreditPacer {
  readonly maxInFlight: number;
  readonly #inFlight: InFlightFrame[] = [];

  constructor(maxInFlight = 4) {
    assertPositiveInt(maxInFlight, 'maxInFlight');
    this.maxInFlight = maxInFlight;
  }

  canSendFrame(): boolean {
    return this.#inFlight.length < this.maxInFlight;
  }

  sendFrame(frameId: number, sentAtUs: number): boolean {
    if (!this.canSendFrame()) {
      return false;
    }
    this.#inFlight.push({ frameId, sentAtUs });
    return true;
  }

  ackFrame(frameId: number, decodeUs: number): FrameAckResult {
    if (this.#inFlight.length === 0) {
      return {
        ok: false,
        reason: 'empty',
        receivedFrameId: frameId,
      };
    }
    const head = this.#inFlight[0]!;
    if (head.frameId !== frameId) {
      return {
        ok: false,
        reason: 'out-of-order',
        receivedFrameId: frameId,
        expectedFrameId: head.frameId,
      };
    }
    this.#inFlight.shift();
    return {
      ok: true,
      frameId: head.frameId,
      sentAtUs: head.sentAtUs,
      decodeUs,
      rttOrDecodeUs: decodeUs,
    };
  }

  inFlightCount(): number {
    return this.#inFlight.length;
  }

  reset(): void {
    this.#inFlight.length = 0;
  }
}

export const ChunkPriority = {
  PRIORITY: 'priority',
  MEDIA: 'media',
  BULK: 'bulk',
} as const;

export type ChunkPriorityValue = (typeof ChunkPriority)[keyof typeof ChunkPriority];

export interface ScheduledChunk<T> {
  priority: ChunkPriorityValue;
  item: T;
}

class FifoQueue<T> {
  #items: Array<T | undefined> = [];
  #head = 0;

  get length(): number {
    return this.#items.length - this.#head;
  }

  push(item: T): void {
    this.#items.push(item);
  }

  shift(): T | undefined {
    if (this.#head >= this.#items.length) {
      return undefined;
    }
    const value = this.#items[this.#head];
    this.#items[this.#head] = undefined;
    this.#head++;
    if (this.#head === this.#items.length) {
      this.#items.length = 0;
      this.#head = 0;
    } else if (this.#head >= 64 && this.#head * 2 >= this.#items.length) {
      this.#items = this.#items.slice(this.#head);
      this.#head = 0;
    }
    return value;
  }

  clear(): void {
    this.#items.length = 0;
    this.#head = 0;
  }
}

/**
 * 3-lane priority chunk scheduler with bounded anti-starvation for bulk data.
 *
 * - `priority`: audio, pong, rejects (drained first)
 * - `media`: video, cursor, input (drained second)
 * - `bulk`: clipboard / drag transfers (guaranteed 1 turn after
 *   `bulkFairnessThreshold` consecutive non-bulk turns while bulk is waiting)
 */
export class PriorityChunkScheduler<T = unknown> {
  readonly bulkFairnessThreshold: number;
  readonly #priority = new FifoQueue<T>();
  readonly #media = new FifoQueue<T>();
  readonly #bulk = new FifoQueue<T>();
  #consecutiveNonBulk = 0;

  constructor(bulkFairnessThreshold = 8) {
    assertPositiveInt(bulkFairnessThreshold, 'bulkFairnessThreshold');
    this.bulkFairnessThreshold = bulkFairnessThreshold;
  }

  enqueue(priority: ChunkPriorityValue, item: T): void {
    if (priority === ChunkPriority.PRIORITY) {
      this.#priority.push(item);
    } else if (priority === ChunkPriority.MEDIA) {
      this.#media.push(item);
    } else if (priority === ChunkPriority.BULK) {
      this.#bulk.push(item);
    } else {
      throw new Error(`Unknown chunk priority: ${String(priority)}`);
    }
  }

  dequeue(): ScheduledChunk<T> | null {
    const bulkWaiting = this.#bulk.length > 0;

    if (bulkWaiting && this.#consecutiveNonBulk >= this.bulkFairnessThreshold) {
      this.#consecutiveNonBulk = 0;
      return {
        priority: ChunkPriority.BULK,
        item: this.#bulk.shift()!,
      };
    }

    if (this.#priority.length > 0) {
      this.#consecutiveNonBulk = bulkWaiting ? this.#consecutiveNonBulk + 1 : 0;
      return {
        priority: ChunkPriority.PRIORITY,
        item: this.#priority.shift()!,
      };
    }

    if (this.#media.length > 0) {
      this.#consecutiveNonBulk = bulkWaiting ? this.#consecutiveNonBulk + 1 : 0;
      return {
        priority: ChunkPriority.MEDIA,
        item: this.#media.shift()!,
      };
    }

    if (bulkWaiting) {
      this.#consecutiveNonBulk = 0;
      return {
        priority: ChunkPriority.BULK,
        item: this.#bulk.shift()!,
      };
    }

    this.#consecutiveNonBulk = 0;
    return null;
  }

  counts(): { priority: number; media: number; bulk: number } {
    return {
      priority: this.#priority.length,
      media: this.#media.length,
      bulk: this.#bulk.length,
    };
  }

  size(): number {
    return this.#priority.length + this.#media.length + this.#bulk.length;
  }

  clear(): void {
    this.#priority.clear();
    this.#media.clear();
    this.#bulk.clear();
    this.#consecutiveNonBulk = 0;
  }
}

/**
 * Unanswered-ping watchdog matching Omaportal PORTAL2 (`maxUnanswered = 8`).
 */
export class PingWatchdog {
  readonly maxUnanswered: number;
  #nextId = 1;
  #lastPongId = 0;
  readonly #outstanding = new Set<number>();

  constructor(maxUnanswered = 8) {
    assertPositiveInt(maxUnanswered, 'maxUnanswered');
    this.maxUnanswered = maxUnanswered;
  }

  nextPingId(): number {
    const id = this.#nextId++;
    this.#outstanding.add(id);
    return id;
  }

  recordPong(id: number): boolean {
    if (!this.#outstanding.delete(id)) {
      return false;
    }
    if (id > this.#lastPongId) {
      this.#lastPongId = id;
    }
    return true;
  }

  unansweredCount(): number {
    return this.#outstanding.size;
  }

  lastPongId(): number {
    return this.#lastPongId;
  }

  isExpired(): boolean {
    return this.#outstanding.size >= this.maxUnanswered;
  }

  reset(): void {
    this.#nextId = 1;
    this.#lastPongId = 0;
    this.#outstanding.clear();
  }
}

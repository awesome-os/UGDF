/**
 * @file sections/ugdf-wire/index.mts
 * @description UGDF / 1.0 Universal Graphics & Disaggregated Fabric wire ABI,
 * MESI cache-line-isolated lock-free SharedArrayBuffer ring ("UGR1"), and
 * deterministic `.ugdf` flight-recorder container (`UGDF_FR_V1`).
 *
 * Independent section: zero imports from other sections or intersections.
 * Strictly `erasableSyntaxOnly: true` for native Node.js TypeScript execution.
 */

export const UGDF_WIRE_MAGIC = 0x46444755; // "UGDF" LE
export const UGDF_RING_MAGIC = 0x31524755; // "UGR1" LE
export const UGDF_FR_MAGIC = 0x52464755;   // "UGFR" LE
export const UGDF_WIRE_VERSION = 1;
export const UGDF_HEADER_BYTES = 64;
export const UGDF_RING_HEADER_BYTES = 192;
export const UGDF_RING_SLOT_BYTES = 32;
export const UGDF_CACHE_LINE = 64;

export const UgdfMode = {
  LOCAL_CMA: 0x01,
  RDMA_QP: 0x02,
  RISF_CMD: 0x03,
  RISF_SCANOUT: 0x04,
  HID_KEYMAP: 0x05,
  TOPOLOGY_CTRL: 0x06,
  AUDIO_STREAM: 0x07,
  PERIPHERAL_IPC: 0x08,
} as const;

export type UgdfModeValue = (typeof UgdfMode)[keyof typeof UgdfMode];

export interface StreamIdParts {
  baseEpoch: number; // 3 bits (0..7)
  subScene: number;  // 13 bits (0..8191)
  headId: number;    // 8 bits (0..255, 0..15 standard multi-head)
  planeId: number;   // 8 bits (0..255)
}

export interface SinkCapParts {
  epoch: number;    // 16 bits
  scope: number;    // 8 bits
  sinkSlot: number; // 8 bits
  capHash: number;  // 32 bits
}

export interface UgdfWireHeader {
  ver?: number;
  mode: UgdfModeValue;
  flags?: number;
  extLen?: number;
  payloadLen: number;
  streamId: number;
  frameSeq: number;
  sinkCapId: bigint;
  ptsNs: bigint;
  echoFrameSeq?: number;
  width?: number;
  height?: number;
  color?: number;
  tile?: number;
  seqExt?: number;
  headerCrc32?: number;
  authTag64?: bigint;
}

export interface UgdfPacket {
  header: Required<UgdfWireHeader>;
  payload: Uint8Array;
}

export interface UgdfRingOptions {
  slotCapacity?: number;
  arenaBytes?: number;
}

export interface UgdfRingSlotMeta {
  arenaOffset: number;
  totalLen: number;
  frameSeq: number;
  slotFlags: number;
  sinkCapId: bigint;
  auxData: bigint;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(bytes: Uint8Array, offset = 0, length = bytes.byteLength - offset): number {
  let crc = 0xffffffff;
  const end = offset + length;
  for (let i = offset; i < end; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function alignUp64(value: number): number {
  return (value + 63) & ~63;
}

function assertPowerOfTwo(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0 || (value & (value - 1)) !== 0) {
    throw new Error(`${name} must be a positive power of two (got ${value})`);
  }
}

export function packStreamId(parts: StreamIdParts): number {
  const baseEpoch = parts.baseEpoch & 0x7;
  const subScene = parts.subScene & 0x1fff;
  const headId = parts.headId & 0xff;
  const planeId = parts.planeId & 0xff;
  return (((baseEpoch << 29) | (subScene << 16) | (headId << 8) | planeId) >>> 0);
}

export function unpackStreamId(streamId: number): StreamIdParts {
  const u = streamId >>> 0;
  return {
    baseEpoch: (u >>> 29) & 0x7,
    subScene: (u >>> 16) & 0x1fff,
    headId: (u >>> 8) & 0xff,
    planeId: u & 0xff,
  };
}

export function packSinkCapId(parts: SinkCapParts): bigint {
  const epoch = BigInt(parts.epoch & 0xffff) << 48n;
  const scope = BigInt(parts.scope & 0xff) << 40n;
  const sinkSlot = BigInt(parts.sinkSlot & 0xff) << 32n;
  const capHash = BigInt(parts.capHash >>> 0);
  return epoch | scope | sinkSlot | capHash;
}

export function unpackSinkCapId(sinkCapId: bigint): SinkCapParts {
  return {
    epoch: Number((sinkCapId >> 48n) & 0xffffn),
    scope: Number((sinkCapId >> 40n) & 0xffn),
    sinkSlot: Number((sinkCapId >> 32n) & 0xffn),
    capHash: Number(sinkCapId & 0xffffffffn),
  };
}

export function encodeUgdfHeader(
  header: UgdfWireHeader,
  target: Uint8Array = new Uint8Array(UGDF_HEADER_BYTES),
  byteOffset = 0,
): Uint8Array {
  if (target.byteLength - byteOffset < UGDF_HEADER_BYTES) {
    throw new Error('Target buffer too small for 64-byte UGDF wire header');
  }
  const view = new DataView(target.buffer, target.byteOffset + byteOffset, UGDF_HEADER_BYTES);
  view.setUint32(0x00, UGDF_WIRE_MAGIC, true);
  view.setUint8(0x04, header.ver ?? UGDF_WIRE_VERSION);
  view.setUint8(0x05, header.mode);
  view.setUint16(0x06, header.flags ?? 0, true);
  view.setUint32(0x08, header.extLen ?? 0, true);
  view.setUint32(0x0c, header.payloadLen >>> 0, true);
  view.setUint32(0x10, header.streamId >>> 0, true);
  view.setUint32(0x14, header.frameSeq >>> 0, true);
  view.setBigUint64(0x18, header.sinkCapId, true);

  view.setBigUint64(0x20, header.ptsNs, true);
  view.setUint32(0x28, (header.echoFrameSeq ?? 0) >>> 0, true);
  view.setUint16(0x2c, (header.width ?? 0) & 0xffff, true);
  view.setUint16(0x2e, (header.height ?? 0) & 0xffff, true);
  view.setUint8(0x30, (header.color ?? 0) & 0xff);
  view.setUint8(0x31, (header.tile ?? 0) & 0xff);
  view.setUint16(0x32, (header.seqExt ?? 0) & 0xffff, true);

  const computedCrc = header.headerCrc32 ?? crc32(target, byteOffset, 0x34);
  view.setUint32(0x34, computedCrc >>> 0, true);
  view.setBigUint64(0x38, header.authTag64 ?? 0n, true);
  return target;
}

export function decodeUgdfHeader(
  source: Uint8Array,
  byteOffset = 0,
  verifyCrc = true,
): Required<UgdfWireHeader> {
  if (source.byteLength - byteOffset < UGDF_HEADER_BYTES) {
    throw new Error('Source buffer too small for 64-byte UGDF wire header');
  }
  const view = new DataView(source.buffer, source.byteOffset + byteOffset, UGDF_HEADER_BYTES);
  const magic = view.getUint32(0x00, true);
  if (magic !== UGDF_WIRE_MAGIC) {
    throw new Error(`Invalid UGDF wire magic: 0x${magic.toString(16)}`);
  }
  const storedCrc = view.getUint32(0x34, true);
  if (verifyCrc) {
    const expected = crc32(source, byteOffset, 0x34);
    if (storedCrc !== expected) {
      throw new Error(
        `UGDF header CRC32 mismatch: stored=0x${storedCrc.toString(16)} expected=0x${expected.toString(16)}`,
      );
    }
  }
  return {
    ver: view.getUint8(0x04),
    mode: view.getUint8(0x05) as UgdfModeValue,
    flags: view.getUint16(0x06, true),
    extLen: view.getUint32(0x08, true),
    payloadLen: view.getUint32(0x0c, true),
    streamId: view.getUint32(0x10, true),
    frameSeq: view.getUint32(0x14, true),
    sinkCapId: view.getBigUint64(0x18, true),
    ptsNs: view.getBigUint64(0x20, true),
    echoFrameSeq: view.getUint32(0x28, true),
    width: view.getUint16(0x2c, true),
    height: view.getUint16(0x2e, true),
    color: view.getUint8(0x30),
    tile: view.getUint8(0x31),
    seqExt: view.getUint16(0x32, true),
    headerCrc32: storedCrc,
    authTag64: view.getBigUint64(0x38, true),
  };
}

/* Header u32 indices inside UgdfRing SharedArrayBuffer (matching ugdf_wire.h) */
const IDX_MAGIC = 0;
const IDX_VERSION = 1;
const IDX_RING_CAP = 2;
const IDX_RING_MASK = 3;
const IDX_SLOTS_OFFSET = 4;
const IDX_ARENA_OFFSET = 5;
const IDX_ARENA_SIZE = 6;
const IDX_ARENA_MASK = 7;

// Cache Line 1 (byte 64 = u32 index 16)
const IDX_PROD_HEAD = 16;
const IDX_PROD_TAIL = 17;
const IDX_ARENA_WRITE = 18;
const IDX_DOORBELL = 19;

// Cache Line 2 (byte 128 = u32 index 32)
const IDX_CONS_HEAD = 32;
const IDX_CONS_TAIL = 33;
const IDX_COMPLETED_FENCE = 34;
const IDX_TAP_CURSOR = 35;

/**
 * MESI Cache-Line-Isolated Lock-Free SharedArrayBuffer Ring (`"UGR1"`).
 * Supports single-producer / single-consumer fast path plus a passive
 * zero-contention flight-recorder tap cursor.
 */
export class UgdfRing {
  readonly sab: SharedArrayBuffer;
  readonly slotCapacity: number;
  readonly slotMask: number;
  readonly slotsOffset: number;
  readonly arenaOffset: number;
  readonly arenaSize: number;
  readonly arenaMask: number;

  readonly #ctrl: Int32Array;
  readonly #bytes: Uint8Array;
  readonly #view: DataView;

  constructor(sabOrOpts: SharedArrayBuffer | UgdfRingOptions = {}) {
    if (sabOrOpts instanceof SharedArrayBuffer) {
      this.sab = sabOrOpts;
      this.#ctrl = new Int32Array(this.sab, 0, UGDF_RING_HEADER_BYTES / 4);
      const magic = Atomics.load(this.#ctrl, IDX_MAGIC) >>> 0;
      if (magic !== UGDF_RING_MAGIC) {
        throw new Error(`Invalid UgdfRing magic: 0x${magic.toString(16)}`);
      }
      this.slotCapacity = Atomics.load(this.#ctrl, IDX_RING_CAP) >>> 0;
      this.slotMask = Atomics.load(this.#ctrl, IDX_RING_MASK) >>> 0;
      this.slotsOffset = Atomics.load(this.#ctrl, IDX_SLOTS_OFFSET) >>> 0;
      this.arenaOffset = Atomics.load(this.#ctrl, IDX_ARENA_OFFSET) >>> 0;
      this.arenaSize = Atomics.load(this.#ctrl, IDX_ARENA_SIZE) >>> 0;
      this.arenaMask = Atomics.load(this.#ctrl, IDX_ARENA_MASK) >>> 0;
      this.#bytes = new Uint8Array(this.sab);
      this.#view = new DataView(this.sab);
      return;
    }

    const slotCapacity = sabOrOpts.slotCapacity ?? 256;
    const arenaBytes = sabOrOpts.arenaBytes ?? 1024 * 1024;
    assertPowerOfTwo(slotCapacity, 'slotCapacity');
    assertPowerOfTwo(arenaBytes, 'arenaBytes');
    if (arenaBytes < 4096) {
      throw new Error('arenaBytes must be >= 4096');
    }

    this.slotCapacity = slotCapacity;
    this.slotMask = slotCapacity - 1;
    this.slotsOffset = UGDF_RING_HEADER_BYTES;
    this.arenaOffset = alignUp64(this.slotsOffset + slotCapacity * UGDF_RING_SLOT_BYTES);
    this.arenaSize = arenaBytes;
    this.arenaMask = arenaBytes - 1;

    this.sab = new SharedArrayBuffer(this.arenaOffset + this.arenaSize);
    this.#ctrl = new Int32Array(this.sab, 0, UGDF_RING_HEADER_BYTES / 4);
    this.#bytes = new Uint8Array(this.sab);
    this.#view = new DataView(this.sab);

    Atomics.store(this.#ctrl, IDX_MAGIC, UGDF_RING_MAGIC | 0);
    Atomics.store(this.#ctrl, IDX_VERSION, UGDF_WIRE_VERSION);
    Atomics.store(this.#ctrl, IDX_RING_CAP, this.slotCapacity);
    Atomics.store(this.#ctrl, IDX_RING_MASK, this.slotMask);
    Atomics.store(this.#ctrl, IDX_SLOTS_OFFSET, this.slotsOffset);
    Atomics.store(this.#ctrl, IDX_ARENA_OFFSET, this.arenaOffset);
    Atomics.store(this.#ctrl, IDX_ARENA_SIZE, this.arenaSize);
    Atomics.store(this.#ctrl, IDX_ARENA_MASK, this.arenaMask);
  }

  pendingCount(): number {
    const prod = Atomics.load(this.#ctrl, IDX_PROD_TAIL) >>> 0;
    const cons = Atomics.load(this.#ctrl, IDX_CONS_TAIL) >>> 0;
    return (prod - cons) >>> 0;
  }

  enqueue(header: Omit<UgdfWireHeader, 'payloadLen'>, payload: Uint8Array = new Uint8Array(0), auxData = 0n): UgdfRingSlotMeta {
    const prodHead = Atomics.load(this.#ctrl, IDX_PROD_HEAD) >>> 0;
    const consTail = Atomics.load(this.#ctrl, IDX_CONS_TAIL) >>> 0;
    if (((prodHead - consTail) >>> 0) >= this.slotCapacity) {
      throw new Error('UgdfRing overflow: ring buffer is full');
    }

    const totalLen = UGDF_HEADER_BYTES + payload.byteLength;
    const allocLen = alignUp64(totalLen);
    if (allocLen > this.arenaSize) {
      throw new Error(`Packet (${allocLen}B) exceeds ring arena size (${this.arenaSize}B)`);
    }

    let writePos = Atomics.load(this.#ctrl, IDX_ARENA_WRITE) >>> 0;
    if (writePos + allocLen > this.arenaSize) {
      writePos = 0; // Wrap cleanly to preserve contiguous 64B-aligned allocation
    }

    const absOffset = this.arenaOffset + writePos;
    encodeUgdfHeader(
      { ...header, payloadLen: payload.byteLength },
      this.#bytes,
      absOffset,
    );
    if (payload.byteLength > 0) {
      this.#bytes.set(payload, absOffset + UGDF_HEADER_BYTES);
    }

    const nextWrite = (writePos + allocLen) & this.arenaMask;
    Atomics.store(this.#ctrl, IDX_ARENA_WRITE, nextWrite | 0);

    const slotIdx = prodHead & this.slotMask;
    const slotByteOffset = this.slotsOffset + slotIdx * UGDF_RING_SLOT_BYTES;
    this.#view.setUint32(slotByteOffset + 0x00, writePos >>> 0, true);
    this.#view.setUint32(slotByteOffset + 0x04, totalLen >>> 0, true);
    this.#view.setUint32(slotByteOffset + 0x08, header.frameSeq >>> 0, true);
    this.#view.setUint32(slotByteOffset + 0x0c, header.mode >>> 0, true);
    this.#view.setBigUint64(slotByteOffset + 0x10, header.sinkCapId, true);
    this.#view.setBigUint64(slotByteOffset + 0x18, auxData, true);

    const nextProd = (prodHead + 1) >>> 0;
    Atomics.store(this.#ctrl, IDX_PROD_HEAD, nextProd | 0);
    Atomics.store(this.#ctrl, IDX_PROD_TAIL, nextProd | 0);
    Atomics.add(this.#ctrl, IDX_DOORBELL, 1);

    return {
      arenaOffset: writePos,
      totalLen,
      frameSeq: header.frameSeq,
      slotFlags: header.mode,
      sinkCapId: header.sinkCapId,
      auxData,
    };
  }

  dequeue(): UgdfPacket | null {
    const consHead = Atomics.load(this.#ctrl, IDX_CONS_HEAD) >>> 0;
    const prodTail = Atomics.load(this.#ctrl, IDX_PROD_TAIL) >>> 0;
    if (consHead === prodTail) {
      return null;
    }

    const packet = this.#readSlotPacket(consHead & this.slotMask);
    const nextCons = (consHead + 1) >>> 0;
    Atomics.store(this.#ctrl, IDX_CONS_HEAD, nextCons | 0);
    Atomics.store(this.#ctrl, IDX_CONS_TAIL, nextCons | 0);
    Atomics.store(this.#ctrl, IDX_COMPLETED_FENCE, packet.header.frameSeq | 0);
    return packet;
  }

  /**
   * Passive zero-contention flight-recorder tap: advances `tap_cursor`
   * independently of consumer `cons_tail` so recording never stalls display.
   */
  drainTap(): UgdfPacket[] {
    const prodTail = Atomics.load(this.#ctrl, IDX_PROD_TAIL) >>> 0;
    let tap = Atomics.load(this.#ctrl, IDX_TAP_CURSOR) >>> 0;
    const out: UgdfPacket[] = [];
    while (tap !== prodTail) {
      out.push(this.#readSlotPacket(tap & this.slotMask));
      tap = (tap + 1) >>> 0;
    }
    Atomics.store(this.#ctrl, IDX_TAP_CURSOR, tap | 0);
    return out;
  }

  #readSlotPacket(slotIdx: number): UgdfPacket {
    const slotByteOffset = this.slotsOffset + slotIdx * UGDF_RING_SLOT_BYTES;
    const arenaOffset = this.#view.getUint32(slotByteOffset + 0x00, true);
    const totalLen = this.#view.getUint32(slotByteOffset + 0x04, true);
    const absOffset = this.arenaOffset + arenaOffset;
    const header = decodeUgdfHeader(this.#bytes, absOffset, true);
    const payloadLen = totalLen - UGDF_HEADER_BYTES;
    const payload = this.#bytes.slice(absOffset + UGDF_HEADER_BYTES, absOffset + UGDF_HEADER_BYTES + payloadLen);
    return { header, payload };
  }
}

/**
 * Deterministic `.ugdf` Flight Recorder (`UGDF_FR_V1`):
 * Superblock ("UGFR" + version + frameCount) + Variable-length UGDF frames + Footer CRC32.
 */
export class UgdfFlightRecorder {
  readonly #frames: UgdfPacket[] = [];

  record(packet: UgdfPacket): void {
    this.#frames.push({
      header: { ...packet.header },
      payload: packet.payload.slice(),
    });
  }

  captureFromRing(ring: UgdfRing): number {
    const tapped = ring.drainTap();
    for (const pkt of tapped) {
      this.record(pkt);
    }
    return tapped.length;
  }

  get frameCount(): number {
    return this.#frames.length;
  }

  exportContainer(): Uint8Array {
    // Superblock (16B) + frames (64B + payload each) + seek index (8B * N) + footer (8B)
    let bodyBytes = 0;
    for (const f of this.#frames) {
      bodyBytes += UGDF_HEADER_BYTES + f.payload.byteLength;
    }
    const seekIndexBytes = this.#frames.length * 8;
    const totalBytes = 16 + bodyBytes + seekIndexBytes + 8;
    const out = new Uint8Array(totalBytes);
    const view = new DataView(out.buffer);

    // Superblock
    view.setUint32(0, UGDF_FR_MAGIC, true);
    view.setUint32(4, UGDF_WIRE_VERSION, true);
    view.setUint32(8, this.#frames.length >>> 0, true);
    view.setUint32(12, (16 + bodyBytes) >>> 0, true); // seek index offset

    let cursor = 16;
    const offsets: number[] = [];
    for (const f of this.#frames) {
      offsets.push(cursor);
      encodeUgdfHeader({ ...f.header, payloadLen: f.payload.byteLength }, out, cursor);
      cursor += UGDF_HEADER_BYTES;
      out.set(f.payload, cursor);
      cursor += f.payload.byteLength;
    }

    // Seek index (offset u32, frameSeq u32)
    for (let i = 0; i < this.#frames.length; i++) {
      view.setUint32(cursor, offsets[i]! >>> 0, true);
      view.setUint32(cursor + 4, this.#frames[i]!.header.frameSeq >>> 0, true);
      cursor += 8;
    }

    // Footer (magic + CRC32 over all preceding bytes)
    view.setUint32(cursor, UGDF_FR_MAGIC, true);
    view.setUint32(cursor + 4, crc32(out, 0, cursor), true);
    return out;
  }

  static replayContainer(bytes: Uint8Array): UgdfPacket[] {
    if (bytes.byteLength < 24) {
      throw new Error('Invalid .ugdf container: truncated');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = view.getUint32(0, true);
    if (magic !== UGDF_FR_MAGIC) {
      throw new Error(`Invalid .ugdf superblock magic: 0x${magic.toString(16)}`);
    }
    const frameCount = view.getUint32(8, true);
    const footerOffset = bytes.byteLength - 8;
    const footerMagic = view.getUint32(footerOffset, true);
    const footerCrc = view.getUint32(footerOffset + 4, true);
    if (footerMagic !== UGDF_FR_MAGIC) {
      throw new Error('Invalid .ugdf footer magic');
    }
    const computedCrc = crc32(bytes, 0, footerOffset);
    if (footerCrc !== computedCrc) {
      throw new Error('Corrupted .ugdf container: footer CRC32 mismatch');
    }

    const packets: UgdfPacket[] = [];
    let cursor = 16;
    for (let i = 0; i < frameCount; i++) {
      const header = decodeUgdfHeader(bytes, cursor, true);
      cursor += UGDF_HEADER_BYTES;
      const payload = bytes.slice(cursor, cursor + header.payloadLen);
      cursor += header.payloadLen;
      packets.push({ header, payload });
    }
    return packets;
  }
}

export {
  ChunkPriority,
  FrameCreditPacer,
  PingWatchdog,
  PriorityChunkScheduler,
} from './pacer.mts';
export type {
  ChunkPriorityValue,
  FrameAckError,
  FrameAckOk,
  FrameAckResult,
  InFlightFrame,
  ScheduledChunk,
} from './pacer.mts';

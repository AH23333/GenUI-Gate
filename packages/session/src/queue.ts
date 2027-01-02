import type { JsonValue } from '@genui/ir';
import { canonicalize } from '@genui/ir';
import { DEFAULT_SESSION_LIMITS } from './limits';
import type { SessionLimits } from './limits';

/**
 * 帧入队结果（v2 §5.2）。
 *
 * - queued / overflow：新帧已被接受入队（overflow 表示同时丢弃了最旧未处理帧）；
 * - dropped-invalid / dropped-oversized：整帧在入口隔离（fail-closed），不入队，
 *   不要求重同步——帧被拒绝这一事实对代理可见（1.8 指标），流本身可以继续。
 */
export type IngestStatus = 'queued' | 'dropped-invalid' | 'dropped-oversized' | 'overflow';

export interface IngestResult {
  readonly status: IngestStatus;
  /** 本帧的规范化 UTF-8 字节数（dropped-invalid 时为 0） */
  readonly frameBytes: number;
  /** 本次 ingest 之后的队列帧数快照 */
  readonly queueFrames: number;
  /** 本次 ingest 之后的队列累计字节快照 */
  readonly queueBytes: number;
  /** 本次 ingest 因溢出丢弃的最旧帧数（仅 overflow 时 > 0） */
  readonly dropped: number;
  /** 本次 ingest 是否触发了背压（丢弃了未处理帧，宿主必须全量重同步） */
  readonly resync: boolean;
}

/** 队列中的待处理帧。frameBytes 为入队时度量的规范化 UTF-8 字节数。 */
export interface QueuedFrame {
  readonly payload: JsonValue;
  readonly frameBytes: number;
}

const utf8 = new TextEncoder();

function clonePayload(payload: JsonValue): JsonValue {
  return JSON.parse(canonicalize(payload)) as JsonValue;
}

/**
 * Descriptor-safe JSON snapshot for frame payloads. Object fields must be
 * enumerable own data properties: canonicalize() would silently drop hidden
 * fields/accessors, changing the payload that actually reaches the adapter.
 */
function snapshotFramePayload(value: unknown, depth: number, active: Set<object>): JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError('payload number must be finite');
    return value;
  }
  if (typeof value !== 'object') throw new RangeError('payload is not JSON');
  if (depth >= 512 || active.has(value)) throw new RangeError('payload is too deep or cyclic');
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError('payload is not readable');
  }
  active.add(value);
  const readData = (target: object, key: string): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(target, key);
    } catch {
      throw new RangeError('payload descriptor is not readable');
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      throw new RangeError('payload field must be an own data property');
    }
    return descriptor.value;
  };
  try {
    if (isArray) {
      const lengthValue = readData(value, 'length');
      if (typeof lengthValue !== 'number' || !Number.isSafeInteger(lengthValue) || lengthValue < 0) {
        throw new RangeError('payload array length is invalid');
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        throw new RangeError('payload array keys are not readable');
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key === 'string') {
          const index = Number(key);
          if (Number.isSafeInteger(index) && index >= 0 && index < lengthValue && String(index) === key) {
            indexCount += 1;
            continue;
          }
        }
        throw new RangeError('payload array carries extra properties');
      }
      if (indexCount !== lengthValue) throw new RangeError('payload array must not be sparse');
      const items: JsonValue[] = [];
      for (let index = 0; index < lengthValue; index += 1) {
        items.push(snapshotFramePayload(readData(value, String(index)), depth + 1, active));
      }
      return items;
    }
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      throw new RangeError('payload prototype is not readable');
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('payload object is not plain');
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value);
    } catch {
      throw new RangeError('payload object keys are not readable');
    }
    const copy: Record<string, JsonValue> = {};
    for (const key of keys) {
      if (typeof key !== 'string') throw new RangeError('payload object carries symbol keys');
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        throw new RangeError('payload descriptor is not readable');
      }
      if (descriptor === undefined || !('value' in descriptor)) {
        throw new RangeError('payload field must be an own data property');
      }
      if (!descriptor.enumerable) {
        throw new RangeError('payload object must not carry hidden non-enumerable fields');
      }
      const child = snapshotFramePayload(descriptor.value, depth + 1, active);
      Object.defineProperty(copy, key, {
        value: child,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return copy;
  } finally {
    active.delete(value);
  }
}

/**
 * 帧字节度量：canonical JSON（审计基准，v2 §5.3）的 UTF-8 字节数。
 * 确定性：同一 payload 字节数恒定，无隐藏状态。
 */
function measureCanonicalBytes(canonical: string): number {
  return utf8.encode(canonical).length;
}

function describeLimitValue(value: unknown): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return `<${typeof value}>`;
}

function validateLimits(limits: SessionLimits): void {
  const entries: Array<[string, unknown]> = [
    ['maxQueueFrames', limits.maxQueueFrames],
    ['maxQueueBytes', limits.maxQueueBytes],
    ['maxFrameBytes', limits.maxFrameBytes],
  ];
  for (const [name, value] of entries) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
      throw new RangeError(`session limit "${name}" must be a positive safe integer, got ${describeLimitValue(value)}`);
    }
  }
  if (limits.maxFrameBytes > limits.maxQueueBytes) {
    throw new RangeError(
      `session limit "maxFrameBytes" (${limits.maxFrameBytes}) must not exceed "maxQueueBytes" (${limits.maxQueueBytes})`,
    );
  }
}

function readLimits(limits: unknown): SessionLimits {
  if (limits === null || typeof limits !== 'object') {
    throw new RangeError('PendingFrameQueue options must be an object');
  }
  let limitsIsArray = false;
  try {
    limitsIsArray = Array.isArray(limits);
  } catch {
    throw new RangeError('PendingFrameQueue options must be an object');
  }
  if (limitsIsArray) throw new RangeError('PendingFrameQueue options must be an object');
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(limits);
  } catch {
    throw new RangeError('PendingFrameQueue options must be an object');
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError('PendingFrameQueue options must be a plain object');
  }
  let ownKeys: (string | symbol)[];
  try {
    ownKeys = Reflect.ownKeys(limits);
  } catch {
    throw new RangeError('PendingFrameQueue options keys are not readable');
  }
  const knownKeys: ReadonlyArray<keyof SessionLimits> = ['maxQueueFrames', 'maxQueueBytes', 'maxFrameBytes'];
  const listedKeys = new Set<keyof SessionLimits>();
  for (const key of ownKeys) {
    // A typo in a limit key (maxFrames vs maxQueueFrames) must not silently keep
    // the default: the host would believe backpressure is tightened while the
    // queue still buffers up to the 100-frame / 4 MiB defaults.
    if (typeof key !== 'string' || !(knownKeys as readonly string[]).includes(key)) {
      throw new RangeError(
        `PendingFrameQueue options has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
      );
    }
    listedKeys.add(key as keyof SessionLimits);
  }
  const read = (key: keyof SessionLimits): number => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(limits, key);
    } catch {
      throw new RangeError(`session limit "${key}" is not readable`);
    }
    if (descriptor === undefined) {
      // A stateful Proxy that lists an allowed limit key in ownKeys and then
      // hides its descriptor must fail loud, not fall back to the default.
      if (listedKeys.has(key)) {
        throw new RangeError(`session limit "${key}" must be an own data property`);
      }
      return DEFAULT_SESSION_LIMITS[key];
    }
    if (!('value' in descriptor)) {
      throw new RangeError(`session limit "${key}" must be an own data property`);
    }
    const value: unknown = descriptor.value;
    return value === undefined ? DEFAULT_SESSION_LIMITS[key] : (value as number);
  };
  return {
    maxQueueFrames: read('maxQueueFrames'),
    maxQueueBytes: read('maxQueueBytes'),
    maxFrameBytes: read('maxFrameBytes'),
  };
}

/**
 * 有界 pending 帧队列（v2 §5.2 背压核心）。
 *
 * - 入口兜底：isJsonValue（TD-004）——非 JSON 值（undefined/函数/Symbol/环/深度 >255/
 *   非 plain object）整帧隔离，永不过门；
 * - 单帧预算：canonical UTF-8 字节 > maxFrameBytes（TD-005，默认 256KB）整帧隔离；
 * - 背压：入队后帧数 > maxQueueFrames 或累计字节 > maxQueueBytes（先到者触发）时，
 *   自最旧端丢弃未处理帧直到回到限额内，并置 resync 标志——宿主必须请求 adapter
 *   全量重同步（A2UISession.reset() + createSurface 重放，v2 §5.2）。
 *
 * 不变量（构造校验保证）：任意操作后 frameCount ≤ maxQueueFrames 且
 * byteTotal ≤ maxQueueBytes。maxFrameBytes ≤ maxQueueBytes 使得单帧必然可容纳，
 * 新帧永远不会成为被丢弃的那一个。
 */
export class PendingFrameQueue {
  private readonly limits: SessionLimits;
  private readonly frames: QueuedFrame[] = [];
  private queuedBytes = 0;
  private resyncFlag = false;

  constructor(limits: Partial<SessionLimits> = {}) {
    const merged = readLimits(limits);
    validateLimits(merged);
    this.limits = merged;
  }

  ingest(payload: unknown): IngestResult {
    // Canonicalize exactly once and derive both the measured byte count and the
    // stored payload from that single text. Validating with isJsonValue first
    // reads a caller-owned Proxy twice, letting a stateful Proxy pass validation
    // as a small frame and then present a huge or invalid frame to canonicalize.
    let canonical: string;
    try {
      canonical = canonicalize(snapshotFramePayload(payload, 0, new Set<object>()));
    } catch {
      return {
        status: 'dropped-invalid',
        frameBytes: 0,
        queueFrames: this.frames.length,
        queueBytes: this.queuedBytes,
        dropped: 0,
        resync: false,
      };
    }
    const frameBytes = measureCanonicalBytes(canonical);
    if (frameBytes > this.limits.maxFrameBytes) {
      return {
        status: 'dropped-oversized',
        frameBytes,
        queueFrames: this.frames.length,
        queueBytes: this.queuedBytes,
        dropped: 0,
        resync: false,
      };
    }
    this.frames.push({ payload: JSON.parse(canonical) as JsonValue, frameBytes });
    this.queuedBytes += frameBytes;
    let dropped = 0;
    while (
      this.frames.length > this.limits.maxQueueFrames ||
      this.queuedBytes > this.limits.maxQueueBytes
    ) {
      const oldest = this.frames.shift()!;
      this.queuedBytes -= oldest.frameBytes;
      dropped += 1;
    }
    const resync = dropped > 0;
    if (resync) this.resyncFlag = true;
    return {
      status: resync ? 'overflow' : 'queued',
      frameBytes,
      queueFrames: this.frames.length,
      queueBytes: this.queuedBytes,
      dropped,
      resync,
    };
  }

  peekOldest(): QueuedFrame | null {
    const frame = this.frames[0];
    if (frame === undefined) return null;
    return { payload: clonePayload(frame.payload), frameBytes: frame.frameBytes };
  }

  takeOldest(): QueuedFrame | null {
    const frame = this.frames.shift();
    if (frame === undefined) return null;
    this.queuedBytes -= frame.frameBytes;
    return { payload: frame.payload, frameBytes: frame.frameBytes };
  }

  get frameCount(): number {
    return this.frames.length;
  }

  get byteTotal(): number {
    return this.queuedBytes;
  }

  /** 自上次消费以来是否发生过溢出（粘性标志） */
  get resyncRequired(): boolean {
    return this.resyncFlag;
  }

  /** 读取并清除 resync 标志 */
  consumeResync(): boolean {
    const value = this.resyncFlag;
    this.resyncFlag = false;
    return value;
  }

  /** 清空队列与 resync 标志（全量重同步路径：reset + replay 前调用） */
  clear(): void {
    this.frames.length = 0;
    this.queuedBytes = 0;
    this.resyncFlag = false;
  }
}

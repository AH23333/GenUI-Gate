import type { A2UIMessage } from '@genui/adapter-a2ui';
import { MAX_JSON_DEPTH } from '@genui/ir';
import type { JsonObject, JsonValue } from '@genui/ir';
import type { ProposerGoal, ProposerRule } from './types';

interface OwnField {
  readonly present: boolean;
  readonly readable: boolean;
  readonly value: unknown;
}

function readOwnField(object: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    if (descriptor === undefined) return { present: false, readable: true, value: undefined };
    if (!('value' in descriptor)) return { present: true, readable: false, value: undefined };
    return { present: true, readable: true, value: descriptor.value };
  } catch {
    return { present: false, readable: false, value: undefined };
  }
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

type JsonSnapshotResult = { ok: true; value: JsonValue } | { ok: false };

function snapshotJsonValue(
  value: unknown,
  depth = 0,
  active = new Set<object>(),
): JsonSnapshotResult {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value !== 'object') return { ok: false };
  if (depth >= MAX_JSON_DEPTH) return { ok: false };
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return { ok: false };
  }
  if (!isArray) {
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(value);
    } catch {
      return { ok: false };
    }
    if (proto !== Object.prototype && proto !== null) return { ok: false };
  }
  if (active.has(value)) return { ok: false };
  active.add(value);
  try {
    if (isArray) {
      let lengthDescriptor: PropertyDescriptor | undefined;
      try {
        lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
      } catch {
        return { ok: false };
      }
      if (
        lengthDescriptor === undefined ||
        !('value' in lengthDescriptor) ||
        typeof lengthDescriptor.value !== 'number' ||
        !Number.isSafeInteger(lengthDescriptor.value) ||
        lengthDescriptor.value < 0
      ) {
        return { ok: false };
      }
      const length = lengthDescriptor.value;
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(value);
      } catch {
        return { ok: false };
      }
      let indexCount = 0;
      for (const key of keys) {
        if (key === 'length') continue;
        if (typeof key !== 'string') return { ok: false };
        const index = Number(key);
        if (!Number.isSafeInteger(index) || index < 0 || index >= length || String(index) !== key) {
          return { ok: false };
        }
        indexCount += 1;
      }
      if (indexCount !== length) return { ok: false };
      const items: JsonValue[] = [];
      for (let i = 0; i < length; i++) {
        let descriptor: PropertyDescriptor | undefined;
        try {
          descriptor = Object.getOwnPropertyDescriptor(value, String(i));
        } catch {
          return { ok: false };
        }
        if (descriptor === undefined || !('value' in descriptor)) return { ok: false };
        const child = snapshotJsonValue(descriptor.value, depth + 1, active);
        if (!child.ok) return child;
        items.push(child.value);
      }
      return { ok: true, value: items };
    }
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(value);
    } catch {
      return { ok: false };
    }
    for (const key of ownKeys) {
      if (typeof key !== 'string') return { ok: false };
    }
    // Read enumerable keys and their values from the single validated ownKeys
    // view so a stateful Proxy cannot hide keys from the snapshot.
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys as string[]) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return { ok: false };
      }
      if (descriptor === undefined) return { ok: false };
      if (!descriptor.enumerable) continue;
      if (!('value' in descriptor)) return { ok: false };
      entries.push({ key, value: descriptor.value });
    }
    const out: Record<string, JsonValue> = {};
    for (const entry of entries) {
      const child = snapshotJsonValue(entry.value, depth + 1, active);
      if (!child.ok) return child;
      Object.defineProperty(out, entry.key, {
        value: child.value,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return { ok: true, value: out };
  } finally {
    active.delete(value);
  }
}

export function snapshotJsonObject(value: unknown): JsonObject | null {
  const snapshot = snapshotJsonValue(value);
  if (!snapshot.ok) return null;
  const result = snapshot.value;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) return null;
  return result as JsonObject;
}

function snapshotRuleList(rules: unknown): unknown[] {
  let isArray: boolean;
  try {
    isArray = Array.isArray(rules);
  } catch {
    throw new TypeError('rules must be an array of ProposerRule');
  }
  if (!isArray) throw new TypeError('rules must be an array of ProposerRule');
  let length: number;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(rules, 'length');
    if (
      descriptor === undefined ||
      !('value' in descriptor) ||
      typeof descriptor.value !== 'number' ||
      !Number.isSafeInteger(descriptor.value) ||
      descriptor.value < 0
    ) {
      throw new TypeError('rules must be an array of ProposerRule');
    }
    length = descriptor.value;
  } catch (error) {
    if (error instanceof TypeError) throw error;
    throw new TypeError('rules must be an array of ProposerRule');
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(rules as object);
  } catch {
    throw new TypeError('rules must be an array of ProposerRule');
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    throw new RangeError('rules must not carry extra properties');
  }
  if (indexCount !== length) {
    throw new RangeError('rules must not be sparse (entries must be own data values)');
  }
  const list: unknown[] = [];
  for (let i = 0; i < length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(rules, String(i));
    } catch {
      throw new TypeError('rules must be an array of ProposerRule');
    }
    if (descriptor === undefined || !('value' in descriptor)) {
      list.push(undefined);
      continue;
    }
    list.push(descriptor.value);
  }
  return list;
}

/**
 * 规则提议器（v2 §17-P0）：注册表 + 确定性选择/实例化。
 *
 * - 注册期校验（重复 id / 坏形状 fail-loud）；
 * - `propose(goal)`：规则实例化为一帧 A2UI 消息；未知规则 / 非法 params 抛错——
 *   提议器自身不吞错、不静默降级（fail-loud 纪律，§14）。
 */
export class RuleProposer {
  private readonly rules = new Map<string, ProposerRule>();

  constructor(rules: readonly ProposerRule[]) {
    for (const rule of snapshotRuleList(rules)) {
      if (!isJsonObject(rule)) {
        throw new TypeError('each rule must be an object');
      }
      const idField = readOwnField(rule, 'id');
      if (!idField.readable || typeof idField.value !== 'string' || idField.value.trim() === '') {
        throw new RangeError('rule.id must be a non-empty string');
      }
      const id = idField.value;
      const descriptionField = readOwnField(rule, 'description');
      if (!descriptionField.readable || typeof descriptionField.value !== 'string') {
        throw new TypeError(`rule "${id}": description must be a string`);
      }
      const instantiateField = readOwnField(rule, 'instantiate');
      if (!instantiateField.readable || typeof instantiateField.value !== 'function') {
        throw new TypeError(`rule "${id}": instantiate must be a function`);
      }
      let ruleKeys: (string | symbol)[];
      try {
        ruleKeys = Reflect.ownKeys(rule);
      } catch {
        throw new TypeError(`rule "${id}" keys are not readable`);
      }
      for (const key of ruleKeys) {
        if (typeof key !== 'string' || (key !== 'id' && key !== 'description' && key !== 'instantiate')) {
          throw new RangeError(
            `rule "${id}" has unknown key "${String(key)}" (known: id, description, instantiate)`,
          );
        }
      }
      if (this.rules.has(id)) {
        throw new RangeError(`duplicate rule id "${id}"`);
      }
      this.rules.set(id, {
        id,
        description: descriptionField.value,
        instantiate: instantiateField.value as ProposerRule['instantiate'],
      });
    }
  }

  /** 规则 id 列表（注册序，确定性） */
  getRuleIds(): string[] {
    return [...this.rules.keys()];
  }

  has(ruleId: string): boolean {
    return typeof ruleId === 'string' && this.rules.has(ruleId);
  }

  /** 提议一帧：未知规则 / 非法参数抛 RangeError（fail-loud） */
  propose(goal: ProposerGoal): A2UIMessage {
    if (!isJsonObject(goal)) {
      throw new TypeError('goal must be an object');
    }
    let goalKeys: (string | symbol)[];
    try {
      goalKeys = Reflect.ownKeys(goal);
    } catch {
      throw new TypeError('goal must be a readable object');
    }
    const listedGoalKeys = new Set<string>();
    for (const key of goalKeys) {
      if (typeof key !== 'string' || (key !== 'ruleId' && key !== 'params')) {
        throw new RangeError(`goal has unknown key "${String(key)}" (known: ruleId, params)`);
      }
      listedGoalKeys.add(key);
    }
    const ruleIdField = readOwnField(goal, 'ruleId');
    if (!ruleIdField.readable || typeof ruleIdField.value !== 'string' || ruleIdField.value.trim() === '') {
      throw new RangeError('goal.ruleId must be a non-empty string');
    }
    const ruleId = ruleIdField.value;
    const paramsField = readOwnField(goal, 'params');
    if (!paramsField.readable) {
      throw new RangeError('goal.params must be a JSON object when provided');
    }
    // A stateful Proxy that lists params in ownKeys and then hides its
    // descriptor used to look like "params omitted": rules received {} and
    // params JSON validation was skipped entirely.
    if (!paramsField.present && listedGoalKeys.has('params')) {
      throw new RangeError('goal.params must be an own data property');
    }
    let params: JsonObject = {};
    if (paramsField.present && paramsField.value !== undefined) {
      const snapshot = snapshotJsonObject(paramsField.value);
      if (snapshot === null) {
        throw new RangeError('goal.params must be a JSON object when provided');
      }
      params = snapshot;
    }
    const rule = this.rules.get(ruleId);
    if (rule === undefined) {
      throw new RangeError(`unknown rule "${ruleId}"`);
    }
    return rule.instantiate(params);
  }
}

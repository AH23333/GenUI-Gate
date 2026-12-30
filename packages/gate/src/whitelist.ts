import type { IRNode } from '@genui/ir';
import type { Catalog } from './schema';
import type { TraceEntry } from './types';

interface Frame {
  kind: 'enter' | 'exit';
  node: IRNode;
  path: string;
}

interface OwnField {
  ok: boolean;
  present: boolean;
  value: unknown;
}

function hasOnlyArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) continue;
    }
    return false;
  }
  return true;
}

function hasDenseArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  let count = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key) {
        count += 1;
        continue;
      }
    }
    return false;
  }
  return count === length;
}

function readOwnField(record: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined) return { ok: true, present: false, value: undefined };
    if (!('value' in descriptor)) return { ok: false, present: true, value: undefined };
    return { ok: true, present: true, value: descriptor.value };
  } catch {
    return { ok: false, present: true, value: undefined };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function unreadableNodeTrace(path: string, detail: string): TraceEntry {
  return {
    ruleId: 'limits.unreadable-node',
    severity: 'critical',
    action: 'block',
    nodePath: path,
    message: `node at ${path} is unreadable (${detail})`,
  };
}

/**
 * A present catalog entry must satisfy the CatalogEntry contract (plain object
 * with an own data propsSchema object); otherwise `"Text" in catalog` or an
 * own `undefined`/primitive entry would silently whitelist a component.
 */
function isCatalogEntry(value: unknown): boolean {
  if (!isPlainRecord(value)) return false;
  const schemaRead = readOwnField(value, 'propsSchema');
  if (!schemaRead.ok || !schemaRead.present) return false;
  return isPlainRecord(schemaRead.value);
}

export function checkWhitelist(root: IRNode, catalog: Catalog): TraceEntry[] {
  const violations: TraceEntry[] = [];
  const onPath = new Set<IRNode>();
  const stack: Frame[] = [{ kind: 'enter', node: root, path: '<root>' }];

  while (stack.length > 0) {
    const frame = stack.pop()!;
    if (frame.kind === 'exit') {
      onPath.delete(frame.node);
      continue;
    }
    const { node, path } = frame;
    if (node === null || typeof node !== 'object') {
      violations.push(unreadableNodeTrace(path, 'node must be an object'));
      continue;
    }
    if (onPath.has(node)) {
      violations.push({
        ruleId: 'limits.tree-cycle',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `slot cycle detected at ${path}; recursive IR is not allowed`,
      });
      continue;
    }
    const typeRead = readOwnField(node, 'type');
    if (!typeRead.ok || !typeRead.present || typeof typeRead.value !== 'string') {
      violations.push(unreadableNodeTrace(path, 'invalid component type descriptor'));
      continue;
    }
    const slotsRead = readOwnField(node, 'slots');
    if (
      !slotsRead.ok ||
      !slotsRead.present ||
      !isPlainRecord(slotsRead.value)
    ) {
      violations.push(unreadableNodeTrace(path, 'unreadable slots descriptor'));
      continue;
    }
    onPath.add(node);
    stack.push({ kind: 'exit', node, path });
    const componentType = typeRead.value;
    const entryRead = readOwnField(catalog as object, componentType);
    if (!entryRead.ok) {
      violations.push({
        ruleId: 'whitelist.unreadable-catalog',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `catalog entry "${componentType}" is unreadable (accessor, revoked or invalid descriptor)`,
      });
    } else if (!entryRead.present) {
      violations.push({
        ruleId: 'whitelist.unknown-component',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `component type "${componentType}" is not in the catalog whitelist`,
      });
    } else if (!isCatalogEntry(entryRead.value)) {
      violations.push({
        ruleId: 'whitelist.unreadable-catalog',
        severity: 'critical',
        action: 'block',
        nodePath: path,
        message: `catalog entry "${componentType}" is unreadable (invalid entry: expected an object with own propsSchema)`,
      });
    }

    const slots = slotsRead.value;
    let slotNames: (string | symbol)[];
    try {
      slotNames = Reflect.ownKeys(slots);
    } catch {
      violations.push(unreadableNodeTrace(path, 'unreadable slot names'));
      continue;
    }
    for (const slotName of slotNames) {
      if (typeof slotName !== 'string') {
        violations.push(
          unreadableNodeTrace(`${path}/slots.${String(slotName)}`, 'slot name must be a string (symbol keys are not allowed)'),
        );
        continue;
      }
      const slotRead = readOwnField(slots, slotName);
      if (!slotRead.ok || !slotRead.present) {
        violations.push(unreadableNodeTrace(`${path}/slots.${slotName}`, 'unreadable slot descriptor'));
        continue;
      }
      const children = slotRead.value;
      let isArray = false;
      try {
        isArray = Array.isArray(children);
      } catch {
        isArray = false;
      }
      if (!isArray) {
        violations.push(unreadableNodeTrace(`${path}/slots.${slotName}`, 'slot value must be an array'));
        continue;
      }
      const lengthRead = readOwnField(children as object, 'length');
      if (
        !lengthRead.ok ||
        !lengthRead.present ||
        typeof lengthRead.value !== 'number' ||
        !Number.isSafeInteger(lengthRead.value) ||
        lengthRead.value < 0
      ) {
        violations.push(unreadableNodeTrace(`${path}/slots.${slotName}`, 'invalid slot length descriptor'));
        continue;
      }
      if (!hasOnlyArrayIndexes(children as object, lengthRead.value)) {
        violations.push(unreadableNodeTrace(`${path}/slots.${slotName}`, 'slot children carry extra properties'));
        continue;
      }
      if (!hasDenseArrayIndexes(children as object, lengthRead.value)) {
        violations.push(unreadableNodeTrace(`${path}/slots.${slotName}`, 'slot children must not be sparse'));
        continue;
      }
      for (let i = lengthRead.value - 1; i >= 0; i--) {
        const childPath = `${path}/slots.${slotName}[${i}]`;
        const childRead = readOwnField(children as object, String(i));
        if (!childRead.ok || !childRead.present) {
          violations.push(unreadableNodeTrace(childPath, 'unreadable child descriptor'));
          break;
        }
        stack.push({ kind: 'enter', node: childRead.value as IRNode, path: childPath });
      }
    }
  }

  return violations;
}
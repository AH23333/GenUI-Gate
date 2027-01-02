import type { Catalog } from '@genui/gate';

export interface CatalogModuleMeta {
  sourceLabel: string;
  mapName: string;
}

function commentText(value: string): string {
  return value.replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]+/g, ' ');
}

function readOwnDataDescriptor(value: unknown, key: string, label: string): { value: unknown } {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(value as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor as { value: unknown };
}

function snapshotJsonValue(value: unknown, label: string, stack: Set<object>): unknown {
  if (value === null) return null;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`${label} must be a finite number`);
    return value;
  }
  if (typeof value !== 'object') throw new RangeError(`${label} must be a JSON value`);
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`${label} must be an own data value`);
  }
  const target = value as object;
  if (!isArray) {
    let proto: object | null;
    try {
      proto = Object.getPrototypeOf(target);
    } catch {
      throw new RangeError(`${label} must be an own data value`);
    }
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError(`${label} must be a JSON object`);
    }
  }
  if (stack.has(target)) throw new RangeError(`${label} must be acyclic`);
  stack.add(target);
  try {
    if (isArray) {
      const length = readOwnDataDescriptor(value, 'length', label).value;
      if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
        throw new RangeError(`${label}.length must be a non-negative integer`);
      }
      let keys: (string | symbol)[];
      try {
        keys = Reflect.ownKeys(target);
      } catch {
        throw new RangeError(`${label} keys must be readable`);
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
        throw new RangeError(`${label} must not carry extra properties`);
      }
      // Reject sparse arrays before the indexed loop: a Proxy can advertise a
      // huge length with no index keys and fake every descriptor on demand,
      // turning snapshotting into length-times descriptor reads and output.
      if (indexCount !== length) {
        throw new RangeError(`${label} must not be sparse`);
      }
      const out: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const item = readOwnDataDescriptor(value, String(index), label).value;
        out.push(snapshotJsonValue(item, `${label}[${index}]`, stack));
      }
      return out;
    }
    let ownKeys: (string | symbol)[];
    try {
      ownKeys = Reflect.ownKeys(target);
    } catch {
      throw new RangeError(`${label} keys must be readable`);
    }
    // The array branch already rejects extra symbol properties; object values
    // must fail closed on symbol own keys too instead of silently dropping them
    // from the rendered manifest.
    for (const key of ownKeys) {
      if (typeof key !== 'string') {
        throw new RangeError(`${label} must not carry extra properties`);
      }
    }
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys as string[]) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value as object, key);
      } catch {
        throw new RangeError(`${label} keys must be readable`);
      }
      if (descriptor === undefined) {
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      if (!('value' in descriptor)) {
        if (!descriptor.enumerable) continue;
        throw new RangeError(`${label}.${key} must be an own data property`);
      }
      entries.push({ key, value: descriptor.value });
    }
    const out: Record<string, unknown> = {};
    for (const entry of entries) {
      const { key } = entry;
      // defineProperty, not assignment: an own "__proto__" key (legal JSON from a
      // catalog file) would otherwise hit the inherited setter and vanish from
      // the rendered manifest instead of round-tripping as a component id.
      Object.defineProperty(out, key, {
        value: snapshotJsonValue(entry.value, `${label}.${key}`, stack),
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    stack.delete(target);
  }
}

function snapshotCatalog(catalog: Catalog): Catalog {
  return snapshotJsonValue(catalog, 'catalog', new Set<object>()) as Catalog;
}

function snapshotMeta(meta: CatalogModuleMeta): CatalogModuleMeta {
  if (meta === null || typeof meta !== 'object') {
    throw new RangeError('catalog meta must be an object');
  }
  let isArrayMeta = false;
  try {
    isArrayMeta = Array.isArray(meta);
  } catch {
    throw new RangeError('catalog meta must be an object');
  }
  if (isArrayMeta) throw new RangeError('catalog meta must be an object');
  let metaProto: object | null;
  try {
    metaProto = Object.getPrototypeOf(meta);
  } catch {
    throw new RangeError('catalog meta must be an object');
  }
  if (metaProto !== Object.prototype && metaProto !== null) {
    throw new RangeError('catalog meta must be a plain object');
  }
  let metaKeys: (string | symbol)[];
  try {
    metaKeys = Reflect.ownKeys(meta);
  } catch {
    throw new RangeError('catalog meta must be an object');
  }
  for (const key of metaKeys) {
    // An extra misspelled meta key used to be silently dropped from the header;
    // an array carrying both fields also slipped past the descriptor reads.
    if (typeof key !== 'string' || (key !== 'sourceLabel' && key !== 'mapName')) {
      throw new RangeError(
        `catalog meta has unknown key "${String(key)}" (known: sourceLabel, mapName)`,
      );
    }
  }
  const sourceLabel = readOwnDataDescriptor(meta, 'sourceLabel', 'catalog meta').value;
  if (typeof sourceLabel !== 'string' || sourceLabel.trim() === '') {
    throw new RangeError('catalog meta.sourceLabel must be a non-empty string');
  }
  const mapName = readOwnDataDescriptor(meta, 'mapName', 'catalog meta').value;
  if (typeof mapName !== 'string' || mapName.trim() === '') {
    throw new RangeError('catalog meta.mapName must be a non-empty string');
  }
  return { sourceLabel, mapName };
}

export function renderCatalogModule(catalog: Catalog, meta: CatalogModuleMeta): string {
  const safeMeta = snapshotMeta(meta);
  const catalogJson = JSON.stringify(snapshotCatalog(catalog), null, 2);
  const lines = [
    '// Generated by genui-catalog — DO NOT EDIT.',
    `// Source: ${commentText(safeMeta.sourceLabel)} (map: ${commentText(safeMeta.mapName)})`,
    "import type { Catalog } from '@genui/gate';",
    '',
    'export const genuiCatalog: Catalog = JSON.parse(' + JSON.stringify(catalogJson) + ') as Catalog;',
    '',
  ];
  return lines.join('\n');
}

export function renderCatalogJson(catalog: Catalog): string {
  return `${JSON.stringify(snapshotCatalog(catalog), null, 2)}\n`;
}

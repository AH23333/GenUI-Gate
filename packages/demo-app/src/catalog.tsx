import type { ReactElement, ReactNode } from 'react';
import type { CatalogComponentProps, ComponentCatalog } from '@genui/gate-react';

function snapshotCatalogPropKeys(props: CatalogComponentProps): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    const proto = Object.getPrototypeOf(props as object);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('demo-catalog: props must be a plain object with own data properties');
    }
    keys = Reflect.ownKeys(props as object);
  } catch {
    throw new RangeError('demo-catalog: props must be an object with own data properties');
  }
  const knownKeys = ['node', 'children'] as const;
  const listed = new Set<string>();
  for (const key of keys) {
    // Existing catalog contract ignores non-string keys, but a misspelled
    // string prop ("childern", "extra") must not silently drop children.
    if (typeof key !== 'string') continue;
    if (!(knownKeys as readonly string[]).includes(key)) {
      throw new RangeError(
        `demo-catalog: props has unknown key "${key}" (known: ${knownKeys.join(', ')})`,
      );
    }
    listed.add(key);
  }
  return listed;
}

function snapshotCatalogProps(props: CatalogComponentProps): { readonly node: unknown; readonly children: ReactNode } {
  if (props === null || typeof props !== 'object') {
    throw new RangeError('demo-catalog: props must be an object with own data properties');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(props);
  } catch {
    throw new RangeError('demo-catalog: props must be an object with own data properties');
  }
  if (isArray) {
    throw new RangeError('demo-catalog: props must be an object with own data properties');
  }
  const listedPropKeys = snapshotCatalogPropKeys(props);
  const readProp = (key: string, required: boolean): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(props, key);
    } catch {
      throw new RangeError(`demo-catalog: props.${key} must be an own data property`);
    }
    if (descriptor === undefined) {
      if (required || listedPropKeys.has(key)) {
        throw new RangeError(`demo-catalog: props.${key} must be an own data property`);
      }
      return undefined;
    }
    if (!('value' in descriptor)) {
      throw new RangeError(`demo-catalog: props.${key} must be an own data property`);
    }
    return descriptor.value;
  };
  return { node: readProp('node', true), children: readProp('children', false) as ReactNode };
}

function Column(rawProps: CatalogComponentProps): ReactElement {
  const { node, children } = snapshotCatalogProps(rawProps);
  return (
    <div data-ir-id={readNodeId(node)} className="demo-column">
      {children}
    </div>
  );
}

function Row(rawProps: CatalogComponentProps): ReactElement {
  const { node, children } = snapshotCatalogProps(rawProps);
  return (
    <div data-ir-id={readNodeId(node)} className="demo-row">
      {children}
    </div>
  );
}

function Card(rawProps: CatalogComponentProps): ReactElement {
  const { node, children } = snapshotCatalogProps(rawProps);
  return (
    <div data-ir-id={readNodeId(node)} className="demo-card">
      {children}
    </div>
  );
}

function readOwnData(record: unknown, key: string): unknown {
  if (record === null || typeof record !== 'object') return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return undefined;
    return descriptor.value;
  } catch {
    return undefined;
  }
}

function readNodeId(node: unknown): string | undefined {
  const raw = readOwnData(node, 'id');
  return typeof raw === 'string' ? raw : undefined;
}
function Text(rawProps: CatalogComponentProps): ReactElement {
  const { node } = snapshotCatalogProps(rawProps);
  const raw = readOwnData(readOwnData(node, 'props'), 'text');
  const text = typeof raw === 'string' ? raw : '';
  return (
    <span data-ir-id={readNodeId(node)} className="demo-text">
      {text}
    </span>
  );
}

/** demo 渲染目录：basic catalog 的 Column / Row / Card / Text 映射为简单样式元素 */
export const demoCatalog: ComponentCatalog = {
  Column,
  Row,
  Card,
  Text,
};

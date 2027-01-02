import { createContext, useContext } from 'react';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { IRNode } from '@genui/ir';

/** catalog 组件契约：收到 IR 节点 + 已渲染的槽位内容（槽位键插入序、槽内文档序） */
export interface CatalogComponentProps {
  readonly node: IRNode;
  readonly children?: ReactNode;
}

export type ComponentCatalog = Readonly<Record<string, ComponentType<CatalogComponentProps>>>;

/**
 * 渲染器跳过原因（v2 §14 catalog/renderer 行审计信号）：
 * - catalog-missing：节点形状合法但组件不在 catalog（宿主配置缺口，gate whitelist 才是合法性权威）
 * - invalid-node：节点不是可渲染的 IR 形状（renderer 行「非 RenderSource 的渲染源」fail-closed 拒绝）
 */
export type IrSkipReason = 'catalog-missing' | 'invalid-node';

export interface IrViewProps {
  readonly node: IRNode;
  readonly catalog: ComponentCatalog;
  /**
   * 渲染器审计回调（v2 §14 拒绝计数/审计事件）：子树被跳过时上报。
   * render 期同步调用（每次渲染都会重放），仅作诊断记录，不应触发状态更新。
   */
  readonly onSkip?: (reason: IrSkipReason, node: unknown) => void;
}

export interface IrNodesViewProps {
  readonly nodes: readonly IRNode[];
}

interface IrContextValue {
  readonly catalog: ComponentCatalog;
  readonly onSkip?: (reason: IrSkipReason, node: unknown) => void;
  readonly ancestors: ReadonlySet<IRNode>;
}

const EMPTY_ANCESTORS: ReadonlySet<IRNode> = new Set();
const IrContext = createContext<IrContextValue | null>(null);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    // revoked Proxy 等 hostile 值按非 IR 形状 fail-closed（invalid-node）。
    return false;
  }
}

interface IrNodeShape {
  readonly id: string;
  readonly type: string;
  readonly props: Record<string, unknown>;
  readonly slots: Record<string, unknown>;
}

function readOwnData(record: object, key: string): { readonly ok: boolean; readonly value: unknown } {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key);
    if (descriptor === undefined || !('value' in descriptor)) return { ok: false, value: undefined };
    return { ok: true, value: descriptor.value };
  } catch {
    return { ok: false, value: undefined };
  }
}

const REACT_COMPONENT_OBJECT_TAGS = new Set<symbol>([
  Symbol.for('react.memo'),
  Symbol.for('react.forward_ref'),
  Symbol.for('react.lazy'),
]);

/** True only for React's own object-form component types (memo/forwardRef/lazy), never arbitrary symbols or elements. */
export function isTaggedReactComponent(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const tag = readOwnData(value as object, '$$typeof');
  return tag.ok && typeof tag.value === 'symbol' && REACT_COMPONENT_OBJECT_TAGS.has(tag.value);
}

function readCatalogComponent(
  catalog: unknown,
  type: string,
): ComponentType<CatalogComponentProps> | undefined {
  if (typeof catalog !== 'object' || catalog === null) return undefined;
  const read = readOwnData(catalog, type);
  if (!read.ok) return undefined;
  const value = read.value;
  // A string entry would be rendered by React as a host DOM tag ('div' → a real
  // <div>); numbers/booleans/null crash createElement. Only functions and the
  // $$typeof-tagged component objects (memo/forwardRef/lazy) are components.
  if (typeof value === 'function') return value as ComponentType<CatalogComponentProps>;
  if (isTaggedReactComponent(value)) return value as ComponentType<CatalogComponentProps>;
  return undefined;
}

function readRenderableShape(node: unknown): IrNodeShape | null {
  if (!isPlainObject(node)) return null;
  const id = readOwnData(node, 'id');
  const type = readOwnData(node, 'type');
  const props = readOwnData(node, 'props');
  const slots = readOwnData(node, 'slots');
  if (!id.ok || !type.ok || !props.ok || !slots.ok) return null;
  if (typeof type.value !== 'string' || type.value.trim() === '') return null;
  if (
    typeof id.value !== 'string' ||
    (id.value.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(id.value))
  ) {
    return null;
  }
  if (!isPlainObject(props.value) || !isPlainObject(slots.value)) return null;
  return { id: id.value, type: type.value, props: props.value, slots: slots.value };
}

function readArrayDescriptor(value: unknown): { readonly ok: boolean; readonly length: number } {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return { ok: false, length: 0 };
  }
  if (!isArray) return { ok: false, length: 0 };
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'length');
    const length =
      descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
    if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) {
      return { ok: false, length: 0 };
    }
    let keys: (string | symbol)[];
    try {
      keys = Reflect.ownKeys(value as object);
    } catch {
      return { ok: false, length: 0 };
    }
    let indexCount = 0;
    for (const key of keys) {
      if (key === 'length') continue;
      if (typeof key !== 'string') return { ok: false, length: 0 };
      const index = Number(key);
      if (!(Number.isSafeInteger(index) && index >= 0 && index < length && String(index) === key)) {
        return { ok: false, length: 0 };
      }
      indexCount += 1;
    }
    // Reject sparse arrays / proxies advertising a huge length with few index
    // keys before scanning one descriptor per index.
    if (indexCount !== length) return { ok: false, length: 0 };
    return { ok: true, length };
  } catch {
    return { ok: false, length: 0 };
  }
}

function collectSlotNodes(slots: Record<string, unknown>): IRNode[] | null {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(slots);
  } catch {
    return null;
  }
  const names: string[] = [];
  for (const key of keys) {
    if (typeof key !== 'string') return null;
    names.push(key);
  }
  const out: IRNode[] = [];
  for (const name of names) {
    const group = readOwnData(slots, name);
    if (!group.ok) return null;
    let isArray: boolean;
    try {
      isArray = Array.isArray(group.value);
    } catch {
      return null;
    }
    if (!isArray) return null;
    const arrayInfo = readArrayDescriptor(group.value);
    if (!arrayInfo.ok) return null;
    for (let i = 0; i < arrayInfo.length; i++) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(group.value as object, String(i));
      } catch {
        return null;
      }
      if (descriptor === undefined) return null;
      if (!('value' in descriptor)) return null;
      out.push(descriptor.value as IRNode);
    }
  }
  return out;
}

function snapshotIrViewPropKeys(props: unknown, knownKeys: readonly string[]): ReadonlySet<string> {
  if (props === null || typeof props !== 'object') {
    throw new RangeError('ir-view: props must be an object with own data properties');
  }
  let propsIsArray: boolean;
  try {
    propsIsArray = Array.isArray(props);
  } catch {
    throw new RangeError('ir-view: props must be an object with own data properties');
  }
  if (propsIsArray) throw new RangeError('ir-view: props must be an object with own data properties');
  let keys: (string | symbol)[];
  try {
    const proto = Object.getPrototypeOf(props);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('ir-view: props must be an object with own data properties');
    }
    keys = Reflect.ownKeys(props);
  } catch {
    throw new RangeError('ir-view: props must be an object with own data properties');
  }
  const listedKeys = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !knownKeys.includes(key)) {
      throw new RangeError(
        `ir-view: props has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
      );
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

function readIrViewProp(props: object, key: string, listedKeys: ReadonlySet<string>): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(props, key);
  } catch {
    throw new RangeError(`ir-view: props.${key} must be an own data property`);
  }
  if (descriptor === undefined) {
    if (listedKeys.has(key)) {
      throw new RangeError(`ir-view: props.${key} must be an own data property`);
    }
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`ir-view: props.${key} must be an own data property`);
  }
  return descriptor.value;
}

/** IR′ → React 渲染入口（v2 §6.3：渲染器只消费 Gate 产物） */
export function IrView(rawProps: IrViewProps): ReactElement {
  const listedKeys = snapshotIrViewPropKeys(rawProps, ['node', 'catalog', 'onSkip']);
  const node = readIrViewProp(rawProps as object, 'node', listedKeys) as IRNode;
  const catalog = readIrViewProp(rawProps as object, 'catalog', listedKeys) as ComponentCatalog;
  const onSkipRaw = readIrViewProp(rawProps as object, 'onSkip', listedKeys);
  if (onSkipRaw !== undefined && typeof onSkipRaw !== 'function') {
    throw new RangeError('ir-view: props.onSkip must be an own data function');
  }
  const onSkip = onSkipRaw as IrViewProps['onSkip'];
  return (
    <IrContext.Provider value={{ catalog, onSkip, ancestors: EMPTY_ANCESTORS }}>
      <IrNodeView node={node} />
    </IrContext.Provider>
  );
}

/** 槽位子树渲染（catalog 组件内可用它渲染具名槽位，catalog 经上下文透传） */
export function IrNodesView(rawProps: IrNodesViewProps): ReactElement {
  const listedKeys = snapshotIrViewPropKeys(rawProps, ['nodes']);
  const nodes = readIrViewProp(rawProps as object, 'nodes', listedKeys) as readonly IRNode[];
  const ctx = useContext(IrContext);
  const skipInvalid = (): ReactElement => {
    ctx?.onSkip?.('invalid-node', nodes);
    return <></>;
  };
  let isArray: boolean;
  try {
    isArray = Array.isArray(nodes);
  } catch {
    return skipInvalid();
  }
  if (!isArray) return skipInvalid();
  const arrayInfo = readArrayDescriptor(nodes);
  if (!arrayInfo.ok) return skipInvalid();
  const list: IRNode[] = [];
  for (let i = 0; i < arrayInfo.length; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(nodes, String(i));
    } catch {
      return skipInvalid();
    }
    if (descriptor === undefined) return skipInvalid();
    if (!('value' in descriptor)) return skipInvalid();
    list.push(descriptor.value as IRNode);
  }
  return (
    <>
      {list.map((node, index) => (
        // A2UI 共享组件经 adapter 展开为同一 id 的多份 IRNode，同一父节点的多个
        // 槽位被合并进一个数组渲染；key 追加槽位内下标避免 React 重复 key 冲突。
        <IrNodeView
          key={`${readRenderableShape(node)?.id ?? 'skipped'}-${index}`}
          node={node}
        />
      ))}
    </>
  );
}

function IrNodeView({ node }: { readonly node: IRNode }): ReactNode {
  const ctx = useContext(IrContext);
  const shape = readRenderableShape(node);
  // fail-closed（renderer 行）：非 IR 形状的渲染源拒绝渲染，跳过子树不崩溃
  if (shape === null) {
    ctx?.onSkip?.('invalid-node', node);
    return null;
  }
  const ancestors = ctx?.ancestors ?? EMPTY_ANCESTORS;
  if (ancestors.has(node)) {
    // Cyclic slot graphs would recurse forever (heap exhaustion in React), so
    // an ancestor reappearing on the active path is rejected like a bad node.
    ctx?.onSkip?.('invalid-node', node);
    return null;
  }
  // Structural validity is independent of host catalog wiring: malformed slots
  // must be reported as invalid-node, never mislabeled as catalog-missing.
  const slotNodes = collectSlotNodes(shape.slots);
  if (slotNodes === null) {
    ctx?.onSkip?.('invalid-node', node);
    return null;
  }
  // KAN-069：自有属性查找——原型链类型名（'__proto__'/'constructor'/'toString'）必须落入
  // catalog-missing 跳过，不得把 Object.prototype 成员当组件渲染（崩溃或垃圾输出）。
  const catalog = ctx?.catalog;
  const Component = readCatalogComponent(catalog, shape.type);
  // fail-closed（catalog 行）：gate whitelist 是组件合法性权威；catalog 缺失 = 宿主配置缺口 → 跳过子树不崩溃（v2 §14）
  if (Component === undefined) {
    ctx?.onSkip?.('catalog-missing', node);
    return null;
  }
  const children = slotNodes.length > 0 ? <IrNodesView nodes={slotNodes} /> : undefined;
  const nextAncestors = new Set(ancestors);
  nextAncestors.add(node);
  return (
    <IrContext.Provider
      value={{ catalog: catalog as ComponentCatalog, onSkip: ctx?.onSkip, ancestors: nextAncestors }}
    >
      <Component node={node}>
        {children}
      </Component>
    </IrContext.Provider>
  );
}

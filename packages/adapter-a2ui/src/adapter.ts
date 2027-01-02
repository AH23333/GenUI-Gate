import type { BindingRef, IRNode, JsonObject, JsonValue } from '@genui/ir';
import { MAX_JSON_DEPTH } from '@genui/ir';
import { pointerSet, PointerError } from './pointer';
import { parseA2UISpec } from './parse';
import type {
  AdapterIssue,
  AdapterResult,
  A2UIMessage,
  SurfaceSnapshot,
} from './types';

type RawComponent = Record<string, unknown>;

interface SurfaceState {
  surfaceId: string;
  catalogId?: string;
  versions: string[];
  components: Map<string, RawComponent>;
  dataModel: Record<string, unknown>;
  deleted: boolean;
}

const BINDING_SCAN_BUDGET = 100_000;

/**
 * buildTree 展开节点数硬顶。共享子树按 child/children 引用重复展开：最坏工作量随
 * 共享层数指数增长（等价 XML billion-laughs——~1.4KB 输入即可展开 2^24 节点打爆
 * Node 堆，输入大小上限不约束展开工作量）。超顶 fail-closed：记
 * expansion-budget-exceeded issue 并返回 null IR（audit 侧按 blocked 处理）。
 * 100k = 53 官方语料最大树（~500 节点）的 200 倍、gate 默认 maxNodes（2000）的 50 倍。
 */
export const TREE_EXPANSION_BUDGET = 100_000;

const PROPS_EXCLUDED = new Set(['id', 'component', 'child', 'children']);

function hasDenseArrayIndexes(value: object, length: number): boolean {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value);
  } catch {
    return false;
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key !== 'string') return false;
    const index = Number(key);
    if (
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= length ||
      String(index) !== key
    ) {
      return false;
    }
    indexCount += 1;
  }
  return indexCount === length;
}

function clone(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const length = readOwnData(value, 'length');
    if (
      typeof length !== 'number' ||
      !Number.isSafeInteger(length) ||
      length < 0 ||
      !hasDenseArrayIndexes(value, length)
    ) {
      return [];
    }
    const items: JsonValue[] = [];
    for (let i = 0; i < length; i++) {
      items.push(clone(readOwnData(value, String(i)) as JsonValue));
    }
    return items;
  }
  const record = value as Record<string, JsonValue>;
  const copy: Record<string, JsonValue> = {};
  for (const key of Object.keys(record)) {
    const field = readOwnData(record, key);
    if (field === undefined) continue;
    Object.defineProperty(copy, key, {
      value: clone(field as JsonValue),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return copy;
}

type JsonSnapshotResult = { ok: true; value: JsonValue } | { ok: false };

function snapshotJsonValue(value: unknown): JsonSnapshotResult {
  return snapshotJsonValueAt(value, 0, new Set<object>());
}

function snapshotJsonValueAt(value: unknown, depth: number, active: Set<object>): JsonSnapshotResult {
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
        const child = snapshotJsonValueAt(descriptor.value, depth + 1, active);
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
    // Read every validated own data field from this single ownKeys view so a
    // stateful Proxy cannot hide a key, hidden data fields are not dropped on
    // snapshot, and hidden accessors (e.g. toJSON helpers) are never invoked.
    const entries: { key: string; value: unknown }[] = [];
    for (const key of ownKeys as string[]) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(value, key);
      } catch {
        return { ok: false };
      }
      if (descriptor === undefined) return { ok: false };
      if (!('value' in descriptor)) {
        if (!descriptor.enumerable) continue;
        return { ok: false };
      }
      entries.push({ key, value: descriptor.value });
    }
    const out: Record<string, JsonValue> = {};
    for (const entry of entries) {
      const child = snapshotJsonValueAt(entry.value, depth + 1, active);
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

function toJsonObject(snapshot: JsonSnapshotResult): JsonObject | null {
  if (!snapshot.ok) return null;
  const value = snapshot.value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as JsonObject;
}

function collectBindings(value: unknown, source: string, out: BindingRef[]): void {
  let budget = BINDING_SCAN_BUDGET;
  const stack: unknown[] = [value];
  while (stack.length > 0 && budget > 0) {
    const current = stack.pop();
    budget -= 1;
    if (current === null) continue;
    if (typeof current !== 'object') continue;
    if (Array.isArray(current)) {
      for (let i = current.length - 1; i >= 0; i--) {
        stack.push(current[i]);
      }
      continue;
    }
    const record = current as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 1 && keys[0] === '@path' && typeof record['@path'] === 'string') {
      out.push({ source, path: record['@path'] });
      continue;
    }
    for (let i = keys.length - 1; i >= 0; i--) {
      stack.push(record[keys[i]!]);
    }
  }
}

function buildProps(raw: RawComponent): JsonObject {
  const props: JsonObject = {};
  for (const key of Object.keys(raw)) {
    if (PROPS_EXCLUDED.has(key)) continue;
    const value = raw[key];
    if (value === undefined) continue;
    // defineProperty：component 自带的 "__proto__" 键（JSON.parse 产出的自有 JSON 键）
    // 若走赋值会触发 Object.prototype 的 __proto__ setter——prop 丢失且 props 原型被换，
    // 策略检查读到原型链上的幻影 prop（PIT-009 同类）。
    Object.defineProperty(props, key, {
      value: clone(value as JsonValue),
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return props;
}

interface EnterTask {
  kind: 'enter';
  raw: RawComponent;
  parent: IRNode | null;
  slotName?: string;
  slotIndex?: number;
}

interface ExitTask {
  kind: 'exit';
  id: string;
  node: IRNode;
}

type Task = EnterTask | ExitTask;

function buildTree(
  components: Map<string, RawComponent>,
  surfaceId: string,
  issues: AdapterIssue[],
): IRNode | null {
  const rootRaw = components.get('root');
  if (rootRaw === undefined) {
    issues.push({
      code: 'missing-root',
      message: 'surface has no component with id "root"',
      surfaceId,
    });
    return null;
  }

  const tasks: Task[] = [{ kind: 'enter', raw: rootRaw, parent: null }];
  const onPath = new Set<string>();
  let rootNode: IRNode | null = null;
  let expanded = 0;

  while (tasks.length > 0) {
    const task = tasks.pop()!;
    if (task.kind === 'exit') {
      onPath.delete(task.id);
      compactSlots(task.node);
      continue;
    }
    expanded += 1;
    if (expanded > TREE_EXPANSION_BUDGET) {
      issues.push({
        code: 'expansion-budget-exceeded',
        message: `surface tree expands to more than ${TREE_EXPANSION_BUDGET} nodes (shared child references); surface blocked`,
        surfaceId,
      });
      return null;
    }
    const { raw, parent, slotName, slotIndex } = task;
    const id = raw['id'] as string;
    if (onPath.has(id)) {
      issues.push({
        code: 'child-cycle',
        message: `component "${id}" participates in a reference cycle`,
        surfaceId,
        componentId: id,
      });
      continue;
    }
    onPath.add(id);

    const type = typeof raw['component'] === 'string' ? raw['component'] : '';
    const props = buildProps(raw);
    const childrenRaw = raw['children'];
    if (
      typeof childrenRaw === 'object' &&
      childrenRaw !== null &&
      !Array.isArray(childrenRaw)
    ) {
      props['children'] = clone(childrenRaw as JsonValue);
    }
    const node: IRNode = { id, type, props, slots: {} };
    const bindings = collectNodeBindings(node, raw, surfaceId);
    if (bindings.length > 0) node.bindings = bindings;

    if (parent === null) {
      rootNode = node;
    } else {
      parent.slots[slotName!]![slotIndex!] = node;
    }

    tasks.push({ kind: 'exit', id, node });

    const pending: EnterTask[] = [];
    collectChildRefs(raw, surfaceId, node, issues, pending, components);
    for (let i = pending.length - 1; i >= 0; i--) {
      tasks.push(pending[i]!);
    }
  }

  return rootNode;
}

function compactSlots(node: IRNode): void {
  for (const slotName of Object.keys(node.slots)) {
    const slot = node.slots[slotName]!;
    let write = 0;
    for (let read = 0; read < slot.length; read++) {
      const child = slot[read];
      if (child !== null && child !== undefined) {
        slot[write] = child;
        write += 1;
      }
    }
    slot.length = write;
  }
}

function collectNodeBindings(node: IRNode, raw: RawComponent, surfaceId: string): BindingRef[] {
  const bindings: BindingRef[] = [];
  collectBindings(node.props, surfaceId, bindings);
  const children = raw['children'];
  if (typeof children === 'object' && children !== null && !Array.isArray(children)) {
    const template = children as Record<string, unknown>;
    const path = template['path'];
    if (typeof path === 'string') {
      bindings.push({ source: surfaceId, path });
    }
  }
  return bindings;
}

function collectChildRefs(
  raw: RawComponent,
  surfaceId: string,
  node: IRNode,
  issues: AdapterIssue[],
  pending: EnterTask[],
  components: Map<string, RawComponent>,
): void {
  const childRef = raw['child'];
  if (childRef !== undefined) {
    if (typeof childRef !== 'string') {
      issues.push({
        code: 'invalid-child-ref',
        message: '"child" is not a component id string',
        surfaceId,
        componentId: node.id,
      });
    } else {
      node.slots['child'] = [null as unknown as IRNode];
      pushChild(childRef, node, 'child', 0, surfaceId, issues, pending, components);
    }
  }

  const children = raw['children'];
  if (children === undefined) return;
  if (typeof children === 'object' && children !== null && !Array.isArray(children)) {
    return;
  }
  if (!Array.isArray(children)) {
    issues.push({
      code: 'invalid-child-ref',
      message: '"children" is neither an array of ids nor a template object',
      surfaceId,
      componentId: node.id,
    });
    return;
  }
  node.slots['children'] = [];
  for (let i = 0; i < children.length; i++) {
    const ref = children[i];
    if (typeof ref !== 'string') {
      issues.push({
        code: 'invalid-child-ref',
        message: `"children[${i}]" is not a component id string`,
        surfaceId,
        componentId: node.id,
      });
      continue;
    }
    const slotIndex = node.slots['children'].length;
    node.slots['children'].push(null as unknown as IRNode);
    pushChild(ref, node, 'children', slotIndex, surfaceId, issues, pending, components);
  }
}

function pushChild(
  ref: string,
  parent: IRNode,
  slotName: string,
  slotIndex: number,
  surfaceId: string,
  issues: AdapterIssue[],
  pending: EnterTask[],
  components: Map<string, RawComponent>,
): void {
  const childRaw = components.get(ref);
  if (childRaw === undefined) {
    issues.push({
      code: 'dangling-child-ref',
      message: `child reference "${ref}" does not match any component`,
      surfaceId,
      componentId: ref,
    });
    return;
  }
  pending.push({ kind: 'enter', raw: childRaw, parent, slotName, slotIndex });
}

/**
 * Incremental A2UI → IR translation session. Feed it parsed messages;
 * take a deterministic snapshot at any point. `reset()` + replay is the
 * resync path (v2 §5.2): a fresh createSurface stream rebuilds every surface.
 */
function readOwnData(object: object, key: string): unknown {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(object, key);
    return descriptor !== undefined && 'value' in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}

function isBlankId(value: string): boolean {
  return value.trim() === '' && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

function snapshotPayload(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null) return null;
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  if (isArray) return null;
  let names: (string | symbol)[];
  try {
    names = Reflect.ownKeys(value);
  } catch {
    return null;
  }
  const copy = Object.create(null) as Record<string, unknown>;
  for (const key of names) {
    if (typeof key !== 'string') return null;
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, key);
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor)) return null;
    Object.defineProperty(copy, key, {
      value: descriptor.value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return copy;
}

function snapshotArrayData(value: unknown): unknown[] | null {
  let isArray: boolean;
  try {
    isArray = Array.isArray(value);
  } catch {
    return null;
  }
  if (!isArray) return null;
  let lengthDescriptor: PropertyDescriptor | undefined;
  try {
    lengthDescriptor = Object.getOwnPropertyDescriptor(value as object, 'length');
  } catch {
    return null;
  }
  if (
    lengthDescriptor === undefined ||
    !('value' in lengthDescriptor) ||
    typeof lengthDescriptor.value !== 'number' ||
    !Number.isSafeInteger(lengthDescriptor.value) ||
    lengthDescriptor.value < 0
  ) {
    return null;
  }
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(value as object);
  } catch {
    return null;
  }
  let indexCount = 0;
  for (const key of keys) {
    if (key === 'length') continue;
    if (typeof key === 'string') {
      const index = Number(key);
      if (Number.isSafeInteger(index) && index >= 0 && index < lengthDescriptor.value && String(index) === key) {
        indexCount += 1;
        continue;
      }
    }
    return null;
  }
  // Reject sparse arrays / proxies advertising a huge length before reading
  // one descriptor per index and applying synthetic messages.
  if (indexCount !== lengthDescriptor.value) return null;
  const items: unknown[] = [];
  for (let i = 0; i < lengthDescriptor.value; i++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(value as object, String(i));
    } catch {
      return null;
    }
    if (descriptor === undefined || !('value' in descriptor)) return null;
    items.push(descriptor.value);
  }
  return items;
}

export class A2UISession {
  private readonly surfaces = new Map<string, SurfaceState>();
  private readonly issues: AdapterIssue[] = [];

  apply(message: A2UIMessage): void {
    let messageIsArray: boolean;
    try {
      messageIsArray = Array.isArray(message);
    } catch {
      messageIsArray = true;
    }
    if (typeof message !== 'object' || message === null || messageIsArray) {
      this.issues.push({
        code: 'invalid-message-payload',
        message: 'message is not a JSON object',
      });
      return;
    }
    let messageKeys: (string | symbol)[];
    try {
      // Match parseA2UISpec: every own key counts, including hidden/non-enumerable ones.
      messageKeys = Reflect.ownKeys(message);
    } catch {
      this.issues.push({
        code: 'invalid-message-payload',
        message: 'message keys are not readable',
      });
      return;
    }
    for (const key of messageKeys) {
      // A misspelled envelope key (versoin) used to be dropped silently;
      // parseA2UISpec already flags it as unexpected-envelope-key.
      if (
        typeof key !== 'string' ||
        (key !== 'kind' && key !== 'payload' && key !== 'version' && key !== 'messageIndex')
      ) {
        this.issues.push({
          code: 'unexpected-envelope-key',
          message: `message carries unexpected key "${String(key)}"`,
        });
        return;
      }
    }
    // Snapshot every listed envelope field from the same ownKeys view. A
    // stateful Proxy can list version/messageIndex in ownKeys and then hide
    // their descriptors; falling back to undefined silently dropped the
    // recorded protocol version and diagnostic message index.
    const envelope = new Map<string, unknown>();
    for (const key of messageKeys as string[]) {
      let descriptor: PropertyDescriptor | undefined;
      try {
        descriptor = Object.getOwnPropertyDescriptor(message, key);
      } catch {
        this.issues.push({
          code: 'invalid-message-payload',
          message: `message.${key} could not be read safely`,
        });
        return;
      }
      if (descriptor === undefined || !('value' in descriptor)) {
        this.issues.push({
          code: 'invalid-message-payload',
          message: `message.${key} must be an own data property`,
        });
        return;
      }
      envelope.set(key, descriptor.value);
    }
    const kind = envelope.get('kind');
    const rawPayload = envelope.get('payload');
    const knownKind =
      kind === 'createSurface' ||
      kind === 'updateComponents' ||
      kind === 'updateDataModel' ||
      kind === 'deleteSurface' ||
      kind === 'callRendererFunction' ||
      kind === 'agentFunctionResponse';
    if (!knownKind) {
      this.issues.push(
        typeof kind === 'string' && kind.length > 0
          ? { code: 'unknown-message-kind', message: `unknown message kind "${kind}"` }
          : { code: 'invalid-message-payload', message: 'message.kind is missing or not a string' },
      );
      return;
    }
    const payloadSnapshot = snapshotPayload(rawPayload);
    if (payloadSnapshot === null) {
      this.issues.push({
        code: 'invalid-message-payload',
        message: `"${kind}" payload is not a JSON object`,
      });
      return;
    }
    const payload: unknown = payloadSnapshot;
    const version = envelope.get('version');
    const messageIndex = envelope.get('messageIndex');
    const safeMessageIndex =
      typeof messageIndex === 'number' && Number.isSafeInteger(messageIndex) && messageIndex >= 0
        ? messageIndex
        : undefined;
    const safeMessage: A2UIMessage = {
      kind: kind as A2UIMessage['kind'],
      payload: payload as Record<string, unknown>,
      ...(typeof version === 'string' ? { version } : {}),
      ...(safeMessageIndex !== undefined ? { messageIndex: safeMessageIndex } : {}),
    };
    try {
      switch (kind) {
        case 'createSurface':
          this.applyCreateSurface(safeMessage);
          break;
        case 'updateComponents':
          this.applyUpdateComponents(safeMessage);
          break;
        case 'updateDataModel':
          this.applyUpdateDataModel(safeMessage);
          break;
        case 'deleteSurface':
          this.applyDeleteSurface(safeMessage);
          break;
        case 'callRendererFunction':
        case 'agentFunctionResponse':
          this.recordVersion(safeMessage);
          break;
      }
    } catch {
      // A stateful/revoked proxy can pass one descriptor walk and fail on a
      // later clone. Keep the adapter boundary total and make the frame
      // observable as invalid instead of leaking a host exception.
      this.issues.push({
        code: 'invalid-message-payload',
        message: `"${kind}" payload could not be applied safely`,
      });
    }
  }

  applyAll(messages: A2UIMessage[]): void {
    const items = snapshotArrayData(messages);
    if (items === null) {
      this.issues.push({
        code: 'invalid-message-payload',
        message: 'messages is not an array',
      });
      return;
    }
    for (const message of items) this.apply(message as A2UIMessage);
  }

  reset(): void {
    this.surfaces.clear();
    this.issues.length = 0;
  }

  snapshot(): AdapterResult {
    const surfaces: SurfaceSnapshot[] = [];
    const treeIssues: AdapterIssue[] = [];
    for (const state of this.surfaces.values()) {
      const ir = buildTree(state.components, state.surfaceId, treeIssues);
      surfaces.push({
        surfaceId: state.surfaceId,
        ...(state.catalogId !== undefined ? { catalogId: state.catalogId } : {}),
        versions: [...state.versions],
        dataModel: clone(state.dataModel as JsonValue) as Record<string, unknown>,
        ir,
        deleted: state.deleted,
        componentCount: state.components.size,
      });
    }
    return { surfaces, issues: [...this.issues.map((issue) => ({ ...issue })), ...treeIssues] };
  }

  private recordVersion(message: A2UIMessage): void {
    if (message.version === undefined) return;
    const surfaceId = message.payload['surfaceId'];
    if (typeof surfaceId !== 'string') return;
    const state = this.surfaces.get(surfaceId);
    if (state === undefined) return;
    if (!state.versions.includes(message.version)) state.versions.push(message.version);
  }

  private applyCreateSurface(message: A2UIMessage): void {
    const payload = message.payload;
    const surfaceId = payload['surfaceId'];
    if (typeof surfaceId !== 'string' || surfaceId === '' || isBlankId(surfaceId)) {
      this.pushIssue(message, {
        code: 'invalid-surface-id',
        message: '"createSurface.surfaceId" is missing or not a non-empty string',
      });
      return;
    }
    const existing = this.surfaces.get(surfaceId);
    if (existing !== undefined && !existing.deleted) {
      this.pushIssue(message, {
        code: 'surface-already-exists',
        message: `surface "${surfaceId}" already exists`,
        surfaceId,
      });
      return;
    }
    const dataModelRaw = payload['dataModel'];
    let dataModel: Record<string, unknown> = {};
    if (dataModelRaw !== undefined) {
      const parsed = toJsonObject(snapshotJsonValue(dataModelRaw));
      if (parsed === null) {
        this.pushIssue(message, {
          code: 'invalid-data-model',
          message: '"createSurface.dataModel" is not a JSON object',
          surfaceId,
        });
      } else {
        dataModel = parsed;
      }
    }
    const catalogId = payload['catalogId'];
    const state: SurfaceState = {
      surfaceId,
      components: new Map(),
      dataModel,
      versions: [],
      deleted: false,
      ...(typeof catalogId === 'string' ? { catalogId } : {}),
    };
    if (message.version !== undefined) state.versions.push(message.version);

    const components = payload['components'];
    if (components !== undefined) {
      this.upsertComponents(state, components, message);
    }
    this.surfaces.set(surfaceId, state);
  }

  private applyUpdateComponents(message: A2UIMessage): void {
    const payload = message.payload;
    const surfaceId = payload['surfaceId'];
    const state = this.lookupSurface(surfaceId, message);
    if (state === undefined) return;
    this.upsertComponents(state, payload['components'], message);
    this.recordVersion(message);
  }

  private applyUpdateDataModel(message: A2UIMessage): void {
    const payload = message.payload;
    const surfaceId = payload['surfaceId'];
    const state = this.lookupSurface(surfaceId, message);
    if (state === undefined) return;
    const path = payload['path'];
    let pointer = '';
    if (path !== undefined) {
      if (typeof path !== 'string' || (path !== '' && !path.startsWith('/'))) {
        this.pushIssue(message, {
          code: 'invalid-data-model',
          message: '"updateDataModel.path" is not a JSON pointer',
          surfaceId: state.surfaceId,
        });
        return;
      }
      pointer = path;
    }
    if (!Object.hasOwn(payload, 'value')) {
      this.pushIssue(message, {
        code: 'invalid-data-model',
        message: '"updateDataModel.value" is missing',
        surfaceId: state.surfaceId,
      });
      return;
    }
    const value = payload['value'];
    const valueSnapshot = snapshotJsonValue(value);
    if (!valueSnapshot.ok) {
      this.pushIssue(message, {
        code: 'invalid-data-model',
        message: '"updateDataModel.value" is not a plain JSON value',
        surfaceId: state.surfaceId,
      });
      return;
    }
    try {
      if (pointer === '' || pointer === '/') {
        const root = toJsonObject(valueSnapshot);
        if (root === null) {
          this.pushIssue(message, {
            code: 'invalid-data-model',
            message: 'whole-model update value is not a JSON object',
            surfaceId: state.surfaceId,
          });
          return;
        }
        state.dataModel = root as Record<string, unknown>;
        this.recordVersion(message);
        return;
      }
      const nextDataModel = clone(state.dataModel as JsonValue) as Record<string, unknown>;
      pointerSet(nextDataModel, pointer, valueSnapshot.value);
      state.dataModel = nextDataModel;
      this.recordVersion(message);
    } catch (error) {
      if (error instanceof PointerError) {
        this.pushIssue(message, {
          code: 'invalid-data-model',
          message: `data model update failed: ${error.message}`,
          surfaceId: state.surfaceId,
        });
        return;
      }
      throw error;
    }
  }

  private applyDeleteSurface(message: A2UIMessage): void {
    const payload = message.payload;
    const surfaceId = payload['surfaceId'];
    const state = this.lookupSurface(surfaceId, message);
    if (state === undefined) return;
    state.deleted = true;
    this.recordVersion(message);
  }

  private lookupSurface(surfaceId: unknown, message: A2UIMessage): SurfaceState | undefined {
    if (typeof surfaceId !== 'string' || surfaceId === '' || isBlankId(surfaceId)) {
      this.pushIssue(message, {
        code: 'invalid-surface-id',
        message: `"${message.kind}.surfaceId" is missing or not a non-empty string`,
      });
      return undefined;
    }
    const state = this.surfaces.get(surfaceId);
    if (state === undefined || state.deleted) {
      this.pushIssue(message, {
        code: 'unknown-surface',
        message: `surface "${surfaceId}" does not exist`,
        surfaceId,
      });
      return undefined;
    }
    return state;
  }

  private upsertComponents(state: SurfaceState, raw: unknown, message: A2UIMessage): void {
    const rawItems = snapshotArrayData(raw);
    if (rawItems === null || rawItems.length === 0) {
      this.pushIssue(message, {
        code: 'invalid-components',
        message: '"components" is missing or not a non-empty array',
        surfaceId: state.surfaceId,
      });
      return;
    }
    const seen = new Set<string>();
    const updates: Array<readonly [string, RawComponent]> = [];
    const pendingIssues: AdapterIssue[] = [];
    for (const entry of rawItems) {
      if (typeof entry !== 'object' || entry === null) {
        pendingIssues.push({
          code: 'invalid-components',
          message: 'components entry is not a JSON object',
          surfaceId: state.surfaceId,
        });
        continue;
      }
      let entryIsArray: boolean;
      try {
        entryIsArray = Array.isArray(entry);
      } catch {
        entryIsArray = true;
      }
      if (entryIsArray) {
        pendingIssues.push({
          code: 'invalid-components',
          message: 'components entry is not a JSON object',
          surfaceId: state.surfaceId,
        });
        continue;
      }
      const component = toJsonObject(snapshotJsonValue(entry)) as RawComponent | null;
      if (component === null) {
        pendingIssues.push({
          code: 'invalid-components',
          message:
            'components entry is not plain JSON (cycle, non-JSON value, or depth over 256)',
          surfaceId: state.surfaceId,
        });
        continue;
      }
      const id = readOwnData(component, 'id');
      if (typeof id !== 'string' || id === '' || isBlankId(id)) {
        pendingIssues.push({
          code: 'missing-component-id',
          message: 'component is missing a non-empty string "id"',
          surfaceId: state.surfaceId,
        });
        continue;
      }
      const componentType = readOwnData(component, 'component');
      if (typeof componentType !== 'string' || componentType.trim() === '') {
        pendingIssues.push({
          code: 'missing-component-type',
          message: `component "${id}" is missing a non-empty string "component" type`,
          surfaceId: state.surfaceId,
          componentId: id,
        });
        continue;
      }
      if (seen.has(id)) {
        pendingIssues.push({
          code: 'duplicate-component-id',
          message: `component id "${id}" appears more than once in one update, last definition wins`,
          surfaceId: state.surfaceId,
          componentId: id,
        });
      }
      seen.add(id);
      updates.push([id, component]);
    }
    for (const issue of pendingIssues) this.pushIssue(message, issue);
    for (const [id, component] of updates) state.components.set(id, component);
  }

  private pushIssue(message: A2UIMessage, issue: AdapterIssue): void {
    const messageIndex = message.messageIndex;
    this.issues.push({
      ...issue,
      ...(messageIndex !== undefined ? { messageIndex } : {}),
    });
  }
}

/**
 * One-shot translation: A2UI spec text (JSONL, message array, example
 * wrapper, or single message) → IR snapshots + issues.
 */
export function adaptA2UI(input: string): AdapterResult {
  const parsed = parseA2UISpec(input);
  const session = new A2UISession();
  session.applyAll(parsed.messages);
  const result = session.snapshot();
  return {
    surfaces: result.surfaces,
    issues: [...parsed.issues, ...result.issues],
  };
}

/** One-shot translation over already-parsed messages. */
export function adaptA2UIMessages(messages: A2UIMessage[]): AdapterResult {
  const session = new A2UISession();
  session.applyAll(messages);
  return session.snapshot();
}

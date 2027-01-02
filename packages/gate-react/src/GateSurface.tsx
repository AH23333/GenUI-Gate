import { useSyncExternalStore } from 'react';
import type { ComponentType, ReactElement, ReactNode } from 'react';
import type { VerdictAction } from '@genui/gate';
import type { IRNode } from '@genui/ir';
import type { DeniedState, SurfaceController } from './controller';
import { IrView, isTaggedReactComponent } from './IrView';
import type { ComponentCatalog, IrSkipReason } from './IrView';
import { PendingBoundary } from './PendingBoundary';

/** fallback 契约（v2 §14）：block / gate 异常 / 用户锁定时的降级渲染 */
export interface FallbackProps {
  readonly zone: string;
  readonly denied: DeniedState;
}

/** 确认条契约：staged 预览之上的可交互操作（渲染于 PendingBoundary 之外） */
export interface ConfirmBarProps {
  readonly zone: string;
  readonly verdict: VerdictAction;
  readonly onConfirm: () => void;
  readonly onAbort: () => void;
}

export interface GateSurfaceProps {
  /** 控制器（结构化契约：GateSurfaceController 或宿主桥接对象，1.11 demo app 起） */
  readonly controller: SurfaceController;
  readonly catalog: ComponentCatalog;
  /** 降级渲染组件（默认 role="status" 提示条） */
  readonly fallback?: ComponentType<FallbackProps>;
  /** 确认条组件（默认 Apply/Discard） */
  readonly confirmBar?: ComponentType<ConfirmBarProps>;
  /** 空态（无 applied / staged / denied） */
  readonly empty?: ReactNode;
  /** pending 标注文案，透传 PendingBoundary */
  readonly pendingBadge?: string;
  /** 渲染器审计回调（v2 §14 catalog/renderer 行），透传 IrView（render 期调用，仅诊断记录） */
  readonly onSkip?: (reason: IrSkipReason, node: unknown) => void;
}

export function DefaultFallback({ denied }: FallbackProps): ReactElement {
  return (
    <div role="status" data-genui-fallback="" data-genui-denied-reason={denied.reason}>
      {denied.message}
    </div>
  );
}

export function DefaultConfirmBar({ verdict, onConfirm, onAbort }: ConfirmBarProps): ReactElement {
  return (
    <div data-genui-confirm-bar="" data-genui-verdict={verdict}>
      <button type="button" data-genui-confirm="" onClick={onConfirm}>Apply</button>
      <button type="button" data-genui-abort="" onClick={onAbort}>Discard</button>
    </div>
  );
}

function readOwnDataField(target: unknown, key: string, label: string): unknown {
  if (target === null || typeof target !== 'object') {
    throw new RangeError(`${label} must be an own data object`);
  }
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(target as object, key);
  } catch {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  if (descriptor === undefined || !('value' in descriptor)) {
    throw new RangeError(`${label}.${key} must be an own data property`);
  }
  return descriptor.value;
}

function readOptionalProp(props: object, key: string, listedKeys: ReadonlySet<string>): unknown {
  let descriptor: PropertyDescriptor | undefined;
  try {
    descriptor = Object.getOwnPropertyDescriptor(props, key);
  } catch {
    throw new RangeError(`gate-surface: props.${key} must be an own data property`);
  }
  if (descriptor === undefined) {
    if (listedKeys.has(key)) {
      throw new RangeError(`gate-surface: props.${key} must be an own data property`);
    }
    return undefined;
  }
  if (!('value' in descriptor)) {
    throw new RangeError(`gate-surface: props.${key} must be an own data property`);
  }
  return descriptor.value;
}

function snapshotSurfacePropKeys(props: object): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    const proto = Object.getPrototypeOf(props);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('gate-surface: props must be an object with own data properties');
    }
    keys = Reflect.ownKeys(props);
  } catch {
    throw new RangeError('gate-surface: props must be an object with own data properties');
  }
  const knownKeys = ['controller', 'catalog', 'fallback', 'confirmBar', 'empty', 'pendingBadge', 'onSkip'] as const;
  const listedKeys = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !(knownKeys as readonly string[]).includes(key)) {
      throw new RangeError(
        `gate-surface: props has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
      );
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

interface SafeGateSurfaceProps {
  readonly controller: SurfaceController;
  readonly catalog: ComponentCatalog;
  readonly fallback: ComponentType<FallbackProps>;
  readonly confirmBar: ComponentType<ConfirmBarProps>;
  readonly empty: ReactNode;
  readonly pendingBadge: string | undefined;
  readonly onSkip: ((reason: IrSkipReason, node: unknown) => void) | undefined;
}

function isComponentType(value: unknown): boolean {
  return typeof value === 'function' || isTaggedReactComponent(value);
}

function snapshotSurfaceProps(props: GateSurfaceProps): SafeGateSurfaceProps {
  if (props === null || typeof props !== 'object') {
    throw new RangeError('gate-surface: props must be an object with own data properties');
  }
  let propsIsArray = false;
  try {
    propsIsArray = Array.isArray(props);
  } catch {
    throw new RangeError('gate-surface: props must be an object with own data properties');
  }
  if (propsIsArray) {
    throw new RangeError('gate-surface: props must be an object with own data properties');
  }
  const listedKeys = snapshotSurfacePropKeys(props);
  const controller = readOwnDataField(props, 'controller', 'gate-surface: props');
  const catalog = readOwnDataField(props, 'catalog', 'gate-surface: props');
  const fallback = readOptionalProp(props, 'fallback', listedKeys);
  const confirmBar = readOptionalProp(props, 'confirmBar', listedKeys);
  const empty = readOptionalProp(props, 'empty', listedKeys);
  const pendingBadge = readOptionalProp(props, 'pendingBadge', listedKeys);
  const onSkip = readOptionalProp(props, 'onSkip', listedKeys);
  if (fallback !== undefined && !isComponentType(fallback)) {
    throw new RangeError('gate-surface: props.fallback must be a component when provided');
  }
  if (confirmBar !== undefined && !isComponentType(confirmBar)) {
    throw new RangeError('gate-surface: props.confirmBar must be a component when provided');
  }
  if (pendingBadge !== undefined && typeof pendingBadge !== 'string') {
    throw new RangeError('gate-surface: props.pendingBadge must be an own data string');
  }
  if (pendingBadge !== undefined && pendingBadge.trim() === '') {
    throw new RangeError('gate-surface: props.pendingBadge must be a non-empty string when provided');
  }
  if (onSkip !== undefined && typeof onSkip !== 'function') {
    throw new RangeError('gate-surface: props.onSkip must be a function when provided');
  }
  return {
    controller: controller as SurfaceController,
    catalog: catalog as ComponentCatalog,
    fallback: (fallback === undefined ? DefaultFallback : fallback) as ComponentType<FallbackProps>,
    confirmBar: (confirmBar === undefined ? DefaultConfirmBar : confirmBar) as ComponentType<ConfirmBarProps>,
    empty: empty === undefined ? null : (empty as ReactNode),
    pendingBadge: pendingBadge as string | undefined,
    onSkip: onSkip as ((reason: IrSkipReason, node: unknown) => void) | undefined,
  };
}

function lookupControllerMethod(
  controller: object,
  name: string,
): (...args: unknown[]) => unknown {
  let current: object | null = controller;
  for (let depth = 0; current !== null && depth < 64; depth++) {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(current, name);
    } catch {
      throw new RangeError(`gate-surface: controller.${name} must be an own data method`);
    }
    if (descriptor !== undefined) {
      if (!('value' in descriptor) || typeof descriptor.value !== 'function') {
        throw new RangeError(`gate-surface: controller.${name} must be an own data method`);
      }
      return descriptor.value as (...args: unknown[]) => unknown;
    }
    try {
      current = Object.getPrototypeOf(current);
    } catch {
      throw new RangeError(`gate-surface: controller.${name} must be an own data method`);
    }
  }
  throw new RangeError(`gate-surface: controller.${name} must be an own data method`);
}

const controllerSnapshotCache = new WeakMap<object, SurfaceController>();

function snapshotSurfaceController(controller: unknown): SurfaceController {
  if (controller === null || typeof controller !== 'object') {
    throw new RangeError('gate-surface: controller must be an object with own data methods');
  }
  const cached = controllerSnapshotCache.get(controller as object);
  if (cached !== undefined) return cached;
  const subscribe = lookupControllerMethod(controller, 'subscribe');
  const getSnapshot = lookupControllerMethod(controller, 'getSnapshot');
  const confirm = lookupControllerMethod(controller, 'confirm');
  const abortPreview = lookupControllerMethod(controller, 'abortPreview');
  const snapshot: SurfaceController = {
    subscribe: (listener: () => void) => {
      const cleanup = subscribe.call(controller, listener);
      if (typeof cleanup !== 'function') {
        throw new RangeError('gate-surface: controller.subscribe must return an unsubscribe function');
      }
      return cleanup as () => void;
    },
    getSnapshot: () => getSnapshot.call(controller) as ReturnType<SurfaceController['getSnapshot']>,
    confirm: () => confirm.call(controller) as ReturnType<SurfaceController['confirm']>,
    abortPreview: () => abortPreview.call(controller) as ReturnType<SurfaceController['abortPreview']>,
  };
  controllerSnapshotCache.set(controller as object, snapshot);
  return snapshot;
}

interface SurfaceViewState {
  readonly zone: string;
  readonly applied: { readonly irPrime: IRNode } | null;
  readonly staged: { readonly verdict: VerdictAction; readonly irPrime: IRNode } | null;
  readonly denied: DeniedState | null;
}

function readNullableStateObject(value: unknown, label: string): Record<string, unknown> | null {
  if (value === null) return null;
  if (typeof value !== 'object') {
    throw new RangeError(`gate-surface: ${label} must be an own data object or null`);
  }
  let isArray = false;
  try {
    isArray = Array.isArray(value);
  } catch {
    throw new RangeError(`gate-surface: ${label} must be an own data object or null`);
  }
  if (isArray) {
    throw new RangeError(`gate-surface: ${label} must be an own data object or null`);
  }
  let proto: object | null;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    throw new RangeError(`gate-surface: ${label} must be an own data object or null`);
  }
  if (proto !== Object.prototype && proto !== null) {
    throw new RangeError(`gate-surface: ${label} must be an own data object or null`);
  }
  return value as Record<string, unknown>;
}

const VERDICT_ACTIONS: readonly string[] = ['pass', 'transform', 'requireApproval', 'block'];
const DENIED_REASONS: readonly string[] = ['blocked', 'user-lock', 'gate-error'];
const SURFACE_STATE_KEYS = [
  'zone',
  'applied',
  'staged',
  'denied',
  'locked',
  'queueFrames',
  'resyncRequired',
] as const;
const DENIED_STATE_KEYS = ['reason', 'message'] as const;
const STAGED_PROPOSAL_KEYS = [
  'id',
  'zone',
  'seq',
  'irPrime',
  'irPrimeHash',
  'verdict',
  'trace',
  'arbitration',
  'confirmation',
  'diff',
] as const;
const COMMITTED_PROPOSAL_KEYS = [
  ...STAGED_PROPOSAL_KEYS,
  'committedSeq',
  'focusHint',
  'inflightCount',
] as const;

function assertKnownStateKeys(
  record: object,
  allowed: readonly string[],
  label: string,
): void {
  let keys: (string | symbol)[];
  try {
    keys = Reflect.ownKeys(record);
  } catch {
    throw new RangeError(`gate-surface: ${label} keys are not readable`);
  }
  for (const key of keys) {
    if (typeof key !== 'string' || !allowed.includes(key)) {
      throw new RangeError(
        `gate-surface: ${label} has unknown key "${String(key)}" (known: ${allowed.join(', ')})`,
      );
    }
  }
}

function snapshotSurfaceState(raw: unknown): SurfaceViewState {
  if (raw === null || typeof raw !== 'object') {
    throw new RangeError('gate-surface: snapshot must be an object with own data fields');
  }
  let rawIsArray = false;
  try {
    rawIsArray = Array.isArray(raw);
  } catch {
    throw new RangeError('gate-surface: snapshot must be an object with own data fields');
  }
  if (rawIsArray) {
    throw new RangeError('gate-surface: snapshot must be an object with own data fields');
  }
  let rawProto: object | null;
  try {
    rawProto = Object.getPrototypeOf(raw);
  } catch {
    throw new RangeError('gate-surface: snapshot must be an object with own data fields');
  }
  if (rawProto !== Object.prototype && rawProto !== null) {
    throw new RangeError('gate-surface: snapshot must be an object with own data fields');
  }
  assertKnownStateKeys(raw as object, SURFACE_STATE_KEYS, 'snapshot');
  const zone = readOwnDataField(raw, 'zone', 'gate-surface: snapshot');
  if (typeof zone !== 'string') {
    throw new RangeError('gate-surface: snapshot.zone must be an own data string');
  }
  if (zone.trim() === '' || zone.trim() === '*') {
    throw new RangeError('gate-surface: snapshot.zone must be a non-empty string and not "*"');
  }
  const appliedRaw = readNullableStateObject(
    readOwnDataField(raw, 'applied', 'gate-surface: snapshot'),
    'snapshot.applied',
  );
  const stagedRaw = readNullableStateObject(
    readOwnDataField(raw, 'staged', 'gate-surface: snapshot'),
    'snapshot.staged',
  );
  const deniedRaw = readNullableStateObject(
    readOwnDataField(raw, 'denied', 'gate-surface: snapshot'),
    'snapshot.denied',
  );
  const applied =
    appliedRaw === null
      ? null
      : (() => {
          const irPrime = readOwnDataField(appliedRaw, 'irPrime', 'gate-surface: snapshot.applied') as IRNode;
          assertKnownStateKeys(appliedRaw, COMMITTED_PROPOSAL_KEYS, 'snapshot.applied');
          return { irPrime };
        })();
  let staged: SurfaceViewState['staged'] = null;
  if (stagedRaw !== null) {
    const verdict = readOwnDataField(stagedRaw, 'verdict', 'gate-surface: snapshot.staged');
    if (typeof verdict !== 'string') {
      throw new RangeError('gate-surface: snapshot.staged.verdict must be an own data string');
    }
    if (!VERDICT_ACTIONS.includes(verdict)) {
      throw new RangeError('gate-surface: snapshot.staged.verdict must be a valid VerdictAction');
    }
    const irPrime = readOwnDataField(stagedRaw, 'irPrime', 'gate-surface: snapshot.staged') as IRNode;
    assertKnownStateKeys(stagedRaw, STAGED_PROPOSAL_KEYS, 'snapshot.staged');
    staged = {
      verdict: verdict as VerdictAction,
      irPrime,
    };
  }
  let denied: DeniedState | null = null;
  if (deniedRaw !== null) {
    assertKnownStateKeys(deniedRaw, DENIED_STATE_KEYS, 'snapshot.denied');
    const reason = readOwnDataField(deniedRaw, 'reason', 'gate-surface: snapshot.denied');
    const message = readOwnDataField(deniedRaw, 'message', 'gate-surface: snapshot.denied');
    if (typeof reason !== 'string' || typeof message !== 'string') {
      throw new RangeError('gate-surface: snapshot.denied fields must be own data strings');
    }
    if (!DENIED_REASONS.includes(reason)) {
      throw new RangeError('gate-surface: snapshot.denied.reason must be blocked, user-lock, or gate-error');
    }
    denied = { reason: reason as DeniedState['reason'], message };
  }
  const locked = readOwnDataField(raw, 'locked', 'gate-surface: snapshot');
  if (typeof locked !== 'boolean') {
    throw new RangeError('gate-surface: snapshot.locked must be an own data boolean');
  }
  const queueFrames = readOwnDataField(raw, 'queueFrames', 'gate-surface: snapshot');
  if (typeof queueFrames !== 'number' || !Number.isSafeInteger(queueFrames) || queueFrames < 0) {
    throw new RangeError('gate-surface: snapshot.queueFrames must be an own data non-negative integer');
  }
  const resyncRequired = readOwnDataField(raw, 'resyncRequired', 'gate-surface: snapshot');
  if (typeof resyncRequired !== 'boolean') {
    throw new RangeError('gate-surface: snapshot.resyncRequired must be an own data boolean');
  }
  return { zone, applied, staged, denied };
}

/**
 * 单 zone 渲染面（v2 §5.2 + §14）：
 *
 * - applied：已提交内容，正常交互；
 * - staged：pending-inert 预览（PendingBoundary）+ 确认条——pending 子树内不存在可交互路径；
 * - denied：fallback 降级渲染；
 * - 三者可共存（流式语义：pending 子树与已提交内容并存）。
 */
export function GateSurface(rawProps: GateSurfaceProps): ReactElement {
  const props = snapshotSurfaceProps(rawProps);
  const controller = snapshotSurfaceController(props.controller);
  const rawState = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  const state = snapshotSurfaceState(rawState);
  const Fallback = props.fallback;
  const ConfirmBar = props.confirmBar;
  return (
    <div data-genui-surface="" data-genui-zone={state.zone}>
      {state.applied !== null ? <IrView node={state.applied.irPrime} catalog={props.catalog} onSkip={props.onSkip} /> : null}
      {state.staged !== null ? (
        <>
          <ConfirmBar
            zone={state.zone}
            verdict={state.staged.verdict}
            onConfirm={() => controller.confirm()}
            onAbort={() => controller.abortPreview()}
          />
          <PendingBoundary badge={props.pendingBadge}>
            <IrView node={state.staged.irPrime} catalog={props.catalog} onSkip={props.onSkip} />
          </PendingBoundary>
        </>
      ) : null}
      {state.denied !== null ? <Fallback zone={state.zone} denied={state.denied} /> : null}
      {state.applied === null && state.staged === null && state.denied === null ? props.empty : null}
    </div>
  );
}
import { useRef } from 'react';
import type { FocusEvent, ReactElement, ReactNode, SyntheticEvent } from 'react';

export interface PendingBoundaryProps {
  readonly children: ReactNode;
  /** 视觉标注文案（v2 §5.2「待审」标注）；默认 'Pending review'（公开物料英文，宿主可覆盖） */
  readonly badge?: string;
}

/** capture 段拦截：pending 子树内的 React 事件不抵达目标 handlers（零事件派发，且取消原生默认行为） */
function swallow(event: SyntheticEvent): void {
  event.preventDefault();
  event.stopPropagation();
}

// React 19 dispatches toggle/beforetoggle directly on the target and does not
// expose capture prop types yet; keep the same capture guard via a typed spread.
const toggleCaptureProps = {
  onToggleCapture: (event: SyntheticEvent): void => swallow(event),
  onBeforeToggleCapture: (event: SyntheticEvent): void => swallow(event),
  onCloseCapture: (event: SyntheticEvent): void => swallow(event),
  onCancelCapture: (event: SyntheticEvent): void => swallow(event),
  onResizeCapture: (event: SyntheticEvent): void => swallow(event),
};

/**
 * pending 帧强制 inert 容器（v2 §5.2 修订机制）：
 *
 * - `inert` 属性 + `pointer-events: none` + 「待审」标注——真实浏览器的完整强制；
 * - capture 段事件拦截 + 焦点同步弹出守卫——inert 行为缺失环境（jsdom）的确定性兜底：
 *   focus 落入 pending 子树时同步 blur，`document.activeElement` 不停留在 pending 子树；
 * - e2e 判定（v2 §5.2.3）：pending 期间 activeElement 不进入 pending 子树、零事件派发。
 */
function snapshotPendingPropKeys(props: object): ReadonlySet<string> {
  let keys: (string | symbol)[];
  try {
    const proto = Object.getPrototypeOf(props);
    if (proto !== Object.prototype && proto !== null) {
      throw new RangeError('pending-boundary: props must be an object with own data properties');
    }
    keys = Reflect.ownKeys(props);
  } catch {
    throw new RangeError('pending-boundary: props must be an object with own data properties');
  }
  const knownKeys = ['children', 'badge'] as const;
  const listedKeys = new Set<string>();
  for (const key of keys) {
    if (typeof key !== 'string' || !(knownKeys as readonly string[]).includes(key)) {
      throw new RangeError(
        `pending-boundary: props has unknown key "${String(key)}" (known: ${knownKeys.join(', ')})`,
      );
    }
    listedKeys.add(key);
  }
  return listedKeys;
}

function snapshotPendingProps(props: PendingBoundaryProps): { children: ReactNode; badge: string } {
  if (props === null || typeof props !== 'object') {
    throw new RangeError('pending-boundary: props must be an object with own data properties');
  }
  let isArray = false;
  try {
    isArray = Array.isArray(props);
  } catch {
    throw new RangeError('pending-boundary: props must be an object with own data properties');
  }
  if (isArray) {
    throw new RangeError('pending-boundary: props must be an object with own data properties');
  }
  const listedKeys = snapshotPendingPropKeys(props);
  const readProp = (key: string, required: boolean): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(props, key);
    } catch {
      throw new RangeError(`pending-boundary: props.${key} must be an own data property`);
    }
    if (descriptor === undefined) {
      // A stateful Proxy that lists a prop in ownKeys and then hides its
      // descriptor must fail loud instead of rendering empty children or
      // silently falling back to the default badge text.
      if (required || listedKeys.has(key)) {
        throw new RangeError(`pending-boundary: props.${key} must be an own data property`);
      }
      return undefined;
    }
    if (!('value' in descriptor)) {
      throw new RangeError(`pending-boundary: props.${key} must be an own data property`);
    }
    return descriptor.value;
  };
  const badge = readProp('badge', false);
  if (badge !== undefined && typeof badge !== 'string') {
    throw new RangeError('pending-boundary: props.badge must be an own data string');
  }
  if (typeof badge === 'string' && badge.trim() === '') {
    throw new RangeError('pending-boundary: props.badge must be a non-empty string when provided');
  }
  return {
    children: readProp('children', true) as ReactNode,
    badge: badge === undefined ? 'Pending review' : badge,
  };
}

export function PendingBoundary(rawProps: PendingBoundaryProps): ReactElement {
  const { children, badge } = snapshotPendingProps(rawProps);
  const containerRef = useRef<HTMLDivElement | null>(null);

  // focus 事件不可取消：拦截派发 + 同步把焦点弹出 pending 子树
  const guardFocus = (event: FocusEvent): void => {
    event.stopPropagation();
    const container = containerRef.current;
    if (container === null) return;
    const active = container.ownerDocument.activeElement;
    if (
      active !== null &&
      container.contains(active) &&
      typeof (active as { blur?: unknown }).blur === 'function'
    ) {
      (active as unknown as { blur(): void }).blur();
    }
  };

  return (
    <div
      ref={containerRef}
      data-genui-pending=""
      {...toggleCaptureProps}
      inert={true}
      style={{ pointerEvents: 'none' }}
      onClickCapture={swallow}
      onDoubleClickCapture={swallow}
      onAuxClickCapture={swallow}
      onMouseDownCapture={swallow}
      onMouseUpCapture={swallow}
      onMouseMoveCapture={swallow}
      onMouseOverCapture={swallow}
      onMouseOutCapture={swallow}
      onPointerDownCapture={swallow}
      onPointerUpCapture={swallow}
      onPointerMoveCapture={swallow}
      onPointerOverCapture={swallow}
      onPointerOutCapture={swallow}
      onPointerCancelCapture={swallow}
      onGotPointerCaptureCapture={swallow}
      onLostPointerCaptureCapture={swallow}
      onContextMenuCapture={swallow}
      onWheelCapture={swallow}
      onScrollCapture={swallow}
      onScrollEndCapture={swallow}
      onAnimationStartCapture={swallow}
      onAnimationEndCapture={swallow}
      onAnimationIterationCapture={swallow}
      onTransitionCancelCapture={swallow}
      onTransitionEndCapture={swallow}
      onTransitionRunCapture={swallow}
      onTransitionStartCapture={swallow}
      onLoadCapture={swallow}
      onErrorCapture={swallow}
      onAbortCapture={swallow}
      onCanPlayCapture={swallow}
      onCanPlayThroughCapture={swallow}
      onDurationChangeCapture={swallow}
      onEmptiedCapture={swallow}
      onEncryptedCapture={swallow}
      onEndedCapture={swallow}
      onLoadedDataCapture={swallow}
      onLoadedMetadataCapture={swallow}
      onLoadStartCapture={swallow}
      onPauseCapture={swallow}
      onPlayCapture={swallow}
      onPlayingCapture={swallow}
      onProgressCapture={swallow}
      onRateChangeCapture={swallow}
      onSeekedCapture={swallow}
      onSeekingCapture={swallow}
      onStalledCapture={swallow}
      onSuspendCapture={swallow}
      onTimeUpdateCapture={swallow}
      onVolumeChangeCapture={swallow}
      onWaitingCapture={swallow}
      onTouchStartCapture={swallow}
      onTouchEndCapture={swallow}
      onTouchMoveCapture={swallow}
      onTouchCancelCapture={swallow}
      onDragStartCapture={swallow}
      onDragCapture={swallow}
      onDragEndCapture={swallow}
      onDragEnterCapture={swallow}
      onDragExitCapture={swallow}
      onDragLeaveCapture={swallow}
      onDragOverCapture={swallow}
      onDropCapture={swallow}
      onKeyDownCapture={swallow}
      onKeyUpCapture={swallow}
      onKeyPressCapture={swallow}
      onBeforeInputCapture={swallow}
      onInputCapture={swallow}
      onChangeCapture={swallow}
      onSubmitCapture={swallow}
      onResetCapture={swallow}
      onInvalidCapture={swallow}
      onSelectCapture={swallow}
      onCopyCapture={swallow}
      onCutCapture={swallow}
      onPasteCapture={swallow}
      onCompositionStartCapture={swallow}
      onCompositionUpdateCapture={swallow}
      onCompositionEndCapture={swallow}
      onFocusCapture={guardFocus}
      onBlurCapture={swallow}
    >
      {children}
      <span data-genui-pending-badge="" aria-hidden="true">{badge}</span>
    </div>
  );
}

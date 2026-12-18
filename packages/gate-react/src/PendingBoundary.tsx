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

/**
 * pending 帧强制 inert 容器（v2 §5.2 修订机制）：
 *
 * - `inert` 属性 + `pointer-events: none` + 「待审」标注——真实浏览器的完整强制；
 * - capture 段事件拦截 + 焦点同步弹出守卫——inert 行为缺失环境（jsdom）的确定性兜底：
 *   focus 落入 pending 子树时同步 blur，`document.activeElement` 不停留在 pending 子树；
 * - e2e 判定（v2 §5.2.3）：pending 期间 activeElement 不进入 pending 子树、零事件派发。
 */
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
  const readProp = (key: string): unknown => {
    let descriptor: PropertyDescriptor | undefined;
    try {
      descriptor = Object.getOwnPropertyDescriptor(props, key);
    } catch {
      throw new RangeError(`pending-boundary: props.${key} must be an own data property`);
    }
    if (descriptor === undefined) return undefined;
    if (!('value' in descriptor)) {
      throw new RangeError(`pending-boundary: props.${key} must be an own data property`);
    }
    return descriptor.value;
  };
  const badge = readProp('badge');
  if (badge !== undefined && typeof badge !== 'string') {
    throw new RangeError('pending-boundary: props.badge must be an own data string');
  }
  return {
    children: readProp('children') as ReactNode,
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
      onContextMenuCapture={swallow}
      onWheelCapture={swallow}
      onScrollCapture={swallow}
      onTouchStartCapture={swallow}
      onTouchEndCapture={swallow}
      onTouchMoveCapture={swallow}
      onTouchCancelCapture={swallow}
      onDragStartCapture={swallow}
      onDragCapture={swallow}
      onDragEndCapture={swallow}
      onDragEnterCapture={swallow}
      onDragLeaveCapture={swallow}
      onDragOverCapture={swallow}
      onDropCapture={swallow}
      onKeyDownCapture={swallow}
      onKeyUpCapture={swallow}
      onKeyPressCapture={swallow}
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

// @vitest-environment jsdom
import { act } from 'react';
import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PendingBoundary } from '../src/PendingBoundary';

afterEach(cleanup);

// React 19：显式声明 act 测试环境（RTL 16 不再代设）
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function pendingWrapper(): HTMLDivElement {
  const wrapper = document.querySelector<HTMLDivElement>('[data-genui-pending]');
  if (wrapper === null) throw new Error('pending wrapper not found');
  return wrapper;
}

describe('pending 渲染态（v2 §5.2）', () => {
  it('渲染子树 + 默认「待审」标注（英文默认，KAN-014）', () => {
    render(
      <PendingBoundary>
        <p>content</p>
      </PendingBoundary>,
    );
    const wrapper = pendingWrapper();
    expect(wrapper.textContent).toContain('content');
    expect(wrapper.textContent).toContain('Pending review');
    const badge = wrapper.querySelector('[data-genui-pending-badge]');
    expect(badge?.getAttribute('aria-hidden')).toBe('true');
  });

  it('自定义标注文案（「待审」由宿主覆盖）', () => {
    render(
      <PendingBoundary badge="待审">
        <p>x</p>
      </PendingBoundary>,
    );
    expect(pendingWrapper().textContent).toContain('待审');
  });

  it('inert 属性 + pointer-events: none', () => {
    render(
      <PendingBoundary>
        <p>x</p>
      </PendingBoundary>,
    );
    const wrapper = pendingWrapper();
    expect(wrapper.hasAttribute('inert')).toBe(true);
    expect(wrapper.style.pointerEvents).toBe('none');
  });

  it('e2e 判定①（§5.2.3）：focus 不进入 pending 子树（activeElement 同步弹出）', () => {
    render(
      <PendingBoundary>
        <button type="button">Go</button>
      </PendingBoundary>,
    );
    const button = screen.getByRole('button');
    act(() => {
      button.focus();
    });
    expect(document.activeElement).toBe(document.body);
    expect(pendingWrapper().contains(document.activeElement)).toBe(false);
  });

  it('e2e 判定①（§5.2.3）：非 HTMLElement 的可聚焦 SVG 节点同样被弹出焦点', () => {
    render(
      <PendingBoundary>
        <svg>
          <a href="#" tabIndex={0}>
            link
          </a>
        </svg>
      </PendingBoundary>,
    );
    const link: SVGElement = pendingWrapper().querySelector('svg a') as unknown as SVGElement;
    expect(link).toBeInstanceOf(SVGElement);
    expect(link).not.toBeInstanceOf(HTMLElement);
    act(() => {
      link.focus();
    });
    expect(document.activeElement).not.toBe(link);
    expect(pendingWrapper().contains(document.activeElement)).toBe(false);
  });

  it('e2e 判定②（§5.2.3）：零事件派发（click/keydown/focus handlers 均不触发）', () => {
    const clickSpy = vi.fn();
    const keySpy = vi.fn();
    const focusSpy = vi.fn();
    render(
      <PendingBoundary>
        <button type="button" onClick={clickSpy} onKeyDown={keySpy} onFocus={focusSpy}>
          Go
        </button>
      </PendingBoundary>,
    );
    const button = screen.getByRole('button');
    fireEvent.click(button);
    fireEvent.keyDown(button, { key: 'Enter' });
    act(() => {
      button.focus();
    });
    expect(clickSpy).not.toHaveBeenCalled();
    expect(keySpy).not.toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();
  });

  it('swallows pointer, touch, wheel, drag and context-menu events in the pending subtree', () => {
    const pointerSpy = vi.fn();
    const contextSpy = vi.fn();
    const wheelSpy = vi.fn();
    const touchSpy = vi.fn();
    const dragSpy = vi.fn();
    render(
      <PendingBoundary>
        <button
          type="button"
          onPointerDown={pointerSpy}
          onPointerUp={pointerSpy}
          onContextMenu={contextSpy}
          onWheel={wheelSpy}
          onTouchStart={touchSpy}
          onDragStart={dragSpy}
        >
          Go
        </button>
      </PendingBoundary>,
    );
    const button = screen.getByRole('button');
    fireEvent.pointerDown(button);
    fireEvent.pointerUp(button);
    fireEvent.contextMenu(button);
    fireEvent.wheel(button, { deltaY: 10 });
    fireEvent.touchStart(button);
    fireEvent.dragStart(button);
    expect(pointerSpy).not.toHaveBeenCalled();
    expect(contextSpy).not.toHaveBeenCalled();
    expect(wheelSpy).not.toHaveBeenCalled();
    expect(touchSpy).not.toHaveBeenCalled();
    expect(dragSpy).not.toHaveBeenCalled();
  });

  it('swallows blur, key-press, auxclick, selection, clipboard, composition, scroll, form and hover events', () => {
    const spies = {
      blur: vi.fn(),
      keyPress: vi.fn(),
      auxClick: vi.fn(),
      select: vi.fn(),
      copy: vi.fn(),
      cut: vi.fn(),
      paste: vi.fn(),
      composition: vi.fn(),
      scroll: vi.fn(),
      mouseOver: vi.fn(),
      mouseOut: vi.fn(),
      mouseEnter: vi.fn(),
      mouseLeave: vi.fn(),
      pointerEnter: vi.fn(),
      pointerLeave: vi.fn(),
      reset: vi.fn(),
      invalid: vi.fn(),
    };
    render(
      <PendingBoundary>
        <form data-testid="pending-form" onReset={spies.reset}>
          <input
            onBlur={spies.blur}
            onKeyPress={spies.keyPress}
            onAuxClick={spies.auxClick}
            onSelect={spies.select}
            onCopy={spies.copy}
            onCut={spies.cut}
            onPaste={spies.paste}
            onCompositionStart={spies.composition}
            onScroll={spies.scroll}
            onMouseOver={spies.mouseOver}
            onMouseOut={spies.mouseOut}
            onMouseEnter={spies.mouseEnter}
            onMouseLeave={spies.mouseLeave}
            onPointerEnter={spies.pointerEnter}
            onPointerLeave={spies.pointerLeave}
            onInvalid={spies.invalid}
          />
        </form>
      </PendingBoundary>,
    );
    const input = screen.getByRole('textbox');
    const form = screen.getByTestId('pending-form');
    fireEvent.blur(input);
    fireEvent.keyPress(input, { key: 'Enter' });
    fireEvent(input, new MouseEvent('auxclick', { bubbles: true, cancelable: true }));
    fireEvent.select(input);
    fireEvent.copy(input);
    fireEvent.cut(input);
    fireEvent.paste(input);
    fireEvent.compositionStart(input);
    fireEvent.scroll(input);
    fireEvent.mouseOver(input);
    fireEvent.mouseOut(input);
    fireEvent.mouseEnter(input);
    fireEvent.mouseLeave(input);
    fireEvent.pointerEnter(input);
    fireEvent.pointerLeave(input);
    fireEvent.invalid(input);
    fireEvent.reset(form);
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, name).not.toHaveBeenCalled();
    }
  });

  it('swallows non-mouse lifecycle, animation, transition, scrollend and pointer-capture events', () => {
    const spies = {
      animationStart: vi.fn(),
      animationEnd: vi.fn(),
      animationIteration: vi.fn(),
      transitionRun: vi.fn(),
      transitionStart: vi.fn(),
      transitionEnd: vi.fn(),
      transitionCancel: vi.fn(),
      scrollEnd: vi.fn(),
      gotPointerCapture: vi.fn(),
      lostPointerCapture: vi.fn(),
      dragExit: vi.fn(),
      toggle: vi.fn(),
      beforeToggle: vi.fn(),
    };
    render(
      <PendingBoundary>
        <div
          data-testid="pending-child"
          tabIndex={0}
          onAnimationStart={spies.animationStart}
          onAnimationEnd={spies.animationEnd}
          onAnimationIteration={spies.animationIteration}
          onTransitionRun={spies.transitionRun}
          onTransitionStart={spies.transitionStart}
          onTransitionEnd={spies.transitionEnd}
          onTransitionCancel={spies.transitionCancel}
          onScrollEnd={spies.scrollEnd}
          onGotPointerCapture={spies.gotPointerCapture}
          onLostPointerCapture={spies.lostPointerCapture}
          onDragExit={spies.dragExit}
          onToggle={spies.toggle}
          onBeforeToggle={spies.beforeToggle}
        >
          child
        </div>
      </PendingBoundary>,
    );
    const child = screen.getByTestId('pending-child');
    const cases: Array<[string, EventInit]> = [
      ['animationstart', { bubbles: true, cancelable: true }],
      ['animationend', { bubbles: true, cancelable: true }],
      ['animationiteration', { bubbles: true, cancelable: true }],
      ['transitionrun', { bubbles: true, cancelable: true }],
      ['transitionstart', { bubbles: true, cancelable: true }],
      ['transitionend', { bubbles: true, cancelable: true }],
      ['transitioncancel', { bubbles: true, cancelable: true }],
      ['scrollend', { bubbles: true, cancelable: true }],
      ['gotpointercapture', { bubbles: true, cancelable: true }],
      ['lostpointercapture', { bubbles: true, cancelable: true }],
      ['dragexit', { bubbles: true, cancelable: true }],
      ['toggle', { bubbles: false, cancelable: true }],
      ['beforetoggle', { bubbles: false, cancelable: true }],
    ];
    for (const [type, init] of cases) {
      const event = new Event(type, init);
      fireEvent(child, event);
      expect(event.defaultPrevented, type).toBe(true);
    }
    for (const [name, spy] of Object.entries(spies)) {
      expect(spy, name).not.toHaveBeenCalled();
    }
  });

  it('swallows dialog close/cancel events from the pending subtree', () => {
    const closeSpy = vi.fn();
    const cancelSpy = vi.fn();
    render(
      <PendingBoundary>
        <dialog data-testid="pending-dialog" onClose={closeSpy} onCancel={cancelSpy}>
          content
        </dialog>
      </PendingBoundary>,
    );
    const dialog = screen.getByTestId('pending-dialog');
    for (const type of ['close', 'cancel']) {
      const event = new Event(type, { bubbles: false, cancelable: true });
      fireEvent(dialog, event);
      expect(event.defaultPrevented, type).toBe(true);
    }
    expect(closeSpy).not.toHaveBeenCalled();
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it('capture swallow cancels native default actions inside the pending subtree', () => {
    const onChange = vi.fn();
    render(
      <PendingBoundary>
        <input type="checkbox" aria-label="pending-check" onChange={onChange} />
      </PendingBoundary>,
    );
    const checkbox = screen.getByLabelText('pending-check') as HTMLInputElement;
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    fireEvent(checkbox, click);
    expect(click.defaultPrevented).toBe(true);
    expect(checkbox.checked).toBe(false);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('对照组：PendingBoundary 之外事件正常派发', () => {
    const clickSpy = vi.fn();
    render(
      <div>
        <button type="button" onClick={clickSpy}>
          Go
        </button>
      </div>,
    );
    fireEvent.click(screen.getByRole('button'));
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });

  it('性质 ×100：任意数量可交互节点全部零派发 + 焦点不进入', () => {
    const prop = fc.property(fc.nat(5), (count) => {
      const spies = Array.from({ length: count + 1 }, () => vi.fn());
      const { container } = render(
        <PendingBoundary>
          {spies.map((spy, index) => (
            <button key={index} type="button" data-testid={`b${index}`} onClick={spy}>
              Go
            </button>
          ))}
        </PendingBoundary>,
      );
      for (let index = 0; index <= count; index += 1) {
        const button = screen.getByTestId(`b${index}`);
        fireEvent.click(button);
        expect(spies[index]).not.toHaveBeenCalled();
        act(() => {
          button.focus();
        });
      }
      expect(container.contains(document.activeElement)).toBe(false);
      cleanup();
    });
    fc.assert(prop, { numRuns: 100 });
  }, 30_000);
  it('rejects listed props whose descriptors disappear after ownKeys', () => {
    const hideDescriptor = <T extends object>(target: T, hiddenKey: string): T =>
      new Proxy(target, {
        ownKeys: (value) => Reflect.ownKeys(value),
        getOwnPropertyDescriptor: (value, key) =>
          key === hiddenKey ? undefined : Reflect.getOwnPropertyDescriptor(value, key),
      });
    expect(() =>
      PendingBoundary(hideDescriptor({ children: null, badge: '待审' }, 'badge') as never),
    ).toThrow(/pending-boundary: props\.badge must be an own data property/);
    expect(() =>
      PendingBoundary(hideDescriptor({ children: null, badge: '待审' }, 'children') as never),
    ).toThrow(/pending-boundary: props\.children must be an own data property/);
    expect(() => PendingBoundary({ badge: '待审' } as never)).toThrow(
      /pending-boundary: props\.children must be an own data property/,
    );
  });

  it('rejects unknown and symbol props instead of silently ignoring typos', () => {
    expect(() => PendingBoundary({ children: null, badgee: 'typo' } as never)).toThrow(
      /pending-boundary: props has unknown key "badgee" \(known: children, badge\)/,
    );
    const symbolProps: Record<string | symbol, unknown> = { children: null };
    symbolProps[Symbol('extra')] = true;
    expect(() => PendingBoundary(symbolProps as never)).toThrow(
      /pending-boundary: props has unknown key "Symbol\(extra\)"/,
    );
    const hiddenProps: Record<string, unknown> = { children: null };
    Object.defineProperty(hiddenProps, 'badgee', { value: 'p', enumerable: false });
    expect(() => PendingBoundary(hiddenProps as never)).toThrow(
      /pending-boundary: props has unknown key "badgee"/,
    );
  });

  it('rejects non-plain props instead of dropping inherited badge', () => {
    const inherited = Object.assign(Object.create({ badge: 'Inherited badge' }), { children: null });
    expect(() => PendingBoundary(inherited as never)).toThrow(
      /pending-boundary: props must be an object with own data properties/,
    );
    class PropsRecord {
      readonly children = null;
      readonly badge = 'Inherited badge';
    }
    expect(() => PendingBoundary(new PropsRecord() as never)).toThrow(
      /pending-boundary: props must be an object with own data properties/,
    );
  });

  it('rejects blank pending badges so the safety label cannot be rendered invisible', () => {
    for (const badge of ['', '   ', '\t\n']) {
      expect(() => PendingBoundary({ children: null, badge } as never), JSON.stringify(badge)).toThrow(
        /pending-boundary: props\.badge must be a non-empty string/,
      );
    }
  });

  it('reads props via own data descriptors without running getters', () => {
    let reads = 0;
    const badgeGetter: Record<string, unknown> = { children: null };
    Object.defineProperty(badgeGetter, 'badge', {
      enumerable: true,
      get() {
        reads += 1;
        return '待审';
      },
    });
    expect(() => PendingBoundary(badgeGetter as never)).toThrow(/own data/);
    const childrenGetter: Record<string, unknown> = { badge: '待审' };
    Object.defineProperty(childrenGetter, 'children', {
      enumerable: true,
      get() {
        reads += 1;
        return null;
      },
    });
    expect(() => PendingBoundary(childrenGetter as never)).toThrow(/own data/);
    const revoked = Proxy.revocable({ children: null }, {});
    revoked.revoke();
    expect(() => PendingBoundary(revoked.proxy as never)).toThrow(/own data/);
    expect(() => PendingBoundary(null as never)).toThrow(/own data/);
    expect(() => PendingBoundary({ children: null, badge: 123 } as never)).toThrow(/own data/);
    const arrayProps = Object.assign([], { children: null, badge: '待审' });
    expect(() => PendingBoundary(arrayProps as never)).toThrow(/props must be an object/);
    expect(reads).toBe(0);
  });
});

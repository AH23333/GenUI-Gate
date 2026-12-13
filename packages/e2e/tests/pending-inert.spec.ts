import { expect, test } from '@playwright/test';

/**
 * Real-browser verification of the pending-inert core promise (v2 §5.2.3).
 *
 * jsdom cannot verify native `inert` behavior - gate-react's jsdom tests cover
 * the deterministic fallback guards (capture interception + focus ejection);
 * ONLY a real browser can prove the native mechanism. Every "zero X from
 * pending" assertion here is paired with a positive control on the identical
 * control-section wiring, proving the zero is inertness, not a broken harness.
 */

interface E2eEvent {
  source: 'pending' | 'control';
  type: 'click' | 'keydown' | 'focus';
}

test.beforeEach(async ({ page }) => {
  await page.goto('/');
});

async function readLog(page: import('@playwright/test').Page): Promise<E2eEvent[]> {
  return page.evaluate((): E2eEvent[] => window.__e2eLog);
}

test('pending wrapper carries the full native contract (inert + pointer-events + badge)', async ({ page }) => {
  const wrapper = page.locator('[data-genui-pending]');
  await expect(wrapper).toHaveCount(1);
  expect(await wrapper.evaluate((el) => el.hasAttribute('inert'))).toBe(true);
  expect(await wrapper.evaluate((el) => getComputedStyle(el).pointerEvents)).toBe('none');
  expect(await wrapper.locator('[data-genui-pending-badge]').getAttribute('aria-hidden')).toBe('true');
});

test('real mouse click on pending interactives dispatches zero events', async ({ page }) => {
  // real mouse down/up at the button's screen position - pointer-events: none
  // makes the hit test fall through, inert blocks dispatch; either way: zero.
  for (const id of ['pending-button', 'pending-link', 'pending-input']) {
    const box = await page.locator(`#${id}`).boundingBox();
    expect(box, `#${id} must be laid out`).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height / 2);
  }
  const log = await readLog(page);
  expect(log.filter((e) => e.source === 'pending')).toEqual([]);
});

test('positive control: identical wiring outside the boundary does dispatch', async ({ page }) => {
  await page.locator('#control-button').click();
  await page.locator('#control-input').click();
  const log = await readLog(page);
  const controlEvents = log.filter((e) => e.source === 'control');
  expect(controlEvents.some((e) => e.type === 'click')).toBe(true);
  expect(controlEvents.some((e) => e.type === 'focus')).toBe(true);
  expect(log.filter((e) => e.source === 'pending')).toEqual([]);
});

test('programmatic focus() does not enter the pending subtree (native inert)', async ({ page }) => {
  const active = await page.evaluate((): string => {
    const pendingButton = document.getElementById('pending-button');
    if (pendingButton === null) throw new Error('#pending-button not found');
    (pendingButton as HTMLElement).focus();
    const active = document.activeElement;
    return active === null || active === document.body ? 'body' : (active.id || 'anonymous');
  });
  expect(active).not.toBe('pending-button');
  const pendingWrapper = page.locator('[data-genui-pending]');
  expect(await pendingWrapper.evaluate((el) => el.contains(document.activeElement))).toBe(false);
});

test('real keyboard Tab traversal never enters the pending subtree', async ({ page }) => {
  const focusedIds: string[] = [];
  for (let i = 0; i < 5; i += 1) {
    await page.keyboard.press('Tab');
    focusedIds.push(
      await page.evaluate((): string => {
        const active = document.activeElement;
        if (active === null || active === document.body) return 'body';
        return active.id || 'anonymous';
      }),
    );
  }
  // zero pending ids focused (native inert removes them from the tab order)
  expect(focusedIds.filter((id) => id.startsWith('pending-'))).toEqual([]);
  // positive control: Tab traversal itself works and reaches control elements
  expect(focusedIds).toContain('control-button');
  expect(focusedIds).toContain('control-link');
  expect(focusedIds).toContain('control-input');
});

test('hit testing falls through pending content (elementFromPoint misses, control hits)', async ({ page }) => {
  const pendingMiss = await page.evaluate((): boolean => {
    const button = document.getElementById('pending-button');
    if (button === null) throw new Error('#pending-button not found');
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit !== null && button.contains(hit);
  });
  expect(pendingMiss).toBe(false);
  const controlHit = await page.evaluate((): boolean => {
    const button = document.getElementById('control-button');
    if (button === null) throw new Error('#control-button not found');
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    return hit !== null && button.contains(hit);
  });
  expect(controlHit).toBe(true);
});

test('after Apply the same interactives become live (inertness was the blocker)', async ({ page }) => {
  await page.locator('#toggle-pending').click();
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  await page.locator('#pending-button').click();
  const log = await readLog(page);
  const pendingEvents = log.filter((e) => e.source === 'pending');
  expect(pendingEvents.some((e) => e.type === 'click')).toBe(true);
});

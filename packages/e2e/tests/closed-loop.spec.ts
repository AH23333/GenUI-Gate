import { expect, test } from '@playwright/test';

/**
 * Full closed-loop e2e (v3 §6-M1) against the REAL demo app wiring
 * (DemoApp + LoopBridge + ClosedLoop + GateSurface — same components the
 * `pnpm demo` entry ships), driven only through its public DOM contract.
 *
 * pending-inert.spec.ts proves the native inert boundary in a purpose-built
 * harness; this spec proves the whole chain in a real browser:
 * propose -> gate -> inert preview -> confirm/discard -> revert, the denied
 * paths (blocked / user-lock), applied/staged coexistence, and the metrics
 * accounting — none of which jsdom can prove end to end with native inert.
 */

test.beforeEach(async ({ page }) => {
  await page.goto('/demo');
});

test('initial state: empty placeholder, live surface shell, zeroed metrics', async ({ page }) => {
  await expect(page.getByTestId('demo-empty')).toBeVisible();
  await expect(page.locator('[data-genui-surface]')).toHaveCount(1);
  await expect(page.getByTestId('metrics-line')).toContainText('proposals 0');
  await expect(page.getByTestId('metrics-line')).toContainText('committed 0');
  await expect(page.getByTestId('metrics-line')).toContainText('rollbacks 0');
  await expect(page.locator('[data-lock-toggle]')).toHaveText('Lock zone');
});

test('propose renders a native-inert pending preview plus confirm bar', async ({ page }) => {
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await expect(page.locator('[data-genui-confirm-bar]')).toHaveCount(1);
  const pending = page.locator('[data-genui-pending]');
  await expect(pending).toHaveCount(1);
  expect(await pending.evaluate((el) => el.hasAttribute('inert'))).toBe(true);
  await expect(page.locator('[data-genui-pending-badge]')).toHaveText('Pending review');
  await expect(pending.locator('.demo-text').first()).toHaveText('Restaurants');
  // nothing committed yet: no applied subtree outside the boundary, metrics say so
  await expect(page.locator('[data-genui-surface] > .demo-column')).toHaveCount(0);
  await expect(page.getByTestId('metrics-line')).toContainText('proposals 1');
  await expect(page.getByTestId('metrics-line')).toContainText('committed 0');
});

test('Apply commits the preview: content goes live outside any inert boundary', async ({ page }) => {
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  await expect(page.locator('[data-genui-confirm-bar]')).toHaveCount(0);
  await expect(page.getByTestId('demo-empty')).toHaveCount(0);
  const applied = page.locator('[data-genui-surface] > .demo-column');
  await expect(applied).toHaveCount(1);
  await expect(applied.locator('.demo-text').first()).toHaveText('Restaurants');
  await expect(applied.locator('.demo-text', { hasText: 'Golden Dragon' })).toHaveCount(1);
  await expect(applied.locator('.demo-text', { hasText: 'Sushi Kaido' })).toHaveCount(1);
  // committed content is live: no inert ancestor anywhere up the tree
  expect(await applied.evaluate((el) => el.closest('[inert]') === null)).toBe(true);
  await expect(page.getByTestId('metrics-line')).toContainText('proposals 1');
  await expect(page.getByTestId('metrics-line')).toContainText('committed 1');
});

test('Discard drops the proposal and restores the empty baseline', async ({ page }) => {
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-abort]').click();
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  await expect(page.locator('[data-genui-confirm-bar]')).toHaveCount(0);
  await expect(page.getByTestId('demo-empty')).toBeVisible();
  await expect(page.getByTestId('metrics-line')).toContainText('committed 0');
  await expect(page.getByTestId('metrics-line')).toContainText('proposals 1');
});

test('applied content stays live while a second proposal previews inert (coexistence)', async ({ page }) => {
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  await page.locator('[data-goal="show-restaurant-details"]').click();
  // coexistence: committed list rendered live, incremental preview inside the boundary
  // (root column only: `>` because every nested Column also carries .demo-column)
  const applied = page.locator('[data-genui-surface] > .demo-column');
  const pending = page.locator('[data-genui-pending] > .demo-column');
  await expect(applied).toHaveCount(1);
  await expect(pending).toHaveCount(1);
  await expect(applied.locator('.demo-text', { hasText: 'Golden Dragon' })).toHaveCount(1);
  // details card exists ONLY in the staged preview at this point
  await expect(pending.locator('.demo-text', { hasText: '25-35 min' })).toHaveCount(1);
  await expect(applied.locator('.demo-text', { hasText: '25-35 min' })).toHaveCount(0);
  // live vs inert, proven on the real DOM: applied has no inert ancestor, staged does
  expect(await applied.evaluate((el) => el.closest('[inert]') === null)).toBe(true);
  expect(await pending.evaluate((el) => el.closest('[inert]') !== null)).toBe(true);
  // confirm the incremental proposal: details join the live surface
  await page.locator('[data-genui-confirm]').click();
  await expect(applied.locator('.demo-text', { hasText: '25-35 min' })).toHaveCount(1);
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  await expect(page.getByTestId('metrics-line')).toContainText('committed 2');
});

test('blocked proposal renders the denied fallback and keeps the committed baseline', async ({ page }) => {
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  await page.locator('[data-goal="blocked-deep-chain"]').click();
  const fallback = page.locator('[data-genui-fallback]');
  await expect(fallback).toHaveCount(1);
  await expect(fallback).toHaveAttribute('data-genui-denied-reason', 'blocked');
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  // baseline intact and still live
  const applied = page.locator('[data-genui-surface] > .demo-column');
  await expect(applied).toHaveCount(1);
  await expect(applied.locator('.demo-text', { hasText: 'Golden Dragon' })).toHaveCount(1);
  expect(await applied.evaluate((el) => el.closest('[inert]') === null)).toBe(true);
});

test('user lock outranks proposals: fallback while locked, staging resumes after unlock', async ({ page }) => {
  await page.locator('[data-lock-toggle]').click();
  await expect(page.locator('[data-lock-toggle]')).toHaveText('Unlock zone');
  await page.locator('[data-goal="create-restaurant-list"]').click();
  const fallback = page.locator('[data-genui-fallback]');
  await expect(fallback).toHaveCount(1);
  await expect(fallback).toHaveAttribute('data-genui-denied-reason', 'user-lock');
  await expect(page.locator('[data-genui-pending]')).toHaveCount(0);
  await page.locator('[data-lock-toggle]').click();
  await expect(page.locator('[data-lock-toggle]')).toHaveText('Lock zone');
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await expect(page.locator('[data-genui-pending]')).toHaveCount(1);
  await expect(page.locator('[data-genui-fallback]')).toHaveCount(0);
});

test('Revert rolls back the last commit step by step; beyond the first commit is a silent no-op', async ({ page }) => {
  // two commits so a pre-chip snapshot exists (a lone commit has nothing to revert to)
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  await page.locator('[data-goal="add-filter-chip"]').click();
  await page.locator('[data-genui-confirm]').click();
  const applied = page.locator('[data-genui-surface] > .demo-column');
  await expect(applied.locator('.demo-text', { hasText: 'Open now' })).toHaveCount(1);
  await page.locator('[data-revert]').click();
  // the chip commit is rolled back; the committed list underneath survives
  await expect(applied.locator('.demo-text', { hasText: 'Open now' })).toHaveCount(0);
  await expect(applied.locator('.demo-text', { hasText: 'Restaurants' })).toHaveCount(1);
  await expect(page.getByTestId('metrics-line')).toContainText('rollbacks 1');
  // committed is a historical counter: the revert accounts as rollback, not un-commit
  await expect(page.getByTestId('metrics-line')).toContainText('committed 2');
  // one more revert crosses before the first commit: no snapshot -> silent no-op
  await page.locator('[data-revert]').click();
  await expect(applied.locator('.demo-text', { hasText: 'Restaurants' })).toHaveCount(1);
  await expect(page.getByTestId('metrics-line')).toContainText('rollbacks 1');
});

test('devtools panel reflects the loop locally (zero network egress by construction)', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  const devtools = page.getByTestId('demo-devtools');
  await expect(devtools).toBeVisible();
  await expect(devtools).toContainText('committed');
  // zero egress: the only requests are the harness's own static assets
  const external = requests.filter((url) => !url.startsWith('http://localhost:4174'));
  expect(external).toEqual([]);
});

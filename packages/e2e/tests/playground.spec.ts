import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';

/**
 * Playground e2e (real browser, shipped bundle): the e2e serve exposes the
 * built playground dist under /playground - the same artifact the Pages
 * workflow deploys. jsdom wiring tests stub the download API; here the
 * export runs through a REAL browser download event, and the page is
 * proven to make zero network requests after load.
 */

test.describe('playground (real browser, shipped bundle)', () => {
  test('ships all four examples, the export button, and the four policy presets', async ({ page }) => {
    await page.goto('/playground');
    for (const id of ['pass', 'blocked', 'dark-pattern', 'security']) {
      await expect(page.locator(`[data-example="${id}"]`)).toBeVisible();
    }
    await expect(page.getByTestId('policy-select').locator('option')).toHaveCount(4);
    await expect(page.getByTestId('download-html-button')).toBeVisible();
  });

  test('passing example audits to PASS under the a11y preset', async ({ page }) => {
    await page.goto('/playground');
    await page.locator('[data-example="pass"]').click();
    await expect(page.getByTestId('verdict-line')).toHaveText('PASS (exit 0)');
    await expect(page.getByTestId('report-output')).toContainText('Overall: PASS');
    await expect(page.getByTestId('report-output')).toContainText('Policy: 15 rules');
  });

  test('blocked example shows the depth-limit BLOCK', async ({ page }) => {
    await page.goto('/playground');
    await page.locator('[data-example="blocked"]').click();
    await expect(page.getByTestId('verdict-line')).toHaveText('BLOCK (exit 2)');
    await expect(page.getByTestId('report-output')).toContainText('limits.tree-depth');
  });

  test('dark-pattern example records a shadow hit without blocking', async ({ page }) => {
    await page.goto('/playground');
    await page.locator('[data-example="dark-pattern"]').click();
    await expect(page.getByTestId('verdict-line')).toHaveText('PASS (exit 0)');
    await expect(page.getByTestId('report-output')).toContainText('dark-urgency');
  });

  test('export triggers a real browser download of the CLI-parity HTML report', async ({ page }) => {
    await page.goto('/playground');
    await page.locator('[data-example="pass"]').click();
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('download-html-button').click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('genui-audit-report.html');
    const path = await download.path();
    if (path === null) throw new Error('download has no local path');
    const html = readFileSync(path, 'utf-8');
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).toContain('playground-pass');
  });

  test('zero network after load: audit and export make no requests', async ({ page }) => {
    await page.route('**/favicon.ico', (route) => route.abort());
    await page.goto('/playground');
    const requests: string[] = [];
    page.on('request', (request) => requests.push(request.url()));
    await page.locator('[data-example="security"]').click();
    await page.getByTestId('audit-button').click();
    await expect(page.getByTestId('verdict-line')).toHaveText('PASS (exit 0)');
    const downloadPromise = page.waitForEvent('download');
    await page.getByTestId('download-html-button').click();
    await downloadPromise;
    expect(requests).toEqual([]);
  });
});

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('shipped playground passes WCAG 2.1 A/AA axe checks', async ({ page }) => {
  await page.goto('/playground');
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const violations = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.map((node) => ({
      target: node.target,
      summary: node.failureSummary,
    })),
  }));
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
});

test('committed generated demo surface passes WCAG 2.1 A/AA axe checks', async ({ page }) => {
  await page.goto('/demo');
  await page.locator('[data-goal="create-restaurant-list"]').click();
  await page.locator('[data-genui-confirm]').click();
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  const violations = results.violations.map((violation) => ({
    id: violation.id,
    impact: violation.impact,
    nodes: violation.nodes.map((node) => ({
      target: node.target,
      summary: node.failureSummary,
    })),
  }));
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
});

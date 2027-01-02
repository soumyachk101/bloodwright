import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('runner computes table cell roles as Playwright does', live, t => passesOnBothTools(t, `
  import { test, expect } from '@playwright/test';

  test('th scope=col and scope=colgroup are columnheader', async ({ page }) => {
    await page.setContent('<table><tr><th scope=col>A</th><th scope=colgroup>B</th></tr></table>');
    await expect(page.getByRole('columnheader')).toHaveCount(2);
    await expect(page.getByRole('rowheader')).toHaveCount(0);
  });

  test('th scope=row and scope=rowgroup are rowheader', async ({ page }) => {
    await page.setContent('<table><tr><th scope=row>A</th><td>1</td></tr><tr><th scope=rowgroup>B</th><td>2</td></tr></table>');
    await expect(page.getByRole('rowheader')).toHaveCount(2);
    await expect(page.getByRole('columnheader')).toHaveCount(0);
  });

  test('th with invalid scope falls through to sibling logic', async ({ page }) => {
    await page.setContent('<table><tr><th scope=bogus>A</th><td>1</td></tr></table>');
    await expect(page.getByRole('rowheader', { name: 'A' })).toHaveCount(1);
  });

  test('th without scope beside a non-empty td is rowheader', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th><td>1</td></tr></table>');
    await expect(page.getByRole('rowheader', { name: 'A' })).toHaveCount(1);
    await expect(page.getByRole('columnheader')).toHaveCount(0);
  });

  test('th without scope beside only th cells is columnheader', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>');
    await expect(page.getByRole('columnheader')).toHaveCount(2);
    await expect(page.getByRole('rowheader')).toHaveCount(0);
  });

  test('th without scope between th and td splits by sibling', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th><th>B</th><td>1</td></tr></table>');
    await expect(page.getByRole('columnheader', { name: 'A' })).toHaveCount(1);
    await expect(page.getByRole('rowheader', { name: 'B' })).toHaveCount(1);
  });

  test('th without scope beside an empty td is columnheader', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th><td></td></tr><tr><td>1</td><td>2</td></tr></table>');
    await expect(page.getByRole('columnheader', { name: 'A' })).toHaveCount(1);
    await expect(page.getByRole('rowheader')).toHaveCount(0);
  });

  test('lone th in a single-row table has no header role', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th></tr></table>');
    await expect(page.getByRole('columnheader')).toHaveCount(0);
    await expect(page.getByRole('rowheader')).toHaveCount(0);
  });

  test('lone th in a multi-row table is columnheader', async ({ page }) => {
    await page.setContent('<table><tr><th>A</th></tr><tr><td>1</td></tr></table>');
    await expect(page.getByRole('columnheader', { name: 'A' })).toHaveCount(1);
  });

  test('td in a role=grid table is gridcell', async ({ page }) => {
    await page.setContent('<table role=grid><tr><th scope=row>A</th><td>1</td></tr></table>');
    await expect(page.getByRole('rowheader', { name: 'A' })).toHaveCount(1);
    await expect(page.getByRole('gridcell', { name: '1' })).toHaveCount(1);
    await expect(page.getByRole('cell')).toHaveCount(0);
  });

  test('td in a role=treegrid table is gridcell', async ({ page }) => {
    await page.setContent('<table role=treegrid><tr><td>A</td></tr></table>');
    await expect(page.getByRole('gridcell', { name: 'A' })).toHaveCount(1);
  });

  test('td in a plain table is cell', async ({ page }) => {
    await page.setContent('<table><tr><td>A</td></tr></table>');
    await expect(page.getByRole('cell', { name: 'A' })).toHaveCount(1);
    await expect(page.getByRole('gridcell')).toHaveCount(0);
  });
`, chrome));

// End-to-end tests of the inquiries module (chapter 11, docs/adr/0044), against the instance the
// M1–M3 spec files set up: a blog, where the module is off until the first test switches it on.
// The last one switches it off again. Inquiries are sent through the SDK; people are fictional.
import { readFile } from 'node:fs/promises';
import { expect, test, type Page } from '@playwright/test';
import { createInquiryClient, type InquiryRequest } from '../packages/cms-client/src/index.ts';
import { siteSchema } from '../packages/cms-client/src/contract.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

let token = '';
let formKey = '';
let detailUrl = '';

const visitor = { ip: '203.0.113.80', userAgent: 'E2E Visitor/1.0' };
const submit = (inquiry: InquiryRequest, key = formKey) =>
  createInquiryClient({ baseUrl: E2E.cms, formKey: key }).submit(inquiry, visitor);

async function form(page: Page) {
  const response = await page.request.get('/api/delivery/v1/site?locale=en', {
    headers: { authorization: `Bearer ${token}` },
  });
  return siteSchema.parse(await response.json()).inquiryForm;
}

const moduleRow = (page: Page) => page.locator('li[data-module="inquiries"]');

test('the admin switches inquiries on and gets a form key', async ({ page }) => {
  await logIn(page, E2E.admin);
  expect((await page.goto('/inquiries'))?.status()).toBe(404);
  await page.goto('/integration');
  await expect(page.getByRole('button', { name: 'Create form key' })).toHaveCount(0);

  await page.goto('/settings/modules');
  await moduleRow(page).getByRole('button', { name: 'Switch on Inquiries' }).click();
  await expect(moduleRow(page).getByText('On', { exact: true })).toBeVisible();

  await page.goto('/integration');
  await page.getByRole('button', { name: 'Create form key' }).click();
  formKey = (await page.getByTestId('form-key').innerText()).trim();
  expect(formKey).toMatch(/^bpxf_/);
  await page.reload();
  await expect(page.getByTestId('form-key')).toHaveCount(0);

  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e inquiries');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  token = (await page.getByTestId('issued-token').innerText()).trim();
});

test('the admin defines business types and a custom field', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.goto('/inquiries/business-types');
  for (const [index, [key, name]] of [
    ['parts', 'Spare parts'],
    ['service', 'Service'],
  ].entries()) {
    await page.getByRole('button', { name: 'Add business type' }).click();
    await page.locator('input[name=typeKey]').nth(index).fill(key!);
    await page.locator('input[name="typeLabel.en"]').nth(index).fill(name!);
  }
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');

  await page.goto('/inquiries/fields');
  await page.getByRole('link', { name: 'New field' }).click();
  await page.locator('#key').fill('size');
  await page.locator('#type').selectOption('select');
  await page.locator('#label-en').fill('Size');
  for (const [index, key] of ['small', 'large'].entries()) {
    await page.getByRole('button', { name: 'Add option' }).click();
    await page.locator('input[name=optionKey]').nth(index).fill(key);
    await page.locator('input[name="optionLabel.en"]').nth(index).fill(`${key} one`);
  }
  await page.getByLabel('Required').check();
  await page.getByLabel('Spare parts').check();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Field created.');
  await expect(page.locator('#key')).toBeDisabled();

  const given = (await form(page))!;
  expect(given.fields.find((f) => f.name === 'businessType')!.options.map((o) => o.key)).toEqual([
    'parts',
    'service',
  ]);
  expect(given.fields.find((f) => f.name === 'fields.size')).toMatchObject({
    label: 'Size',
    required: true,
    businessTypes: ['parts'],
  });
});

test('a visitor’s inquiry arrives and an editor handles it', async ({ page }) => {
  await logIn(page, E2E.editor);
  const { version } = (await form(page))!;
  const inquiry = (values: Record<string, unknown>): InquiryRequest => ({
    formVersion: version,
    locale: 'en',
    sourceUrl: 'https://www.example.com/en/contact',
    attribution: { utm: { source: 'newsletter' } },
    values: { email: 'visitor@example.com', message: 'How much is it?', fields: {}, ...values },
  });
  expect(await submit(inquiry({ name: 'Visitor', businessType: 'parts' }))).toEqual({
    status: 'invalid',
    errors: [{ field: 'fields.size', code: 'required' }],
  });
  const markup = '<img src=x onerror="window.__e2eXss = 1">';
  expect(
    await submit(
      inquiry({ name: markup, message: markup, businessType: 'parts', fields: { size: 'small' } }),
    ),
  ).toMatchObject({ status: 'received' });
  expect(await submit({ ...inquiry({ name: 'Robot' }), honeypot: 'x' })).toMatchObject({
    status: 'received',
  });

  await page.goto('/');
  await page.locator('nav a[href="/inquiries"]').first().click();
  const rows = page.locator('main table tbody tr');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Spare parts');
  await rows.first().getByRole('link').click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(markup);
  detailUrl = new URL(page.url()).pathname;
  expect(await page.evaluate(() => (window as { __e2eXss?: number }).__e2eXss)).toBeUndefined();
  await expect(page.getByText('small one')).toBeVisible();
  await expect(page.getByText('newsletter')).toBeVisible();
  // The visitor's address is for admins only.
  await expect(page.getByText(visitor.ip)).toHaveCount(0);

  // Somebody else has the same page open.
  const other = await page.context().newPage();
  await other.goto(detailUrl);
  await page.locator('#status').selectOption('in_progress');
  await page.locator('#assigneeId').selectOption({ label: E2E.admin.name });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await other.locator('#status').selectOption('done');
  await other.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(other.getByRole('status')).toContainText('someone else changed this');
  // It shows what the other one chose, and what is chosen after that is saved.
  await expect(other.locator('#status')).toHaveValue('in_progress');
  await expect(other.locator('#assigneeId').locator('option:checked')).toHaveText(E2E.admin.name);
  await other.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(other.getByRole('status')).toHaveText('Saved.');
  await other.close();
  await page.locator('#note').fill('Sent a quotation.');
  await page.getByRole('button', { name: 'Add note' }).click();
  await expect(page.getByRole('status')).toHaveText('Note added.');
  await expect(page.getByText('Sent a quotation.')).toBeVisible();
  await expect(page.locator('#note')).toHaveValue('');
  await page.reload();
  await expect(page.locator('#status')).toHaveValue('in_progress');

  // The robot is in the spam only.
  await page.goto('/inquiries?status=spam');
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toContainText('Robot');
  await rows.first().getByRole('link').click();
  await expect(page.getByText('nobody was mailed about it')).toBeVisible();

  await page.goto('/inquiries/stats');
  await expect(page.getByRole('table', { name: 'Source' })).toContainText('newsletter');

  await page.goto('/inquiries');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: 'Export CSV' }).click();
  const csv = await readFile(await (await download).path(), 'utf8');
  expect(csv).toContain('Size (size)');
  expect(csv).toContain('small one');
  expect(csv).not.toContain('Robot');
  expect(csv).not.toContain(visitor.ip);

  // The form's definition is not the editor's business.
  for (const path of [
    'routing',
    'business-types',
    'fields',
    'fields/new',
    'fields/size',
    'settings',
  ]) {
    expect((await page.goto(`/inquiries/${path}`))?.status(), path).toBe(403);
  }
});

test('what inquiries use stays until they are gone', async ({ page }) => {
  await logIn(page, E2E.admin);
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto('/inquiries/fields/size');
  await page.getByRole('button', { name: 'Delete field' }).click();
  await expect(page.getByRole('status')).toContainText('cannot be deleted');
  await page.getByLabel('In the form').uncheck();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  expect((await form(page))!.fields.some((f) => f.name === 'fields.size')).toBe(false);

  await page.goto(detailUrl);
  await expect(page.getByText('small one')).toBeVisible();
  await expect(page.getByText(visitor.ip)).toBeVisible();
  await page.getByRole('button', { name: 'Delete inquiry' }).click();
  await expect(page.getByRole('status')).toHaveText('Inquiry deleted.');
  expect((await page.goto(detailUrl))?.status()).toBe(404);

  await page.goto('/inquiries/fields/size');
  await page.getByRole('button', { name: 'Delete field' }).click();
  await expect(page.getByRole('status')).toHaveText('Field deleted.');
});

test('a replaced key stops at once, and so does everything while the module is off', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  page.on('dialog', (dialog) => dialog.accept());
  const { version } = (await form(page))!;
  const inquiry: InquiryRequest = {
    formVersion: version,
    locale: 'en',
    values: { name: 'Visitor', email: 'visitor@example.com', message: 'Hello', fields: {} },
  };
  await page.goto('/integration');
  await page.getByRole('button', { name: 'Replace form key' }).click();
  const replaced = (await page.getByTestId('form-key').innerText()).trim();
  await expect(submit(inquiry)).rejects.toMatchObject({ status: 401 });
  expect(await submit(inquiry, replaced)).toMatchObject({ status: 'received' });

  await page.goto('/settings/modules');
  await moduleRow(page).getByRole('button', { name: 'Switch off Inquiries' }).click();
  await expect(moduleRow(page).getByText('Off', { exact: true })).toBeVisible();
  await expect(submit(inquiry, replaced)).rejects.toMatchObject({ status: 404 });
  expect(await form(page)).toBeNull();
  expect((await page.goto('/inquiries'))?.status()).toBe(404);
  await expect(page.locator('nav a[href="/inquiries"]')).toHaveCount(0);
});

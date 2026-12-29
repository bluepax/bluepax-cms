// End-to-end test of reading content and inquiries through the Management API (chapter 19,
// "Management API"; docs/adr/0049): the admin issues a token with `content:read`, ticked on
// purpose, and reads pages, search results and the inquiries the earlier specs left. Read only:
// no endpoint changes an inquiry. Runs after the push tests, with the inquiries module on.
import { expect, test } from '@playwright/test';
import {
  managedInquiryListSchema,
  managedInquirySchema,
  managedPageListSchema,
  managedPageSchema,
  managedSearchSchema,
} from '../packages/cms-client/src/manage.ts';
import { acceptConfirms } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test('a Management Token with content:read reads content and inquiries, and changes nothing', async ({
  page,
}) => {
  await acceptConfirms(page);
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  // The specs before this one may have issued the ten Management Tokens an instance allows.
  const active = page
    .getByRole('row')
    .filter({ hasText: 'bpxm_' })
    .filter({ has: page.getByRole('button', { name: 'Revoke' }) });
  if ((await active.count()) >= 10) {
    await active.first().getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText('Token revoked.')).toBeVisible();
  }

  const issue = page.locator('main form[action="?/issueManagement"]');
  const contentRead = issue.locator('input[name=scopes][value="content:read"]');
  // Personal data: never ticked unless the admin ticks it.
  await expect(contentRead).not.toBeChecked();
  await expect(issue).toContainText('Read content and inquiries (read only)');

  // Without it, the token reads the system status but no content.
  await issue.locator('input[name=name]').fill('e2e status only');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const statusOnly = (
    (await page.getByTestId('issued-management-token').textContent()) ?? ''
  ).trim();
  const refused = await page.request.get('/api/manage/v1/pages', {
    headers: { authorization: `Bearer ${statusOnly}` },
  });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).error.code).toBe('insufficient_scope');
  await page
    .getByRole('row')
    .filter({ hasText: 'e2e status only' })
    .getByRole('button', { name: 'Revoke' })
    .click();
  await expect(page.getByText('Token revoked.')).toBeVisible();

  await issue.locator('input[name=name]').fill('e2e content reader');
  await issue.locator('input[name=scopes][value="content:read"]').check();
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-management-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxm_/);
  await expect(page.getByRole('row').filter({ hasText: 'e2e content reader' })).toContainText(
    'Read content and inquiries (read only)',
  );

  const manage = (path: string) =>
    page.request.get(`/api/manage/v1${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });

  // Pages, with every state and language the earlier specs left.
  const pagesResponse = await manage('/pages?pageSize=100');
  expect(pagesResponse.status()).toBe(200);
  expect(pagesResponse.headers()['cache-control']).toBe('no-store');
  const pagesBody: unknown = await pagesResponse.json();
  const pages = managedPageListSchema.parse(pagesBody);
  expect(pages).toEqual(pagesBody);
  expect(pages.total).toBeGreaterThan(0);
  const published = pages.items.find((p) => p.status === 'published')!;
  expect(published).toBeDefined();

  const pageResponse = await manage(`/pages/${published.id}`);
  expect(pageResponse.status()).toBe(200);
  const detailBody: unknown = await pageResponse.json();
  const detail = managedPageSchema.parse(detailBody);
  expect(detail).toEqual(detailBody);
  expect(detail.id).toBe(published.id);
  // The same answer again is "not modified".
  const again = await page.request.get(`/api/manage/v1/pages/${published.id}`, {
    headers: {
      authorization: `Bearer ${token}`,
      'if-none-match': pageResponse.headers()['etag']!,
    },
  });
  expect(again.status()).toBe(304);

  // Search by the title of the page just read.
  const searchResponse = await manage(
    `/search?q=${encodeURIComponent(published.title)}&locale=${published.locale}`,
  );
  expect(searchResponse.status()).toBe(200);
  const searchBody: unknown = await searchResponse.json();
  const search = managedSearchSchema.parse(searchBody);
  expect(search).toEqual(searchBody);
  expect(search.items.map((hit) => hit.id)).toContain(published.id);

  // Inquiries, with the visitor's address the push left out.
  const inquiriesResponse = await manage('/inquiries?q=Pia%20Pushed');
  expect(inquiriesResponse.status()).toBe(200);
  const listBody: unknown = await inquiriesResponse.json();
  const inquiries = managedInquiryListSchema.parse(listBody);
  expect(inquiries).toEqual(listBody);
  expect(inquiries.items).toHaveLength(1);
  const inquiryResponse = await manage(`/inquiries/${inquiries.items[0]!.id}`);
  expect(inquiryResponse.status()).toBe(200);
  const inquiryBody: unknown = await inquiryResponse.json();
  const inquiry = managedInquirySchema.parse(inquiryBody);
  expect(inquiry).toEqual(inquiryBody);
  expect(inquiry).toMatchObject({
    name: 'Pia Pushed',
    visitor: { ip: '203.0.113.90', userAgent: 'E2E Push Visitor/1.0' },
  });

  // Read only: nothing changes an inquiry, and invalid parameters are refused, not guessed.
  for (const method of ['patch', 'put', 'post', 'delete'] as const) {
    const changed = await page.request[method](`/api/manage/v1/inquiries/${inquiry.id}`, {
      headers: { authorization: `Bearer ${token}` },
      data: { status: 'done' },
    });
    expect(changed.status(), method).toBe(405);
  }
  const invalid = await manage('/inquiries?status=whatever');
  expect(invalid.status()).toBe(400);
  expect((await invalid.json()).error.details.parameter).toBe('status');

  const after = managedInquirySchema.parse(await (await manage(`/inquiries/${inquiry.id}`)).json());
  expect(after).toEqual(inquiry);
});

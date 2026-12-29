// End-to-end tests of inquiry pushes (chapter 11, "推送"; docs/adr/0048): the admin adds an address,
// sends a test message, new inquiries arrive signed, a refused push is flagged on the inquiry list
// and sent again. The receiver runs in the test process; bots' official hosts are never reached.
// Runs after the routing tests, with the inquiries module on.
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test } from '@playwright/test';
import {
  createInquiryClient,
  verifyWebhook,
  type InquiryRequest,
} from '../packages/cms-client/src/index.ts';
import { siteSchema } from '../packages/cms-client/src/contract.ts';
import { acceptConfirms } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { expectToast } from './toast.ts';

test.describe.configure({ mode: 'serial' });

type Received = { headers: IncomingHttpHeaders; body: string };
const received: Received[] = [];
let status = 204;
const receiver = createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    received.push({ headers: request.headers, body: Buffer.concat(chunks).toString() });
    response.writeHead(status);
    response.end();
  });
});
/** The routing tests left Turnstile on: this stand-in passes every token, like Cloudflare would. */
const turnstile = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ success: true, 'error-codes': [] }));
  });
});
let receiverUrl = '';
let secret = '';
let formKey = '';
let token = '';
const visitor = { ip: '203.0.113.90', userAgent: 'E2E Push Visitor/1.0' };

test.beforeAll(async () => {
  await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', () => resolve()));
  await new Promise<void>((resolve) =>
    turnstile.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/hooks/inquiries`;
});
test.afterAll(async () => {
  for (const server of [receiver, turnstile]) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** The pushes of one event that reached the receiver, checked like a receiver would. */
async function pushes(event: string, name?: string) {
  const matching = () =>
    received.filter((r) => {
      const body = JSON.parse(r.body) as { event: string; inquiry?: { name: string } | null };
      return body.event === event && (!name || body.inquiry?.name === name);
    });
  await expect.poll(() => matching().length, { timeout: 20_000 }).toBeGreaterThan(0);
  return matching();
}

async function submit(name: string) {
  const site = await fetch(`${E2E.cms}/api/delivery/v1/site?locale=en`, {
    headers: { authorization: `Bearer ${token}` },
  });
  const form = siteSchema.parse(await site.json()).inquiryForm!;
  const inquiry: InquiryRequest = {
    formVersion: form.version,
    locale: 'en',
    sourceUrl: 'https://www.example.com/en/contact',
    turnstileToken: 'e2e-token',
    values: {
      name,
      email: 'push-visitor@example.com',
      message: 'Line one\n<!channel> line two',
      businessType: 'service',
      fields: {},
    },
  };
  const result = await createInquiryClient({ baseUrl: E2E.cms, formKey }).submit(inquiry, visitor);
  expect(result).toMatchObject({ status: 'received' });
}

test('the admin adds a push address and tests it', async ({ page }) => {
  await logIn(page, E2E.admin);
  await acceptConfirms(page);
  await page.goto('/integration');
  await page.getByRole('button', { name: 'Replace form key' }).click();
  await expect(page.getByTestId('form-key')).toBeVisible();
  formKey = (await page.getByTestId('form-key').innerText()).trim();
  // The specs before this one may have issued the ten Delivery Tokens an instance allows; they
  // are done with them, so the oldest goes.
  const active = page
    .getByRole('row')
    .filter({ hasText: 'bpxd_' })
    .filter({ has: page.getByRole('button', { name: 'Revoke' }) });
  if ((await active.count()) >= 10) {
    await active.first().getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByText('Token revoked.')).toBeVisible();
  }
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e pushes');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  token = (await page.getByTestId('issued-token').innerText()).trim();

  await page.goto('/inquiries');
  await page.getByRole('link', { name: 'Pushes' }).click();
  await expect(page.getByText('No push addresses yet.')).toBeVisible();
  await page.getByRole('link', { name: 'Add address' }).click();

  // A bot's address must be the platform's own.
  await page.locator('#name').fill('Sales group');
  await page.locator('#template').selectOption('feishu');
  await expect(page.locator('#secret')).toBeVisible();
  await expect(page.locator('input[name=allowPrivate]')).toHaveCount(0);
  await page.locator('#url').fill(`${receiverUrl}`);
  await page.getByRole('button', { name: 'Add address' }).click();
  await expectToast(
    page,
    "This is not an official bot address of that platform; copy the full webhook address from the bot's settings.",
  );

  await page.locator('#template').selectOption('generic');
  await page.locator('#name').fill('Our CRM');
  await page.locator('#url').fill(receiverUrl);
  await page.locator('input[name=allowPrivate]').check();
  await page.getByRole('button', { name: 'Add address' }).click();
  secret = (await page.getByTestId('push-secret').innerText()).trim();
  expect(secret).toMatch(/^bpxw_/);
  await page.getByRole('link', { name: 'Open' }).click();
  // Never shown again.
  await expect(page.getByTestId('push-secret')).toHaveCount(0);
  await expect(page.locator('main')).not.toContainText(secret);
  await expect(page.locator('main')).not.toContainText('/hooks/inquiries');

  await page.getByRole('button', { name: 'Send test message' }).click();
  await expectToast(page, 'The test message was delivered.');
  const [test] = await pushes('webhook.test');
  expect(
    await verifyWebhook({ headers: test!.headers as never, body: test!.body }, { secret }),
  ).toMatchObject({ ok: true });
});

test('a new inquiry arrives signed, without the visitor’s address', async ({ page }) => {
  await submit('Pia Pushed');
  const [push] = await pushes('inquiry.created', 'Pia Pushed');
  const verified = await verifyWebhook(
    { headers: push!.headers as never, body: push!.body },
    { secret },
  );
  expect(verified).toMatchObject({ ok: true, payload: { contentType: 'inquiry' } });
  expect(push!.body).not.toContain(visitor.ip);
  expect(push!.body).not.toContain(visitor.userAgent);
  expect(JSON.parse(push!.body).inquiry).toMatchObject({
    name: 'Pia Pushed',
    message: 'Line one\n<!channel> line two',
  });

  await logIn(page, E2E.admin);
  await page.goto('/inquiries/webhooks');
  const row = page.locator('main table').first().locator('tbody tr', { hasText: 'Our CRM' });
  await expect(row).toContainText('Delivered');
});

test('a refused push is flagged and sent again', async ({ page }) => {
  status = 410;
  await submit('Quinn Refused');
  await pushes('inquiry.created', 'Quinn Refused');
  await logIn(page, E2E.admin);
  await expect
    .poll(
      async () => {
        await page.goto('/inquiries');
        return page.locator('[data-failed-pushes]').count();
      },
      { timeout: 20_000 },
    )
    .toBe(1);
  await expect(page.locator('[data-failed-pushes]')).toContainText(
    'Inquiry pushes that failed in the last 24 hours: 1.',
  );
  await page.getByRole('link', { name: 'View the push record' }).click();
  const failed = page.locator('main tr[data-push]', { hasText: 'Failed' });
  await expect(failed).toHaveCount(1);
  await expect(failed).toContainText('The bot or channel no longer exists');

  status = 204;
  await failed.getByRole('button', { name: 'Resend' }).click();
  await expectToast(page, 'Queued to be sent again.');
  await expect
    .poll(() => received.filter((r) => r.body.includes('Quinn Refused')).length, {
      timeout: 20_000,
    })
    .toBe(2);
  await page.goto('/inquiries');
  await expect(page.locator('[data-failed-pushes]')).toHaveCount(0);
});

test('editors see no push addresses', async ({ page }) => {
  await logIn(page, E2E.editor);
  await page.goto('/inquiries');
  await expect(page.getByRole('link', { name: 'Pushes' })).toHaveCount(0);
  await expect(page.locator('[data-failed-pushes]')).toHaveCount(0);
  expect((await page.goto('/inquiries/webhooks'))?.status()).toBe(403);
});

// End-to-end tests of the second part of the inquiries module (chapter 11, docs/adr/0045): the
// routing rules, the mails, and the inquiry form of the example frontend. Runs last of M4: it uses
// the regions, the catalog and the pages the files before it made. The mail server and the stand-in
// for Cloudflare run in the test process; people and addresses are fictional.
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, test, type Page } from '@playwright/test';
import { FakeSmtp } from '../apps/cms/src/lib/server/mail/fake-smtp.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

let token = '';
let formKey = '';

const smtp = new FakeSmtp({ port: E2E.smtpPort });
/** Passes the token `good` and refuses everything else, like Cloudflare does. */
const turnstile = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += String(chunk)));
  request.on('end', () => {
    const success = (JSON.parse(body) as { response: string }).response === 'good';
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({ success, 'error-codes': success ? [] : ['invalid-input-response'] }),
    );
  });
});

test.beforeAll(async () => {
  await smtp.start();
  await new Promise<void>((resolve) =>
    turnstile.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
});
test.afterAll(async () => {
  await smtp.stop();
  turnstile.closeAllConnections();
  await new Promise((resolve) => turnstile.close(resolve));
});

async function startSite(key = formKey, cms: string = E2E.cms): Promise<{ stop: () => void }> {
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: cms,
      BLUEPAX_DELIVERY_TOKEN: token,
      BLUEPAX_FORM_KEY: key,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const answer = () =>
    fetch(`${E2E.site}/en`).then(
      (r) => r.status,
      () => 0,
    );
  await expect.poll(answer, { timeout: 20_000 }).toBe(200);
  return {
    stop: () => {
      site.kill();
    },
  };
}

/** Who the default rule tells: an address without an account. */
const DESK = 'desk@e2e.example.com';

const saved = (page: Page) => expect(page.getByRole('status')).toHaveText('Saved.');
const save = (page: Page) => page.getByRole('button', { name: 'Save', exact: true }).click();
const form = (page: Page) => page.locator('form.inquiry-form');
const send = (page: Page) => form(page).getByRole('button', { name: 'Send inquiry' }).click();

/** The only mail to an address about an inquiry of this visitor. */
async function mailTo(address: string, visitor: string) {
  const matching = () =>
    smtp.mails.filter((mail) => mail.to.includes(address) && mail.subject.includes(visitor));
  await expect.poll(() => matching().length, { timeout: 20_000 }).toBe(1);
  return matching()[0]!;
}

async function fillContact(page: Page, name: string) {
  await form(page).getByLabel('Name', { exact: false }).first().fill(name);
  await form(page).getByLabel('E-mail', { exact: false }).fill('visitor@example.com');
  await form(page).getByLabel('Message', { exact: false }).fill('How much is it?\nThank you.');
}

test('the admin sets who gets which inquiry', async ({ page }) => {
  await logIn(page, E2E.admin);
  page.on('dialog', (dialog) => dialog.accept());
  await page.goto('/settings/modules');
  await page
    .locator('li[data-module="inquiries"]')
    .getByRole('button', { name: 'Switch on Inquiries' })
    .click();
  await expect(page.getByRole('status')).toHaveText('The module is on.');
  await page.goto('/integration');
  await page.getByRole('button', { name: 'Replace form key' }).click();
  formKey = (await page.getByTestId('form-key').innerText()).trim();
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e routing');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  token = (await page.getByTestId('issued-token').innerText()).trim();

  // Every visitor of these tests has the same address.
  await page.goto('/inquiries/settings');
  await page.locator('#rateMax').fill('50');
  await page
    .locator('form[action="?/form"]')
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  await saved(page);

  // A field that is for spare parts only.
  await page.goto('/inquiries/fields/new');
  await page.locator('#key').fill('serial');
  await page.locator('#type').selectOption('text');
  await page.locator('#label-en').fill('Serial number');
  await page.getByLabel('Required').check();
  await page.getByLabel('Spare parts').check();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Field created.');

  // A blog starts with nobody to tell, and there is no mail server yet: the page says both.
  await page.goto('/inquiries');
  await page.locator('[data-nobody]').getByRole('link').click();
  await expect(page.locator('[data-mail-off]')).toContainText('no mail is sent');
  await expect(page.locator('[data-nobody]')).toContainText('no e-mail address yet');
  // Addresses only, even for the admins.
  await page.getByLabel('Send the mail to').fill(DESK);
  await save(page);
  await saved(page);
  await expect(page.locator('[data-nobody]')).toHaveCount(0);

  await page.locator('[data-mail-off]').getByRole('link').click();
  await page.locator('#host').fill('127.0.0.1');
  await page.locator('#port').fill(String(E2E.smtpPort));
  await page.locator('#security').selectOption('none');
  await page.locator('#username').fill('');
  await page.locator('#fromAddress').fill('cms@e2e.example.com');
  await save(page);
  await saved(page);

  await page.goto('/inquiries/routing');
  await expect(page.locator('[data-mail-off]')).toHaveCount(0);
  await page.getByRole('link', { name: 'New rule' }).click();
  await page.getByLabel('Spare parts').check();
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Enter at least one e-mail address.');
  // What was chosen is still there.
  await expect(page.getByLabel('Spare parts')).toBeChecked();
  await page.locator('#emails').fill('parts@e2e.example.com\nnot an address');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('not an address');
  await page.locator('#emails').fill('parts@e2e.example.com');
  await page.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Rule created.');
  const rule = page.locator('main table tbody tr');
  await expect(rule).toHaveCount(1);
  await expect(rule).toContainText('Business type: Spare parts');
  await expect(rule).toContainText('parts@e2e.example.com');

  // The business type is in use now.
  await page.goto('/inquiries/business-types');
  await page.getByRole('button', { name: 'Remove' }).first().click();
  await save(page);
  await expect(page.getByRole('status')).toContainText('parts');
});

test('an inquiry from a page reaches the right people, with where it came from', async ({
  page,
  browser,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Write to us');
  await page.locator('input[name=slug]').fill('write-to-us');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  await page.getByLabel('Block type').selectOption('contact-cta');
  await page.getByRole('button', { name: 'Add block' }).click();
  const blocks = page.getByRole('region', { name: 'Blocks' });
  await blocks.getByLabel('Title', { exact: true }).fill('Ask us');
  await expect(blocks.getByLabel('Default business type')).toHaveCount(0);
  await blocks.getByLabel('Show the inquiry form').check();
  await blocks.getByLabel('Default business type').selectOption({ label: 'Spare parts' });
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  const site = await startSite();
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await context.newPage();
    const landing = await visitor.goto(`${E2E.site}/en?utm_source=e2e-news&gclid=first`, {
      referer: 'https://search.example.com/results?q=private',
    });
    expect(landing!.headers()['cache-control']).toBe('private, no-store');
    const [cookie] = await context.cookies();
    expect(cookie).toMatchObject({ name: 'bluepax_attribution', httpOnly: true, sameSite: 'Lax' });
    const next = await visitor.goto(`${E2E.site}/en/write-to-us?utm_source=other`);
    expect(next!.headers()['set-cookie']).toBeUndefined();

    // The field of spare parts comes and goes with the business type, without JavaScript.
    const serial = form(visitor).getByLabel('Serial number');
    await expect(form(visitor).getByLabel('Subject')).toHaveValue('parts');
    await expect(serial).toBeVisible();
    await form(visitor).getByLabel('Subject').selectOption('service');
    await expect(serial).toBeHidden();
    await form(visitor).getByLabel('Subject').selectOption('parts');
    await fillContact(visitor, 'Ada Parts');
    await send(visitor);

    await expect(visitor).toHaveURL(/\/inquiry\?locale=en$/);
    await expect(visitor.getByRole('alert')).toContainText('check the marked fields');
    await expect(form(visitor).locator('[data-field="fields.serial"] .field-error')).toHaveText(
      'Please fill this in.',
    );
    await expect(form(visitor).getByLabel('Message', { exact: false })).toHaveValue(
      'How much is it?\nThank you.',
    );
    await serial.fill('SN-42');
    await send(visitor);
    await expect(visitor.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
  } finally {
    await context.close();
    site.stop();
  }

  const mail = await mailTo('parts@e2e.example.com', 'Ada Parts');
  expect(mail.headers.get('reply-to')).toContain('visitor@example.com');
  for (const part of ['Spare parts', 'SN-42', 'Thank you.', `${E2E.site}/en/write-to-us`]) {
    expect(mail.text).toContain(part);
  }
  expect(smtp.mails.some((other) => other.to.includes(DESK))).toBe(false);

  // The link in the mail leads to the inquiry, which knows where the visitor came from and what
  // became of the mail.
  await page.goto(/http:\/\/\S+\/inquiries\/\S+/.exec(mail.text)![0]);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Ada Parts');
  await expect(page.getByText('search.example.com', { exact: true })).toBeVisible();
  await expect(page.getByText('e2e-news', { exact: true })).toBeVisible();
  await expect(page.getByText('first', { exact: true })).toBeVisible();
  const mails = page.locator('[data-inquiry-mails]');
  await expect(mails).toContainText('parts@e2e.example.com');
  await expect(mails).toContainText('Sent');

  await page.locator('#assigneeId').selectOption({ label: E2E.editor.name });
  await save(page);
  await saved(page);
  const assigned = await mailTo(E2E.editor.email, 'Ada Parts');
  expect(assigned.subject).toContain('assigned to you');
  expect(assigned.text).toContain(E2E.admin.name);
});

test('an office and a catalog item lead to the form, and old links still do without a key', async ({
  page,
}) => {
  let site = await startSite();
  try {
    await page.goto(`${E2E.site}/en/network`);
    const berlin = page.locator('.offices > li', { hasText: 'Berlin' });
    await expect(berlin.getByRole('link', { name: 'berlin@example.com' })).toHaveCount(0);
    await berlin.getByRole('link', { name: 'Contact this office' }).click();
    await expect(form(page)).toContainText('To: Berlin head office');
    await form(page).getByLabel('Subject').selectOption('service');
    await fillContact(page, 'Ben Office');
    await send(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
    expect((await mailTo(DESK, 'Ben Office')).text).toContain('Berlin head office');

    await page.goto(`${E2E.site}/en/goods/water-pumps/pump-a100`);
    const name = await page.getByRole('heading', { level: 1 }).innerText();
    await page.getByRole('link', { name: 'Inquire about this item' }).click();
    await expect(form(page)).toContainText(name);
    await form(page).getByLabel('Subject').selectOption('service');
    await fillContact(page, 'Cem Item');
    await send(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
    expect((await mailTo(DESK, 'Cem Item')).text).toContain(name);
  } finally {
    site.stop();
  }

  site = await startSite('');
  try {
    await page.goto(`${E2E.site}/en/network`);
    const berlin = page.locator('.offices > li', { hasText: 'Berlin' });
    await expect(berlin.getByRole('link', { name: 'berlin@example.com' })).toBeVisible();
    expect((await page.goto(`${E2E.site}/inquiry?locale=en`))?.status()).toBe(404);
    await page.goto(`${E2E.site}/en/write-to-us`);
    await expect(page.getByRole('heading', { name: 'Ask us' })).toBeVisible();
    await expect(form(page)).toHaveCount(0);
  } finally {
    site.stop();
  }
});

test('an inquiry whose answer was lost is sent again without making two of it', async ({
  page,
}) => {
  // Stands between the frontend and the CMS, and loses the answer to the first inquiry.
  let lost = 0;
  const line = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      void (async () => {
        // `fetch` sets these two itself.
        const headers = Object.fromEntries(
          Object.entries(request.headers).filter(
            ([name]) => name !== 'host' && name !== 'connection',
          ),
        );
        const answer = await fetch(`${E2E.cms}${request.url}`, {
          method: request.method!,
          headers: headers as Record<string, string>,
          ...(chunks.length > 0 && { body: Buffer.concat(chunks) }),
        });
        const body = Buffer.from(await answer.arrayBuffer());
        if (request.method === 'POST' && request.url!.endsWith('/inquiries') && lost++ === 0) {
          request.socket.destroy();
          return;
        }
        const etag = answer.headers.get('etag');
        response.writeHead(answer.status, {
          'content-type': answer.headers.get('content-type') ?? 'application/json',
          ...(etag && { etag }),
        });
        response.end(body);
      })().catch(() => request.socket.destroy());
    });
  });
  await new Promise<void>((resolve) => line.listen(0, '127.0.0.1', () => resolve()));
  const site = await startSite(formKey, `http://127.0.0.1:${(line.address() as AddressInfo).port}`);
  try {
    await page.goto(`${E2E.site}/inquiry?locale=en`);
    await form(page).getByLabel('Subject').selectOption('service');
    await fillContact(page, 'Eve Twice');
    await send(page);
    await expect(page.getByRole('alert')).toHaveText(
      'We did not get a confirmation. Please press “Send inquiry” once more: it will not arrive twice.',
    );
    await send(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
    expect(lost).toBe(2);
  } finally {
    site.stop();
    line.closeAllConnections();
    await new Promise((resolve) => line.close(resolve));
  }
  await mailTo(DESK, 'Eve Twice');
  await logIn(page, E2E.admin);
  await page.goto('/inquiries?status=all&q=Eve+Twice');
  await expect(page.locator('main table tbody tr')).toHaveCount(1);
});

test('what the spam trap caught is told about once it is taken out', async ({ page }) => {
  const site = await startSite();
  try {
    await page.goto(`${E2E.site}/inquiry?locale=en`);
    const trap = form(page).locator('input[name="leave-empty"]');
    await expect(trap).toHaveAttribute('autocomplete', 'off');
    await trap.evaluate((input: HTMLInputElement) => (input.value = 'filled in by a program'));
    await form(page).getByLabel('Subject').selectOption('service');
    await fillContact(page, 'Finn Trapped');
    await send(page);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
  } finally {
    site.stop();
  }
  await logIn(page, E2E.admin);
  await page.goto('/inquiries?status=spam&q=Finn');
  await page.locator('main table tbody tr').getByRole('link').click();
  await expect(page.locator('[data-inquiry-mails]')).toContainText('No mail was sent');
  await page.locator('#status').selectOption('new');
  await save(page);
  await saved(page);
  await expect(page.getByText('so it is kept')).toBeVisible();
  await mailTo(DESK, 'Finn Trapped');
  for (const status of ['spam', 'in_progress']) {
    await page.locator('#status').selectOption(status);
    const stored = page.waitForResponse((answer) => answer.request().method() === 'POST');
    await save(page);
    await stored;
    await page.reload();
    await expect(page.locator('#status')).toHaveValue(status);
  }
  await expect(page.locator('[data-inquiry-mails] a')).toHaveCount(1);
  await mailTo(DESK, 'Finn Trapped');
});

test('Turnstile guards the form, and the policy opens only where the widget is', async ({
  page,
  browser,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/inquiries/settings');
  await page.locator('#turnstileSiteKey').fill('0x4AAAAAAAe2e');
  await page.locator('#turnstileSecret').fill('e2e-turnstile-secret');
  await page
    .locator('form[action="?/turnstile"]')
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  await expect(page.getByRole('status')).toContainText('saved');

  const site = await startSite();
  const context = await browser.newContext({ locale: 'en-US' });
  try {
    const visitor = await context.newPage();
    // Cloudflare's script, replaced: it writes the token the test wants into the widget.
    let given = 'bad';
    await context.route('https://challenges.cloudflare.com/**', (route) =>
      route.fulfill({
        contentType: 'text/javascript',
        body: `document.querySelector('.cf-turnstile').innerHTML =
          '<input type="hidden" name="cf-turnstile-response" value="${given}">';`,
      }),
    );
    const home = await visitor.goto(`${E2E.site}/en/network`);
    expect(home!.headers()['content-security-policy']).not.toContain('cloudflare');
    const answer = await visitor.goto(`${E2E.site}/inquiry?locale=en`);
    const policy = answer!.headers()['content-security-policy']!;
    expect(policy).toMatch(/script-src [^;]*https:\/\/challenges\.cloudflare\.com/);
    expect(policy).toMatch(/frame-src [^;]*https:\/\/challenges\.cloudflare\.com/);

    const token = form(visitor).locator('input[name="cf-turnstile-response"]');
    await expect(token).toHaveValue('bad');
    await form(visitor).getByLabel('Subject').selectOption('service');
    await fillContact(visitor, 'Dee Robot');
    given = 'good';
    await send(visitor);
    await expect(visitor.getByRole('alert')).toContainText('check against robots failed');
    await expect(token).toHaveValue('good');
    await send(visitor);
    await expect(visitor.getByRole('heading', { level: 1 })).toHaveText('Inquiry sent');
  } finally {
    await context.close();
    site.stop();
  }
  await mailTo(DESK, 'Dee Robot');
});

// End-to-end tests of sending mail and of resetting a password by mail (chapter 12,
// docs/adr/0043), against the instance the earlier spec files set up. The mail server runs in the
// test process; addresses are fictional.
import { expect, test, type Page } from '@playwright/test';
import { FakeSmtp } from '../apps/cms/src/lib/server/mail/fake-smtp.ts';
import { totpCode } from '../apps/cms/src/lib/server/security/totp.ts';
import { createPool } from '../packages/db/src/index.ts';
import { answerConfirm } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { expectToast, expectToastWith } from './toast.ts';

test.describe.configure({ mode: 'serial' });

const SMTP_LOGIN = { user: 'cms@e2e.example.com', password: 'e2e smtp password' };
const MAIL_USER = {
  email: 'mail-user@e2e.example.com',
  name: 'E2E Mail User',
  password: 'e2e first password',
};
const SENT = /If there is an active account with this address/;

const smtp = new FakeSmtp({ port: E2E.smtpPort, login: SMTP_LOGIN });

test.beforeAll(() => smtp.start());
test.afterAll(() => smtp.stop());

/** One statement on the instance's own database, to move its clock. */
async function query(text: string, values: unknown[] = []): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    await pool.query(text, values);
  } finally {
    await pool.end();
  }
}

const log = (page: Page) => page.locator('main table tbody tr');

/** The newest mail to an address once there are `count` of that subject. */
async function mailTo(address: string, subject: string, count: number) {
  const matching = () =>
    smtp.mails.filter((mail) => mail.to.includes(address) && mail.subject.startsWith(subject));
  await expect.poll(() => matching().length, { timeout: 20_000 }).toBe(count);
  return matching().at(-1)!;
}

const linkIn = (text: string) => /http:\/\/\S+\/reset-password\?token=\S+/.exec(text)![0];

async function askForLink(page: Page, email: string) {
  await page.goto('/forgot-password');
  await page.locator('#email').fill(email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByRole('status')).toHaveText(SENT);
}

async function enterPassword(page: Page, password: string, repeat = password) {
  await page.locator('#password').fill(password);
  await page.locator('#repeat').fill(repeat);
  await page.getByRole('button', { name: 'Save new password' }).click();
}

test('without SMTP there is no way to reset a password by mail', async ({ page }) => {
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Forgot your password?' })).toHaveCount(0);
  expect((await page.goto('/forgot-password'))?.status()).toBe(404);
  const asked = await page.request.post('/forgot-password', {
    headers: { origin: E2E.cms },
    form: { email: E2E.admin.email },
  });
  expect(asked.status()).toBe(404);
});

test('the admin sets up SMTP and sends test mails', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.goto('/settings/email');
  await expect(page.getByText('No mails yet.')).toBeVisible();
  // There is nothing to test before the settings are saved.
  await expect(page.getByRole('button', { name: 'Send test mail' })).toHaveCount(0);
  await page.locator('#host').fill('127.0.0.1');
  await page.locator('#port').fill(String(E2E.smtpPort));
  await page.locator('#security').selectOption('none');
  await page.locator('#username').fill(SMTP_LOGIN.user);
  await page.locator('#password').fill('a wrong password');
  await page.locator('#fromAddress').fill('cms@e2e.example.com');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToast(page, 'Saved.');

  // Saved first, tested later: the mail server refuses the password, and the page says so.
  await expect(page.locator('#to')).toHaveValue(E2E.admin.email);
  await page.locator('#to').fill('inbox@e2e.example.com');
  await page.getByRole('button', { name: 'Send test mail' }).click();
  await expectToastWith(page, 'Logging in to the mail server failed');
  // What the server itself said stays on the page.
  await expect(page.locator('#result-details')).toContainText('535 5.7.8 bad login');
  await expect(log(page)).toHaveCount(1);
  expect(smtp.mails).toHaveLength(0);

  // Corrected and saved once more; the password is not shown again.
  await page.locator('#password').fill(SMTP_LOGIN.password);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToast(page, 'Saved.');
  await expect(page.locator('#password')).toHaveValue('');
  // The address of the last try is still there. What is typed above but not saved is neither used
  // for the test nor lost by it.
  await expect(page.locator('#to')).toHaveValue('inbox@e2e.example.com');
  await page.locator('#host').fill('unsaved.example.com');
  await page.getByRole('button', { name: 'Send test mail' }).click();
  await expectToastWith(page, 'The mail server accepted the test mail.');
  await expect(page.locator('#to')).toHaveValue('inbox@e2e.example.com');
  await expect(page.locator('#host')).toHaveValue('unsaved.example.com');
  expect(smtp.mails).toMatchObject([
    {
      from: 'cms@e2e.example.com',
      to: ['inbox@e2e.example.com'],
      subject: 'Test mail: localhost:4173',
    },
  ]);

  // The log and its filter.
  await expect(log(page)).toHaveCount(2);
  await expect(log(page).first()).toContainText('Test mail');
  await expect(log(page).first()).toContainText('Sent');
  await page.getByRole('link', { name: 'Failed only' }).click();
  await expect(log(page)).toHaveCount(1);
  await log(page).getByRole('link').click();
  await expect(page.getByRole('heading', { name: 'Mail details' })).toBeVisible();
  await expect(page.locator('main dl')).toContainText('535 5.7.8 bad login');
  // A test is repeated with its own button, not resent.
  await expect(page.getByRole('button', { name: 'Send again' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Back to email settings' }).click();
  await expect(log(page)).toHaveCount(2);
  await page.getByRole('link', { name: 'Failed only' }).click();
  await expect(log(page)).toHaveCount(1);
  await page.getByRole('link', { name: 'All', exact: true }).click();
  await expect(log(page)).toHaveCount(2);
});

test('a mail that failed shows in the system status and is sent again from the log', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/users/new');
  await page.locator('input[name=email]').fill(MAIL_USER.email);
  await page.locator('input[name=displayName]').fill(MAIL_USER.name);
  await page.locator('input[name=password]').fill('e2e initial password');
  await page.locator('select[name=roleId]').selectOption({ label: 'Editor' });
  await page.locator('select[name=locale]').selectOption('en');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('User created.')).toBeVisible();

  // The admin sets another password; the mail server refuses the notice for good.
  smtp.options.reply = (command) =>
    command === 'RCPT' ? '550 5.1.1 mailbox is closed' : undefined;
  await page.locator('#password').fill(MAIL_USER.password);
  await page.getByRole('button', { name: 'Reset password' }).click();
  await expect(page.getByText('Password reset. All sessions')).toBeVisible();
  const failed = log(page).filter({ hasText: 'Password change notice' });
  await expect(async () => {
    await page.goto('/settings/email?mails=failed');
    await expect(failed).toHaveCount(1, { timeout: 500 });
  }).toPass({ timeout: 20_000 });
  await expect(failed).toContainText(MAIL_USER.email);
  await expect(failed).toContainText('The mail server refused the recipient address');
  await page.goto('/about');
  await expect(page.getByText('Mails failed to send in the last 24 hours')).toBeVisible();
  await expect(page.getByText('Last 24 hours: 0 sent, 1 failed, 0 pending')).toBeVisible();

  smtp.options.reply = undefined;
  await page.goto('/settings/email?mails=failed');
  await failed.getByRole('link').click();
  await expect(page.locator('main dl')).toContainText('550 5.1.1 mailbox is closed');
  const original = page.url();
  await page.getByRole('button', { name: 'Send again' }).click();
  await expect(page).not.toHaveURL(original);
  await expect(page.locator('main dl')).toContainText('Resend of');
  const mail = await mailTo(MAIL_USER.email, 'Your password was changed', 1);
  expect(mail.text).toContain('An administrator set a new password');
  await expect(async () => {
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Mail details' })).toContainText('Sent', {
      timeout: 500,
    });
  }).toPass({ timeout: 10_000 });
  // Once is enough.
  await page.goto(original);
  await expect(page.getByRole('heading', { name: 'Mail details' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send again' })).toHaveCount(0);
});

test('the log has pages, and all failed mails are sent again at once', async ({ page }) => {
  const write = (recipients: string, count: number, status: string, age: string) =>
    query(
      `insert into notification_log (kind, recipient, locale, params, status, created_at)
       select 'password_changed', $1 || g || '@e2e.example.com', 'en',
         '{"by":"self","at":"2026-12-16T08:00:00.000Z"}', $2, now() - $4::interval
       from generate_series(1, $3::int) g`,
      [recipients, status, count, age],
    );
  await write('old', 60, 'sent', '2 days');
  await write('again', 3, 'failed', '3 days');
  try {
    await logIn(page, E2E.admin);
    await page.goto('/settings/email');
    await expect(log(page)).toHaveCount(50);
    await page.getByRole('link', { name: 'Next' }).click();
    await expect(page.getByText('2 / 2')).toBeVisible();
    await expect(log(page).last()).toContainText('again');
    await page.getByRole('link', { name: 'Previous' }).click();
    await expect(page.getByText('1 / 2')).toBeVisible();

    await page.getByRole('link', { name: 'Failed only' }).click();
    await expect(page).toHaveURL(/\?mails=failed$/);
    const button = page.getByRole('button', { name: 'Send all failed again' });
    await button.click();
    await answerConfirm(page);
    // The notice of the test before was sent again, and the test mail is none to repeat.
    await expectToastWith(
      page,
      'Mails to be sent again: 3.',
      'they were sent again before: 1.',
      'test mails are not sent again: 1.',
    );
    await expect(page).toHaveURL(/\?mails=failed$/);
    for (const name of ['again1', 'again2', 'again3']) {
      await mailTo(`${name}@e2e.example.com`, 'Your password was changed', 1);
    }
    await button.click();
    await answerConfirm(page);
    await expectToastWith(page, 'There is nothing to send again.');
    expect(smtp.mails.filter((mail) => mail.to[0]!.startsWith('again'))).toHaveLength(3);
  } finally {
    await query(`delete from notification_log where recipient ~ '^(old|again)[0-9]+@'`);
  }
});

test('a forgotten password is reset with the link in the mail', async ({ page, browser }) => {
  test.setTimeout(90_000);
  const elsewhere = await browser.newContext({ baseURL: E2E.cms, locale: 'en-US' });
  try {
    // The account is logged in on another device.
    const other = await elsewhere.newPage();
    await logIn(other, MAIL_USER);

    await page.goto('/login');
    await page.getByRole('link', { name: 'Forgot your password?' }).click();
    await expect(page).toHaveURL(`${E2E.cms}/forgot-password`);
    // The same words whether or not there is an account.
    await page.locator('#email').fill('nobody@e2e.example.com');
    await page.getByRole('button', { name: 'Send reset link' }).click();
    await expect(page.getByRole('status')).toHaveText(SENT);
    const unknown = await page.getByRole('status').textContent();
    await askForLink(page, MAIL_USER.email);
    expect(await page.getByRole('status').textContent()).toBe(unknown);

    const mail = await mailTo(MAIL_USER.email, 'Reset your password', 1);
    const link = linkIn(mail.text);
    expect(link.startsWith(`${E2E.cms}/reset-password?token=`)).toBe(true);
    expect(mail.html).toContain(link);
    expect(smtp.mails.some((m) => m.to.includes('nobody@e2e.example.com'))).toBe(false);

    const opened = await page.goto(link);
    expect(opened!.headers()['cache-control']).toBe('no-store');
    await expect(page.getByText(`Account: ${MAIL_USER.email}`)).toBeVisible();
    await enterPassword(page, 'e2e second password', 'something different');
    await expect(page.getByText('The two passwords are not the same.')).toBeVisible();
    // Nothing happened yet.
    await other.goto('/account');
    await expect(other).toHaveURL(`${E2E.cms}/account`);
    MAIL_USER.password = 'e2e second password';
    await enterPassword(page, MAIL_USER.password);
    await expect(page).toHaveURL(`${E2E.cms}/login?reset=done`);
    await expect(page.getByRole('status')).toHaveText(
      'Your password has been reset. Log in with the new one.',
    );

    // Logged out everywhere; the new password works, and the notice arrives.
    await other.goto('/account');
    await expect(other).toHaveURL(/\/login\?next=/);
    await page.locator('#email').fill(MAIL_USER.email);
    await page.locator('#password').fill(MAIL_USER.password);
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page).toHaveURL(`${E2E.cms}/`);
    const notice = await mailTo(MAIL_USER.email, 'Your password was changed', 2);
    expect(notice.text).toContain('was reset with a link sent by mail');

    // The link is used up.
    await page.goto(link);
    await expect(page.getByRole('status')).toHaveText(/This link no longer works/);
    await expect(page.locator('#password')).toHaveCount(0);
  } finally {
    await elsewhere.close();
  }
});

test('two-step verification still asks for its code, and old links do not work', async ({
  page,
  browser,
}) => {
  test.setTimeout(90_000);
  await logIn(page, MAIL_USER);
  await page.goto('/account');
  await page.getByRole('button', { name: 'Set up' }).click();
  const secret = ((await page.locator('code').textContent()) ?? '').trim();
  const step = Math.floor(Date.now() / 30_000);
  await page.locator('#totp-code').fill(totpCode(secret, step));
  await page.getByRole('button', { name: 'Turn on' }).click();
  await expect(page.getByText('Two-step verification is on.')).toBeVisible();

  const elsewhere = await browser.newContext({ baseURL: E2E.cms, locale: 'en-US' });
  try {
    const visitor = await elsewhere.newPage();
    await askForLink(visitor, MAIL_USER.email);
    const replaced = linkIn((await mailTo(MAIL_USER.email, 'Reset your password', 2)).text);
    await askForLink(visitor, MAIL_USER.email);
    const link = linkIn((await mailTo(MAIL_USER.email, 'Reset your password', 3)).text);
    await visitor.goto(replaced);
    await expect(visitor.getByRole('status')).toHaveText(/This link no longer works/);

    // Over while its form is open.
    await visitor.goto(link);
    await expect(visitor.locator('#password')).toBeVisible();
    await query(`update password_resets set expires_at = now() where used_at is null`);
    await enterPassword(visitor, 'e2e third password');
    await expect(visitor.getByRole('status')).toHaveText(/This link no longer works/);
    await visitor.getByRole('link', { name: 'Request a new link' }).click();
    await expect(visitor).toHaveURL(`${E2E.cms}/forgot-password`);

    // An hour later the account may ask again.
    await query(`update password_resets set created_at = created_at - interval '61 minutes'`);
    await askForLink(visitor, MAIL_USER.email);
    await visitor.goto(linkIn((await mailTo(MAIL_USER.email, 'Reset your password', 4)).text));
    MAIL_USER.password = 'e2e third password';
    await enterPassword(visitor, MAIL_USER.password);
    await expect(visitor).toHaveURL(`${E2E.cms}/login?reset=done`);
    await visitor.locator('#email').fill(MAIL_USER.email);
    await visitor.locator('#password').fill(MAIL_USER.password);
    await visitor.getByRole('button', { name: 'Log in' }).click();
    await expect(visitor.locator('#code')).toBeVisible();
    await visitor.goto('/account');
    await expect(visitor).toHaveURL(/\/login\?next=/);
    // The code of the enrolment cannot be used twice; the next one can.
    await visitor.locator('#code').fill(totpCode(secret, Math.floor(Date.now() / 30_000) + 1));
    await visitor.getByRole('button', { name: 'Verify' }).click();
    // The page asked for before the code opens once the code is accepted.
    await expect(visitor).toHaveURL(`${E2E.cms}/account`);
    await expect(visitor.getByRole('button', { name: 'Turn off' })).toBeVisible();
  } finally {
    await elsewhere.close();
  }
});

test('an address may ask 10 times in 10 minutes, and without SMTP the entry is gone', async ({
  page,
  browser,
}) => {
  const ask = () =>
    page.request.post('/forgot-password', {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: { email: 'nobody@e2e.example.com' },
    });
  // Five requests were made above.
  const answers: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    answers.push(((await (await ask()).json()) as { type: string }).type);
  }
  expect(answers).toEqual([...Array.from({ length: 5 }, () => 'success'), 'failure']);
  await page.goto('/forgot-password');
  await page.locator('#email').fill(MAIL_USER.email);
  await page.getByRole('button', { name: 'Send reset link' }).click();
  await expect(page.getByText(/Too many requests\. Try again in \d+ minutes\./)).toBeVisible();

  const admin = await browser.newContext({ baseURL: E2E.cms, locale: 'en-US' });
  try {
    const settings = await admin.newPage();
    await logIn(settings, E2E.admin);
    await settings.goto('/settings/email');
    await settings.getByRole('button', { name: 'Remove SMTP settings' }).click();
    await expect(settings.getByRole('button', { name: 'Send test mail' })).toHaveCount(0);
    // The log stays.
    await expect(log(settings).first()).toBeVisible();
  } finally {
    await admin.close();
  }
  await page.goto('/login');
  await expect(page.getByRole('button', { name: 'Log in' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Forgot your password?' })).toHaveCount(0);
  expect((await page.goto('/forgot-password'))?.status()).toBe(404);
});

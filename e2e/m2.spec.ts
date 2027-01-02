// End-to-end tests of the M2 items (chapter 28, docs/adr/0018–0025), against the same
// instance as m1.spec.ts. Playwright runs the files in name order in one worker, so the admin
// and editor accounts from m1.spec.ts exist here.
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import type { Network } from '../packages/cms-client/src/contract.ts';
import { systemStatusSchema, type SystemStatus } from '../packages/cms-client/src/manage.ts';
import { createPool } from '../packages/db/src/index.ts';
import { acceptConfirms, answerConfirm } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { expectToastWith } from './toast.ts';

test.describe.configure({ mode: 'serial' });

/** A backup file placed in the instance's backups folder (taking a real one needs pg_dump). */
const BACKUP = 'manual-20261128-120000Z.dump';

test.beforeAll(async () => {
  await writeFile(join(E2E.backupsDir, BACKUP), 'PGDMP fake backup for the e2e tests');
});

test('the editor cannot see, start, download or delete backups, in the UI or the API', async ({
  page,
}) => {
  await logIn(page, E2E.editor);
  expect((await page.goto('/settings/backups'))?.status()).toBe(403);
  expect((await page.request.get(`/settings/backups/${BACKUP}`)).status()).toBe(403);
  for (const action of ['?/run', '?/settings', '?/delete']) {
    const response = await page.request.post(`/settings/backups${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: { name: BACKUP, time: '04:00', keepDaily: '7', keepWeekly: '4' },
    });
    expect(response.status(), action).toBe(403);
  }
  // Nothing was removed.
  expect(await readFile(join(E2E.backupsDir, BACKUP), 'utf8')).toContain('PGDMP');
});

test('the admin changes the schedule, downloads and deletes a backup', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.goto('/settings');
  await page.getByRole('link', { name: 'Backups', exact: true }).click();
  await expect(page).toHaveURL(`${E2E.cms}/settings/backups`);
  await expect(page.getByText('Every day at 03:00 UTC')).toBeVisible();

  await page.locator('input[name=time]').fill('04:30');
  await page.locator('input[name=keepDaily]').fill('10');
  // The page has a second form, the off-site backup's (docs/adr/0032).
  await page.locator('form[action="?/settings"]').getByRole('button', { name: 'Save' }).click();
  await expectToastWith(page, 'Saved; the backup schedule is updated.');
  await expect(page.getByText('Every day at 04:30 UTC')).toBeVisible();
  await expect(page.getByText('The latest 10 daily backups are kept')).toBeVisible();
  // The settings are part of the exported instance configuration.
  const config = await (await page.request.get('/settings/config/download')).text();
  expect(config).toContain(
    'backups:\n  enabled: true\n  time: 04:30\n  keepDaily: 10\n  keepWeekly: 4\n',
  );

  const row = page.getByRole('row').filter({ hasText: BACKUP });
  await expect(row).toBeVisible();
  const download = page.waitForEvent('download');
  await row.getByRole('link', { name: 'Download' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(BACKUP);
  expect(await readFile(await file.path(), 'utf8')).toBe('PGDMP fake backup for the e2e tests');

  await row.getByRole('button', { name: 'Delete' }).click();
  await answerConfirm(page);
  await expectToastWith(page, 'Backup deleted.');
  await expect(page.getByRole('row').filter({ hasText: BACKUP })).toHaveCount(0);
  expect((await page.request.get(`/settings/backups/${BACKUP}`)).status()).toBe(404);
});

test('a published page changes only when published, and a rollback only fills the working copy', async ({
  page,
}) => {
  await acceptConfirms(page);
  // A Delivery Token to read what the frontend gets.
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const issue = page.locator('form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e working copies');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxd_/);
  const liveHero = async () => {
    const response = await page.request.get('/api/delivery/v1/pages/home?locale=en', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status()).toBe(200);
    return ((await response.json()) as { blocks: { data: { title: string } }[] }).blocks[0]!.data
      .title;
  };
  expect(await liveHero()).toBe('Notes from an end-to-end test');

  // The editor changes the published home page (from m1.spec.ts) and saves.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await page.goto('/pages');
  await page.getByRole('link', { name: 'Welcome' }).click();
  const heroTitle = page
    .getByRole('region', { name: 'Blocks' })
    .getByLabel('Title', { exact: true });
  await heroTitle.fill('Edited after publishing');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToastWith(page, 'Saved as unpublished changes');
  // Shown in the status bar and on the language tab.
  const changes = page.getByText('Unpublished changes', { exact: true });
  await expect(changes).toHaveCount(2);
  // Chapter 28: saved, but the frontend still gets the published version.
  expect(await liveHero()).toBe('Notes from an end-to-end test');

  // Published: now it is live, and the history has a snapshot more.
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expectToastWith(page, 'Saved and published.');
  expect(await liveHero()).toBe('Edited after publishing');
  const history = page.getByRole('region', { name: 'Version history' });
  const load = history.getByRole('button', { name: 'Load into working copy' });
  await expect(load).toHaveCount(2);

  // Rolling back to the first version only fills the working copy.
  await load.nth(1).click();
  await expectToastWith(page, 'The version was loaded into the working copy');
  await expect(heroTitle).toHaveValue('Notes from an end-to-end test');
  await expect(changes).toHaveCount(2);
  expect(await liveHero()).toBe('Edited after publishing');

  // Published again: the first version is live, and the history keeps all three.
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expectToastWith(page, 'Saved and published.');
  expect(await liveHero()).toBe('Notes from an end-to-end test');
  await expect(load).toHaveCount(3);
});

/** The instance's database (e2e/serve.ts), to bring a scheduled time forward. */
function instanceDatabase() {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  return createPool(url.toString(), 1);
}

/** A scheduled publication's time moved to now, as if the clock had reached it. */
async function bringForward(pageId: string): Promise<void> {
  const pool = instanceDatabase();
  try {
    await pool.query(
      `update pgboss.job set start_after = now() where id = (select job_id from publish_schedules where entity_id = $1)`,
      [pageId],
    );
    await pool.query(`update publish_schedules set publish_at = now() where entity_id = $1`, [
      pageId,
    ]);
  } finally {
    await pool.end();
  }
}

/** State of a pg-boss job. */
async function jobState(jobId: string): Promise<string | undefined> {
  const pool = instanceDatabase();
  try {
    const result = await pool.query<{ state: string }>(
      'select state from pgboss.job where id = $1',
      [jobId],
    );
    return result.rows[0]?.state;
  } finally {
    await pool.end();
  }
}

/** The job a page's scheduled publication currently waits on. */
async function scheduleJob(pageId: string): Promise<string> {
  const pool = instanceDatabase();
  try {
    const result = await pool.query<{ job_id: string }>(
      'select job_id from publish_schedules where entity_id = $1',
      [pageId],
    );
    return result.rows[0]!.job_id;
  } finally {
    await pool.end();
  }
}

test('a scheduled page goes live at its time, a cancelled one never, and writers cannot schedule', async ({
  page,
}) => {
  await acceptConfirms(page);
  // The admin issues a Delivery Token and creates a role that writes pages but may not publish.
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const issue = page.locator('form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e scheduling');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  const delivery = (path: string) =>
    page.request.get(`/api/delivery/v1${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  await page.goto('/users/roles');
  const role = page.locator('form[action="?/create"]');
  await role.locator('input[name=key]').fill('writer');
  await role.locator('input[name=name]').fill('Writer');
  await role.locator('input[name=permission][value="pages.edit"]').check();
  await role.getByRole('button', { name: 'Create role' }).click();
  await expect(page.getByText('Role created.')).toBeVisible();
  const writer = { email: 'writer@e2e.example.com', password: 'e2e writer password' };
  await page.goto('/users/new');
  await page.locator('input[name=email]').fill(writer.email);
  await page.locator('input[name=displayName]').fill('E2E Writer');
  await page.locator('input[name=password]').fill(writer.password);
  await page.locator('select[name=roleId]').selectOption({ label: 'Writer' });
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByText('User created.')).toBeVisible();

  // The editor writes a new page and schedules it two hours ahead (the browser is in UTC).
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Launch notes');
  await page.locator('input[name=slug]').fill('launch-notes');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const editorUrl = page.url();
  const pageId = /\/pages\/([0-9a-f-]{36})/.exec(editorUrl)![1]!;
  const at = new Date(Date.now() + 2 * 60 * 60_000).toISOString().slice(0, 16);
  await page.getByText('Schedule…').click();
  await page.locator('input[name=scheduleAt]').fill(at);
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.getByText(/^Saved and scheduled for /)).toBeVisible();
  await expect(
    page.getByText(/^Goes live at .* \(UTC\), scheduled by E2E Editor\.$/),
  ).toBeVisible();
  // Nothing is online before the time, and the list says it is scheduled.
  expect((await delivery('/pages/launch-notes?locale=en')).status()).toBe(404);
  await page.goto('/pages?status=scheduled');
  await expect(page.getByRole('link', { name: 'Launch notes' })).toBeVisible();
  await expect(page.getByText(/^Scheduled /).first()).toBeVisible();

  // A writer may edit it but neither sees the schedule controls nor gets past the API.
  await page.context().clearCookies();
  await logIn(page, writer);
  await page.goto(editorUrl);
  await expect(page.getByText(/^Goes live at /)).toBeVisible();
  await expect(page.getByText('Schedule…')).toHaveCount(0);
  await expect(page.getByText('Reschedule…')).toHaveCount(0);
  for (const action of ['schedule', 'unschedule']) {
    const response = await page.request.post(`/pages/${pageId}?/${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: {
        locale: 'en',
        title: 'Launch notes',
        slug: 'launch-notes',
        blocks: '[]',
        scheduleAt: at,
        scheduleZone: 'UTC',
      },
    });
    expect(response.status(), action).toBe(403);
  }

  // The time comes (brought forward): the worker publishes it.
  await bringForward(pageId);
  await expect
    .poll(async () => (await delivery('/pages/launch-notes?locale=en')).status(), {
      timeout: 20_000,
    })
    .toBe(200);

  // Another page is scheduled, then the schedule is cancelled: it never goes live.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await page.goto(editorUrl);
  await expect(page.locator('main').getByText('Published', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/^Goes live at /)).toHaveCount(0);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Never shown');
  await page.locator('input[name=slug]').fill('never-shown');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const otherId = /\/pages\/([0-9a-f-]{36})/.exec(page.url())![1]!;
  await page.getByText('Schedule…').click();
  await page.locator('input[name=scheduleAt]').fill(at);
  await page.getByRole('button', { name: 'Schedule', exact: true }).click();
  await expect(page.getByText(/^Saved and scheduled for /)).toBeVisible();
  const job = await scheduleJob(otherId);
  await page.getByText('Reschedule…').click();
  await page.getByRole('button', { name: 'Cancel schedule' }).click();
  await expectToastWith(page, 'The scheduled publication was cancelled.');
  await expect(page.getByText(/^Goes live at /)).toHaveCount(0);
  expect(await jobState(job)).toBe('cancelled');
  expect((await delivery('/pages/never-shown?locale=en')).status()).toBe(404);
});

interface WebhookDelivery {
  id: string;
  event: string;
  status: string;
  attempts: number;
  error: string | null;
}

/** The instance's webhook deliveries, newest first. */
async function webhookDeliveries(): Promise<WebhookDelivery[]> {
  const pool = instanceDatabase();
  try {
    const result = await pool.query<WebhookDelivery>(
      `select id, event, status, attempt_count as attempts, error from webhook_deliveries
       order by created_at desc, id desc`,
    );
    return result.rows;
  } finally {
    await pool.end();
  }
}

/** A webhook delivery by its ID. */
async function webhookDelivery(id: string): Promise<WebhookDelivery> {
  const found = (await webhookDeliveries()).find((d) => d.id === id);
  if (!found) throw new Error(`no webhook delivery ${id}`);
  return found;
}

/** The IDs of every webhook delivery so far: read before an action that writes one. */
async function webhookDeliveryIds(): Promise<string[]> {
  return (await webhookDeliveries()).map((d) => d.id);
}

/**
 * The `event` delivery an action wrote, once it is there: the one delivery of that event whose ID
 * is not in `before` (read before the action). Taking the newest delivery instead can return the
 * previous one, whose status and attempts may already look like the awaited ones.
 */
async function newWebhookDelivery(
  event: string,
  before: readonly string[],
): Promise<WebhookDelivery> {
  const added = async () =>
    (await webhookDeliveries()).filter((d) => d.event === event && !before.includes(d.id));
  await expect.poll(async () => (await added()).length, { timeout: 10_000 }).toBeGreaterThan(0);
  const found = await added();
  expect(found, `one new ${event} delivery`).toHaveLength(1);
  return found[0]!;
}

/**
 * A delivery's next retry brought forward, as if its backoff had passed; once its job waits for
 * the retry (pg-boss marks it right after the failed attempt).
 */
async function retryNow(deliveryId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const pool = instanceDatabase();
        try {
          const result = await pool.query(
            `update pgboss.job set start_after = now() where id = $1 and state = 'retry'`,
            [deliveryId],
          );
          return result.rowCount;
        } finally {
          await pool.end();
        }
      },
      { timeout: 10_000 },
    )
    .toBe(1);
}

interface Relayed {
  headers: IncomingHttpHeaders;
  body: string;
  /** What the example frontend answered. */
  answer: { status: number; body: string } | null;
}

test('webhooks reach the frontend signed, once, after retries and when resent', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await acceptConfirms(page);

  // A receiver in front of the example frontend: passes deliveries on, and can lose the answer
  // (the frontend handled it, the CMS does not know) or refuse with 410.
  let mode: 'pass' | 'lose-answer' | 'gone' = 'pass';
  const relayed: Relayed[] = [];
  const receiver = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const entry: Relayed = {
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
        answer: null,
      };
      relayed.push(entry);
      if (mode === 'gone') {
        res.writeHead(410).end();
        return;
      }
      const forwarded = await fetch(`${E2E.site}/api/bluepax-webhook`, {
        method: 'POST',
        headers: Object.fromEntries(
          Object.entries(req.headers).filter(
            ([name]) => name.startsWith('x-bluepax-') || name === 'content-type',
          ) as [string, string][],
        ),
        body: entry.body,
      });
      entry.answer = { status: forwarded.status, body: await forwarded.text() };
      if (mode === 'lose-answer') res.writeHead(503).end('lost');
      else res.writeHead(entry.answer.status).end(entry.answer.body);
    });
  });
  await new Promise<void>((resolve) => receiver.listen(E2E.receiverPort, '127.0.0.1', resolve));

  // The admin sets up the webhook (local addresses need "Allow private addresses").
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const settings = page.locator('main form[action="?/webhook"]');
  await settings.locator('input[name=webhookUrl]').fill(`${E2E.receiver}/hook`);
  await settings.locator('input[name=allowPrivate]').check();
  await settings.getByRole('button', { name: 'Save' }).click();
  await expectToastWith(page, 'Webhook settings saved.');
  await page.locator('main form[action="?/webhookSecret"]').getByRole('button').click();
  const secret = ((await page.getByTestId('webhook-secret').textContent()) ?? '').trim();
  expect(secret).toMatch(/^bpxw_/);
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e webhooks');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();

  let siteLog = '';
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: token,
      BLUEPAX_WEBHOOK_SECRET: secret,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  site.stdout.on('data', (chunk: Buffer) => {
    siteLog += chunk.toString();
  });
  // Every step pins the delivery it waits for by ID (newWebhookDelivery): the previous one may
  // already have the awaited status or number of attempts.
  const settled = (id: string, status: string) =>
    expect.poll(async () => (await webhookDelivery(id)).status, { timeout: 20_000 }).toBe(status);
  /** What the receiver got for a delivery, in order. */
  const relayedOf = (id: string) =>
    relayed.filter((entry) => entry.headers['x-bluepax-delivery-id'] === id);
  /** A delivery's row in the list on /integration. */
  const deliveryRow = (id: string) =>
    page.locator('main tr').filter({ has: page.locator(`a[href="/integration/webhooks/${id}"]`) });
  const sendTestEvent = () =>
    page.locator('main form[action="?/webhookTest"]').getByRole('button').click();
  try {
    await expect
      .poll(
        () =>
          fetch(`${E2E.site}/en`).then(
            (r) => r.status,
            () => 0,
          ),
        { timeout: 20_000 },
      )
      .toBe(200);

    // A test event: signed, verified by the frontend, listed as delivered.
    let before = await webhookDeliveryIds();
    await sendTestEvent();
    await expect(page.getByText(/^Test event queued/)).toBeVisible();
    const test = await newWebhookDelivery('webhook.test', before);
    await settled(test.id, 'delivered');
    expect(relayedOf(test.id).map((entry) => entry.answer)).toEqual([
      { status: 200, body: '{"ok":true}' },
    ]);
    await expect.poll(() => siteLog).toContain(`[webhook] webhook.test ${test.id}`);
    // Sending it switched the list to all deliveries; a failed one is what it opens with.
    await expect(page).toHaveURL(/\/integration\?deliveries=all$/);
    await page.reload();
    await expect(deliveryRow(test.id).getByText('Delivered')).toBeVisible();
    await deliveryRow(test.id).getByRole('link', { name: 'Details' }).click();
    await page.getByTestId('back-link').click();
    await expect(deliveryRow(test.id)).toBeVisible();
    await page.getByRole('link', { name: 'Failed only' }).click();
    await expect(page.getByText('No failed deliveries.')).toBeVisible();
    await expect(deliveryRow(test.id)).toHaveCount(0);

    // Publishing a page: the frontend drops what it had cached for that page.
    await page.goto(`${E2E.site}/en`);
    await page.goto('/pages');
    await page.getByRole('link', { name: 'Welcome' }).click();
    const heroTitle = page
      .getByRole('region', { name: 'Blocks' })
      .getByLabel('Title', { exact: true });
    await heroTitle.fill('Announced by a webhook');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToastWith(page, 'Saved as unpublished changes');
    before = await webhookDeliveryIds();
    await page.getByRole('button', { name: 'Publish changes' }).click();
    await expectToastWith(page, 'Saved and published.');
    const published = await newWebhookDelivery('content.published', before);
    await settled(published.id, 'delivered');
    const announcements = relayedOf(published.id);
    expect(announcements).toHaveLength(1);
    const payload = JSON.parse(announcements[0]!.body);
    expect(payload).toMatchObject({ event: 'content.published', contentType: 'page' });
    expect(payload.paths).toContain('/en');
    const announced = `[webhook] content.published ${published.id}: `;
    await expect.poll(() => siteLog).toContain(announced);
    const line = siteLog.split('\n').find((l) => l.includes(announced))!;
    expect(Number(/, (\d+) cached responses dropped/.exec(line)?.[1])).toBeGreaterThan(0);

    // The answer is lost: the CMS retries with the same delivery ID, signed anew, and the
    // frontend recognises it as a duplicate.
    mode = 'lose-answer';
    await page.goto('/integration');
    before = await webhookDeliveryIds();
    await sendTestEvent();
    const lost = await newWebhookDelivery('webhook.test', before);
    await expect
      .poll(async () => (await webhookDelivery(lost.id)).attempts, { timeout: 20_000 })
      .toBe(1);
    expect(await webhookDelivery(lost.id)).toMatchObject({
      status: 'pending',
      error: 'http_status',
    });
    await page.reload();
    await expect(deliveryRow(lost.id).getByText('Retrying')).toBeVisible();
    mode = 'pass';
    await retryNow(lost.id);
    await settled(lost.id, 'delivered');
    const attempts = relayedOf(lost.id);
    expect(attempts).toHaveLength(2);
    const [first, retry] = attempts;
    expect(retry!.headers['x-bluepax-signature']).not.toBe(first!.headers['x-bluepax-signature']);
    expect(retry!.answer).toEqual({ status: 200, body: '{"duplicate":true}' });
    expect((await webhookDelivery(lost.id)).attempts).toBe(2);

    // Replayed or forged requests: a duplicate, and a 401.
    const replay = (body: string) =>
      fetch(`${E2E.site}/api/bluepax-webhook`, {
        method: 'POST',
        headers: Object.fromEntries(
          Object.entries(first!.headers).filter(
            ([name]) => name.startsWith('x-bluepax-') || name === 'content-type',
          ) as [string, string][],
        ),
        body,
      });
    expect(await (await replay(first!.body)).json()).toEqual({ duplicate: true });
    expect((await replay(first!.body.replace('webhook.test', 'site.updated'))).status).toBe(401);

    // 410: failed at once, no retry; resent from its page as a new delivery.
    mode = 'gone';
    before = await webhookDeliveryIds();
    await sendTestEvent();
    const gone = await newWebhookDelivery('webhook.test', before);
    await settled(gone.id, 'failed');
    expect(await webhookDelivery(gone.id)).toMatchObject({ attempts: 1, error: 'gone' });
    mode = 'pass';
    await page.goto('/integration');
    await expect(page.getByRole('link', { name: 'Failed only' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    await expect(deliveryRow(gone.id).getByText('Failed')).toBeVisible();
    await expect(deliveryRow(lost.id)).toHaveCount(0);
    // Resent from the list: the new delivery shows, without a jump to the top of the page.
    before = await webhookDeliveryIds();
    await deliveryRow(gone.id).getByRole('button', { name: 'Resend' }).click();
    const again = await newWebhookDelivery('webhook.test', before);
    await expect(deliveryRow(again.id)).toBeVisible();
    await expect(page).toHaveURL(/\/integration\?deliveries=all$/);
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await settled(again.id, 'delivered');
    await page.goto(`/integration/webhooks/${gone.id}`);
    await expect(
      page.getByText('410: the receiver no longer accepts deliveries').first(),
    ).toBeVisible();
    await page.locator('main form[action="?/resend"]').getByRole('button').click();
    await expect(page).not.toHaveURL(new RegExp(gone.id));
    const resent = /\/integration\/webhooks\/([0-9a-f-]{36})/.exec(page.url())![1]!;
    await expect(page.getByRole('link', { name: gone.id })).toBeVisible();
    await settled(resent, 'delivered');
    expect(relayedOf(resent).map((entry) => entry.answer)).toEqual([
      { status: 200, body: '{"ok":true}' },
    ]);
    // The receiver goes away with this test, but later tests keep publishing: from here on the
    // deliveries go to a sink that takes them all, instead of failing and being retried.
    await page.goto('/integration');
    await settings.locator('input[name=webhookUrl]').fill(`${E2E.sink}/hook`);
    await settings.getByRole('button', { name: 'Save' }).click();
    await expectToastWith(page, 'Webhook settings saved.');
  } finally {
    site.kill();
    receiver.closeAllConnections();
    await new Promise((resolve) => receiver.close(resolve));
  }
});

test('editors cannot see or change the webhook', async ({ page }) => {
  await logIn(page, E2E.editor);
  expect((await page.goto('/integration'))?.status()).toBe(403);
  const delivery = (await webhookDeliveries())[0]!;
  expect((await page.goto(`/integration/webhooks/${delivery.id}`))?.status()).toBe(403);
  for (const action of ['webhook', 'webhookSecret', 'webhookTest', 'resend']) {
    const response = await page.request.post(`/integration?/${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: { webhookUrl: 'https://evil.example.com/', id: delivery.id },
    });
    expect(response.status(), action).toBe(403);
  }
});

// ---------------------------------------------------------------------------------------------
// seo (docs/adr/0023)

/** The example frontend with a token, until `stop()`. */
async function startSite(token: string): Promise<{ stop: () => void; log: () => string }> {
  let log = '';
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: token,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const collect = (chunk: Buffer) => {
    log += chunk.toString();
  };
  site.stdout.on('data', collect);
  site.stderr.on('data', collect);
  await expect
    .poll(
      () =>
        fetch(`${E2E.site}/en`).then(
          (r) => r.status,
          () => 0,
        ),
      { timeout: 20_000 },
    )
    .toBe(200);
  return { stop: () => site.kill(), log: () => log };
}

/** Status and Location of a frontend address, without following redirects. */
async function frontend(path: string): Promise<{ status: number; location: string | null }> {
  const response = await fetch(`${E2E.site}${path}`, { redirect: 'manual' });
  return { status: response.status, location: response.headers.get('location') };
}

let seoToken = '';

test('robots and the verification tags are for admins only, in the UI and the API', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  // A token with every scope (delivery:read and events:write) for the frontend.
  await page.goto('/integration');
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e seo');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  seoToken = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(seoToken).toMatch(/^bpxd_/);

  await page.goto('/seo/robots');
  await page.locator('input[name=blockedAiCrawlers][value=GPTBot]').check();
  await page.locator('textarea[name=extra]').fill('User-agent: *\nDisallow: /search');
  await page.getByRole('button', { name: 'Save' }).click();
  await expectToastWith(page, 'Saved.');
  await expect(page.locator('main pre')).toContainText(/User-agent: GPTBot\s+Disallow: \//);

  await page.goto('/seo/verification');
  await page.locator('input[name=google]').fill('e2e-google-verification');
  await page.getByRole('button', { name: 'Save' }).click();
  await expectToastWith(page, 'Saved.');

  // The editor has the SEO area without these two tabs, and the server refuses them.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await page.goto('/seo');
  const tabs = page.getByRole('navigation', { name: 'SEO' });
  await expect(tabs.getByRole('link', { name: 'Redirects' })).toBeVisible();
  await expect(tabs.getByRole('link', { name: 'Robots rules' })).toHaveCount(0);
  await expect(tabs.getByRole('link', { name: 'Site verification' })).toHaveCount(0);
  expect((await page.goto('/seo/robots'))?.status()).toBe(403);
  expect((await page.goto('/seo/verification'))?.status()).toBe(403);
  for (const [path, action, form] of [
    ['/seo/robots', 'robots', { index: 'on', extra: 'User-agent: *\nDisallow: /' }],
    ['/seo/verification', 'verification', { google: 'taken-over' }],
  ] as const) {
    const response = await page.request.post(`${path}?/${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form,
    });
    expect(response.status(), action).toBe(403);
  }
  // Nothing changed.
  const robots = await page.request.get('/api/delivery/v1/seo/robots', {
    headers: { authorization: `Bearer ${seoToken}` },
  });
  expect(await robots.json()).toMatchObject({ index: true, blockedAiCrawlers: ['GPTBot'] });
});

test('moved and deleted content answer 301 and 410, and the redirect table imports CSV', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await acceptConfirms(page);
  expect(seoToken, 'the previous test issues the token').not.toBe('');
  const site = await startSite(seoToken);
  try {
    // The editor publishes a post, then publishes it under another slug.
    await logIn(page, E2E.editor);
    await page.goto('/posts/new');
    await page.locator('input[name=title]').fill('Moving day');
    await page.locator('input[name=slug]').fill('moving-day');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type('A post that moves and is deleted.');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expectToastWith(page, 'Saved and published.');
    expect((await frontend('/en/blog/moving-day')).status).toBe(200);

    await page.locator('input[name=slug]').fill('moved-day');
    await page.getByRole('button', { name: 'Publish changes' }).click();
    const editor = page.url();
    // A 301 from the old address, the visitor's query kept. (The notice of the first
    // publication is still shown, so wait for the frontend instead.)
    await expect
      .poll(() => frontend('/en/blog/moving-day?ref=e2e'))
      .toEqual({ status: 301, location: '/en/blog/moved-day?ref=e2e' });
    expect((await frontend('/en/blog/moved-day')).status).toBe(200);

    // The table lists it as automatic; an import with mistakes changes nothing.
    await page.goto('/seo/redirects');
    const auto = page.locator('main tr').filter({ hasText: '/en/blog/moving-day' });
    await expect(auto.getByText('Automatic')).toBeVisible();
    await expect(auto.getByText('/en/blog/moved-day')).toBeVisible();
    const importCsv = async (content: string) => {
      await page.locator('input[name=file]').setInputFiles({
        name: 'redirects.csv',
        mimeType: 'text/csv',
        buffer: Buffer.from(content),
      });
      await page.getByRole('button', { name: 'Import', exact: true }).click();
    };
    await importCsv(
      'from,to,status\n/old-hello,/en/blog/hello-world,301\n/en/blog/hello-world,/elsewhere,301\n/loop,/loop,301\n',
    );
    await expectToastWith(page, 'The CSV file cannot be imported.');
    await expect(
      page.getByText(/Line 3: the source is the address of published content/),
    ).toBeVisible();
    await expect(page.getByText(/Line 4: it would make a loop/)).toBeVisible();
    expect((await frontend('/old-hello')).status).toBe(404);

    // A good file: a chain in the file collapses, a 410 and another site's URL.
    await importCsv(
      [
        'from,to,status',
        '/Old-Hello/,/older-hello,',
        '/older-hello,/en/blog/hello-world,301',
        '/retired,,410',
        '/partner,https://partner.example.com/welcome,301',
      ].join('\r\n'),
    );
    await expect(page.getByText(/^Imported 4 rows: 4 new/)).toBeVisible();
    expect(await frontend('/old-hello')).toEqual({
      status: 301,
      location: '/en/blog/hello-world',
    });
    expect(await frontend('/older-hello')).toEqual({
      status: 301,
      location: '/en/blog/hello-world',
    });
    expect((await frontend('/retired')).status).toBe(410);
    expect(await frontend('/partner?ref=e2e')).toEqual({
      status: 301,
      location: 'https://partner.example.com/welcome?ref=e2e',
    });

    // Deleting the post: its address and the redirect to it answer 410.
    await page.goto(editor);
    await page.getByRole('button', { name: 'Delete post' }).click();
    await expectToastWith(page, 'The post was deleted.');
    expect((await frontend('/en/blog/moved-day')).status).toBe(410);
    expect((await frontend('/en/blog/moving-day')).status).toBe(410);
    await page.goto('/seo/redirects?status=410');
    await expect(page.locator('main tr').filter({ hasText: '/en/blog/moved-day' })).toBeVisible();
    await expect(page.locator('main tr').filter({ hasText: '/en/blog/moving-day' })).toBeVisible();

    // The CSV export lists the table.
    const exportCsv = async () => {
      const exported = await page.request.get('/seo/redirects/export');
      expect(exported.headers()['content-type']).toContain('text/csv');
      return exported.text();
    };
    const csv = await exportCsv();
    expect(csv).toContain('/older-hello,/en/blog/hello-world,301');
    expect(csv).toContain('/en/blog/moved-day,,410');

    // A percent sign in an address survives the edit form and a round trip (docs/adr/0090).
    await page.goto('/seo/redirects/new');
    await page.locator('input[name=from]').fill('/sale-50%25');
    await page.locator('input[name=to]').fill('/sku-%2541');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page).toHaveURL(/\/seo\/redirects\?saved/);
    await page.getByRole('link', { name: '/sale-50%', exact: true }).click();
    await expect(page.locator('input[name=from]')).toHaveValue('/sale-50%25');
    await expect(page.locator('input[name=to]')).toHaveValue('/sku-%2541');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page).toHaveURL(/\/seo\/redirects\?saved/);
    const written = await exportCsv();
    expect(written).toContain('/sale-50%25,/sku-%2541,301');
    await importCsv(written);
    await expect(page.getByText(/^Imported \d+ rows: 0 new/)).toBeVisible();
    expect(await exportCsv()).toBe(written);
    expect(await frontend('/sale-50%25')).toEqual({ status: 301, location: '/sku-%2541' });
    // A quote that is not closed: nothing of the file is taken over.
    await importCsv('from,to,status\n/sale-50%25,/changed,301\n/last,/end,"301');
    await expect(page.getByText(/Line 3: a quote is not closed/)).toBeVisible();
    expect(await exportCsv()).toBe(written);
  } finally {
    site.stop();
  }
});

test('the example frontend serves the SEO files and reports its 404s to the 404 log', async ({
  page,
}) => {
  test.setTimeout(90_000);
  expect(seoToken, 'the first seo test issues the token').not.toBe('');
  const site = await startSite(seoToken);
  try {
    const text = async (path: string) => {
      const response = await fetch(`${E2E.site}${path}`);
      expect(response.status, path).toBe(200);
      return { type: response.headers.get('content-type') ?? '', body: await response.text() };
    };
    const robots = await text('/robots.txt');
    expect(robots.type).toContain('text/plain');
    expect(robots.body).toContain('User-agent: GPTBot\nDisallow: /');
    expect(robots.body).toContain('Disallow: /search');
    expect(robots.body).toContain(`Sitemap: ${E2E.site}/sitemap.xml`);

    const index = await text('/sitemap.xml');
    expect(index.type).toContain('application/xml');
    expect(index.body).toContain(`<loc>${E2E.site}/sitemaps/page-1.xml</loc>`);
    expect(index.body).toContain(`<loc>${E2E.site}/sitemaps/post-1.xml</loc>`);
    const posts = await text('/sitemaps/post-1.xml');
    expect(posts.body).toContain(`<loc>${E2E.site}/en/blog/hello-world</loc>`);
    expect(posts.body).not.toContain('moved-day');

    const llms = await text('/llms.txt');
    expect(llms.body).toMatch(/^# E2E Blog\n/);
    expect(llms.body).toContain(`[Hello world](${E2E.site}/en/blog/hello-world)`);

    const feed = await text('/en/feed.xml');
    expect(feed.type).toContain('application/rss+xml');
    expect(feed.body).toContain('<title>Hello world</title>');
    expect((await frontend('/xx/feed.xml')).status).toBe(404);

    await page.goto(`${E2E.site}/en`);
    await expect(page.locator('meta[name=google-site-verification]')).toHaveAttribute(
      'content',
      'e2e-google-verification',
    );
    await expect(page.locator('link[type="application/rss+xml"]')).toHaveAttribute(
      'href',
      '/en/feed.xml',
    );

    // A 404 of the frontend reaches the 404 log (sent in a batch within 10 seconds).
    const missing = await fetch(`${E2E.site}/en/never-was-here?from=e2e`, {
      headers: { referer: 'https://links.example.com/page', 'user-agent': 'E2E crawler' },
    });
    expect(missing.status).toBe(404);
    await logIn(page, E2E.editor);
    await expect
      .poll(
        async () => {
          await page.goto('/seo/not-found?days=1');
          return page.locator('main tr').filter({ hasText: '/en/never-was-here' }).count();
        },
        { timeout: 30_000, intervals: [2000] },
      )
      .toBe(1);
    const row = page.locator('main tr').filter({ hasText: '/en/never-was-here' });
    await expect(row.getByText('links.example.com')).toBeVisible();
    await expect(row.getByText('E2E crawler')).toBeVisible();

    // From the log to a redirect: the source is filled in.
    await row.getByRole('link', { name: 'Add 301' }).click();
    await expect(page.locator('input[name=from]')).toHaveValue('/en/never-was-here');
    await page.locator('input[name=to]').fill('/en');
    await page.getByRole('button', { name: 'Save' }).click();
    await expectToastWith(page, 'Redirect saved.');
    expect(await frontend('/en/never-was-here')).toEqual({ status: 301, location: '/en' });
    expect(site.log()).not.toContain('[404] reports');
  } finally {
    site.stop();
  }
});

test('visitors search the published content of the example frontend in English and Chinese', async ({
  page,
}) => {
  test.setTimeout(90_000);
  expect(seoToken, 'the first seo test issues the token').not.toBe('');
  const site = await startSite(seoToken);
  try {
    // The editor publishes an English post, then saves a change without publishing it.
    await logIn(page, E2E.editor);
    await page.goto('/posts/new');
    await page.locator('input[name=title]').fill('Marmalade notes');
    await page.locator('input[name=slug]').fill('marmalade-notes');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
    const body = page.locator('.ProseMirror').first();
    await body.click();
    await page.keyboard.type('Bitter oranges make the best marmalade.');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expectToastWith(page, 'Saved and published.');
    await body.click();
    await page.keyboard.press('End');
    await page.keyboard.type(' Quince jelly is next.');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToastWith(page, 'Saved as unpublished changes');
    // The admin list finds it regardless of case and accents.
    await page.goto('/posts?q=MARMALÄDE');
    await expect(page.getByRole('link', { name: 'Marmalade notes' })).toBeVisible();

    // And a Chinese post.
    await page.goto('/posts/new');
    await page.locator('select[name=locale]').selectOption('zh-CN');
    await page.locator('input[name=title]').fill('站内搜索指南');
    await page.locator('input[name=slug]').fill('search-guide');
    await page.getByRole('button', { name: 'Create' }).click();
    await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
    await page.locator('.ProseMirror').first().click();
    await page.keyboard.type('用双字切分实现中文全文检索。');
    await page.getByRole('button', { name: 'Publish', exact: true }).click();
    await expectToastWith(page, 'Saved and published.');

    // A visitor searches from the header of the English home page.
    await page.goto(`${E2E.site}/en`);
    const form = page.getByRole('search');
    await form.getByRole('searchbox').fill('MARMALADE');
    await form.getByRole('button', { name: 'Search' }).click();
    await expect(page).toHaveURL(`${E2E.site}/search?locale=en&q=MARMALADE`);
    await expect(page.getByRole('status')).toHaveText('1 result');
    const result = page.locator('.results li');
    await expect(result.getByRole('link', { name: 'Marmalade notes' })).toHaveAttribute(
      'href',
      '/en/blog/marmalade-notes',
    );
    await expect(result.locator('mark')).toHaveText(['marmalade']);
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', 'noindex');
    const headers = (await fetch(`${E2E.site}/search?locale=en&q=marmalade`)).headers;
    expect(headers.get('cache-control')).toBe('private, no-store');
    expect(headers.get('x-robots-tag')).toBe('noindex');

    // Saved but unpublished words are not found.
    await page.goto(`${E2E.site}/search?locale=en&q=quince`);
    await expect(page.getByRole('status')).toHaveText('0 results');
    await expect(page.getByText('Nothing found. Try other words.')).toBeVisible();

    // Chinese: two characters of a longer word, highlighted; the language switch keeps the query.
    await page.goto(`${E2E.site}/search?locale=zh-CN&q=${encodeURIComponent('检索')}`);
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
    await expect(page.getByRole('status')).toHaveText('共 1 条结果');
    await expect(
      page.locator('.results li').getByRole('link', { name: '站内搜索指南' }),
    ).toHaveAttribute('href', '/zh-cn/blog/search-guide');
    await expect(page.locator('.results mark')).toHaveText(['检索']);
    await page
      .getByRole('navigation', { name: '语言' })
      .getByRole('link', { name: 'English' })
      .click();
    await expect(page).toHaveURL(`${E2E.site}/search?q=${encodeURIComponent('检索')}&locale=en`);
    await expect(page.getByRole('status')).toHaveText('0 results');

    // A query the CMS refuses is a notice, not an error page.
    const response = await page.goto(
      `${E2E.site}/search?locale=en&q=${encodeURIComponent('a b c d e f g h i j k')}`,
    );
    expect(response?.status()).toBe(200);
    await expect(page.getByRole('alert')).toContainText('at most 200 characters and 10 words');
  } finally {
    site.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Management API and system status (docs/adr/0025)

test('the admin issues a Management Token that reads the system status, and nothing else', async ({
  page,
}) => {
  await acceptConfirms(page);
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const issue = page.locator('main form[action="?/issueManagement"]');
  await issue.locator('input[name=name]').fill('e2e monitoring');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-management-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxm_/);
  await expect(page.getByTestId('issued-token')).toHaveCount(0);

  const manage = (path: string, init: { token?: string | null; headers?: object } = {}) =>
    page.request.get(`/api/manage/v1${path}`, {
      headers: {
        ...(init.token !== null && { authorization: `Bearer ${init.token ?? token}` }),
        ...init.headers,
      },
    });

  // The status, exactly as the contract describes it; the worker of this instance is running.
  const response = await manage('/system/status');
  expect(response.status()).toBe(200);
  expect(response.headers()['cache-control']).toBe('no-store');
  const body: unknown = await response.json();
  const status = systemStatusSchema.parse(body);
  expect(status).toEqual(body);
  expect(status.checks.database.status).toBe('ok');
  expect(status.checks.worker.status).toBe('ok');
  expect(status.checks.worker.workers[0]!.queues).toEqual(
    expect.arrayContaining(['backup', 'publish', 'webhook']),
  );
  expect(status.checks.modules.enabled).toEqual(expect.arrayContaining(['api', 'seo']));

  // Tokens of one API are unknown to the other.
  expect((await manage('/system/status', { token: seoToken })).status()).toBe(401);
  const delivery = await page.request.get('/api/delivery/v1/site', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(delivery.status()).toBe(401);
  expect((await manage('/system/status', { token: null })).status()).toBe(401);

  // No CORS: a browser on another site gets 403 and no CORS header.
  const foreign = await manage('/system/status', {
    headers: { origin: 'https://evil.example.net' },
  });
  expect(foreign.status()).toBe(403);
  expect((await foreign.json()).error.code).toBe('origin_not_allowed');
  expect(foreign.headers()['access-control-allow-origin']).toBeUndefined();

  // Chapter 28, item 5: no endpoint changes robots, the verification tags or other settings.
  for (const path of ['/seo/robots', '/seo/verification', '/site/settings']) {
    for (const method of ['put', 'post', 'delete'] as const) {
      const changed = await page.request[method](`/api/manage/v1${path}`, {
        headers: { authorization: `Bearer ${token}` },
        data: { index: false, google: 'taken-over' },
      });
      expect(changed.status(), `${method} ${path}`).toBe(404);
      expect((await changed.json()).error.code).toBe('not_found');
    }
  }
  const wrongMethod = await page.request.post('/api/manage/v1/system/status', {
    headers: { authorization: `Bearer ${token}` },
    data: {},
  });
  expect(wrongMethod.status()).toBe(405);
  expect(wrongMethod.headers()['allow']).toBe('GET, HEAD');
  const robots = await page.request.get('/api/delivery/v1/seo/robots', {
    headers: { authorization: `Bearer ${seoToken}` },
  });
  expect(await robots.json()).toMatchObject({ index: true, blockedAiCrawlers: ['GPTBot'] });

  // Its own OpenAPI document, without a token.
  const openapi = await manage('/openapi.json', { token: null });
  expect(openapi.status()).toBe(200);
  expect(Object.keys((await openapi.json()).paths)).toEqual([
    '/system/status',
    '/storage/check',
    '/storage/checks/{id}',
    // Reading content and inquiries (docs/adr/0049).
    '/pages',
    '/pages/{id}',
    '/posts',
    '/posts/{id}',
    '/catalog/items',
    '/catalog/items/{id}',
    '/search',
    '/inquiries',
    '/inquiries/{id}',
  ]);

  // The console on "接入与 API" calls it from the CMS's own origin.
  await page.locator('#console-api').selectOption('management');
  await page.locator('#console-token').fill(token);
  await page.getByRole('button', { name: 'Send request' }).click();
  const answer = page.getByTestId('console-response');
  await expect(answer).toContainText('HTTP 200');
  await expect(answer).toContainText('"checks"');

  // "关于" shows the admin the same checks.
  await page.goto('/about');
  const card = page.getByTestId('system-status');
  await expect(card).toBeVisible();
  await expect(card.getByText('Database', { exact: true })).toBeVisible();
  await expect(card.getByText('Background worker', { exact: true })).toBeVisible();
  await expect(card.getByText(/^Answered in [\d.]+ ms$/)).toBeVisible();

  // The visitor's address (docs/adr/0052). The browser connects straight to the CMS, so the
  // address is the machine's own, with the hint for a gateway that reports nothing; no worker
  // here reaches Cloudflare, so the ranges are the shipped ones.
  const visitor = card.getByRole('listitem').filter({ hasText: 'Visitor address' });
  await expect(visitor).toContainText(
    /This request did not come through Cloudflare\. Your address as seen here: (127\.0\.0\.1|::1)/,
  );
  await expect(visitor).toContainText('The address seen is a private one');
  await expect(visitor).toContainText(/the list shipped with this version, entries: \d+/);
  await expect(visitor).toContainText('OK');
  // A CF-Connecting-IP that Cloudflare did not send is not believed: neither on the page…
  await page.setExtraHTTPHeaders({ 'cf-connecting-ip': '203.0.113.7', 'cf-ray': 'e2e-SJC' });
  await page.reload();
  await expect(visitor).toContainText(/Your address as seen here: (127\.0\.0\.1|::1)/);
  await expect(card).not.toContainText('203.0.113.7');
  await page.setExtraHTTPHeaders({});
  // …nor by the API.
  const forged = await page.request.get(`${E2E.cms}/api/manage/v1/system/status`, {
    headers: { authorization: `Bearer ${token}`, 'cf-connecting-ip': '203.0.113.7' },
  });
  const { clientAddress } = ((await forged.json()) as SystemStatus).checks;
  expect(clientAddress).toMatchObject({
    status: 'ok',
    reasons: ['private_address'],
    viaCloudflare: false,
    ranges: { source: 'builtin', updatedAt: null },
  });
  expect(clientAddress.address).toMatch(/^(127\.0\.0\.1|::1)$/);
  // Frontends read the same ranges.
  const network = await page.request.get(`${E2E.cms}/api/delivery/v1/network`, {
    headers: { authorization: `Bearer ${seoToken}` },
  });
  expect(network.status()).toBe(200);
  expect(((await network.json()) as Network).cloudflare).toMatchObject({ source: 'builtin' });
  expect(((await network.json()) as Network).cloudflare.ranges).toContain('173.245.48.0/20');

  // Revoked, it is refused at once.
  await page.goto('/integration');
  await page
    .getByRole('row')
    .filter({ hasText: 'e2e monitoring' })
    .getByRole('button', { name: 'Revoke' })
    .click();
  await expect(page.getByText('Token revoked.')).toBeVisible();
  expect((await manage('/system/status')).status()).toBe(401);
});

test('editors cannot issue Management Tokens or see the system status', async ({ page }) => {
  await logIn(page, E2E.editor);
  for (const action of ['issueManagement', 'revokeManagement']) {
    const response = await page.request.post(`/integration?/${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: { name: 'taken over', scopes: 'system:read', id: crypto.randomUUID() },
    });
    expect(response.status(), action).toBe(403);
  }
  expect((await page.goto('/about'))?.status()).toBe(200);
  await expect(page.getByRole('heading', { name: 'About' })).toBeVisible();
  await expect(page.getByTestId('system-status')).toHaveCount(0);
});

/**
 * Clicks a button that asks first and answers Cancel: the question is the expected one and the
 * page sends nothing. (A question in a submit listener did not stop `enhance`, which sent the
 * form anyway; see apps/cms/src/routes/forms.test.ts.)
 */
async function clickAndCancel(page: Page, button: Locator, question: string): Promise<void> {
  const sent: string[] = [];
  const record = (request: Request) => {
    if (request.method() === 'POST') sent.push(request.url());
  };
  const asked: string[] = [];
  page.on('request', record);
  await button.click();
  asked.push(await answerConfirm(page, false));
  // A form sent by the click has started its request before the page runs a later task.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  page.off('request', record);
  expect(asked).toEqual([question]);
  expect(sent).toEqual([]);
}

/** Clicks a button that asks first and answers OK. */
async function clickAndConfirm(page: Page, button: Locator): Promise<void> {
  await button.click();
  await answerConfirm(page);
}

/** The stored (encrypted) preview and webhook secrets: replacing one changes it. */
async function storedSecrets(): Promise<{ preview: string | null; webhook: string | null }> {
  const pool = instanceDatabase();
  try {
    const result = await pool.query<{ preview: string | null; webhook: string | null }>(
      'select preview_secret as preview, webhook_secret as webhook from frontends',
    );
    expect(result.rows).toHaveLength(1);
    return result.rows[0]!;
  } finally {
    await pool.end();
  }
}

test('Cancel in a confirmation changes nothing, and OK goes ahead', async ({ page }) => {
  test.setTimeout(90_000);
  await logIn(page, E2E.admin);

  // Deleting a backup.
  const backup = 'manual-20261212-080000Z.dump';
  await writeFile(join(E2E.backupsDir, backup), 'PGDMP kept by Cancel');
  await page.goto('/settings/backups');
  const backupRow = page.getByRole('row').filter({ hasText: backup });
  await clickAndCancel(
    page,
    backupRow.getByRole('button', { name: 'Delete' }),
    `Delete backup ${backup}? This cannot be undone.`,
  );
  await page.reload();
  await expect(backupRow).toBeVisible();
  expect(await readFile(join(E2E.backupsDir, backup), 'utf8')).toBe('PGDMP kept by Cancel');
  await clickAndConfirm(page, backupRow.getByRole('button', { name: 'Delete' }));
  await expectToastWith(page, 'Backup deleted.');
  await expect(backupRow).toHaveCount(0);
  expect((await page.request.get(`/settings/backups/${backup}`)).status()).toBe(404);

  // Replacing the preview secret and rotating the webhook secret (the first one of each is
  // created without a question).
  await page.goto('/integration');
  const previewForm = page.locator('main form[action="?/preview"]');
  const webhookForm = page.locator('main form[action="?/webhookSecret"]');
  if ((await storedSecrets()).preview === null) {
    await previewForm.getByRole('button', { name: 'Create preview secret' }).click();
    await expect(page.getByText('New preview secret')).toBeVisible();
  }
  if ((await storedSecrets()).webhook === null) {
    await webhookForm.getByRole('button', { name: 'Create secret' }).click();
    await expect(page.getByTestId('webhook-secret')).toBeVisible();
  }
  await page.reload();
  const before = await storedSecrets();
  await clickAndCancel(
    page,
    previewForm.getByRole('button', { name: 'Replace preview secret' }),
    'Replace the preview secret? Existing preview links stop working, and the frontend needs the new secret.',
  );
  await clickAndCancel(
    page,
    webhookForm.getByRole('button', { name: 'Rotate secret' }),
    'Rotate the webhook secret? The old secret stops working at once and every delivery from now on, retries included, is signed with the new one; deliveries fail until the frontend has it, and can be resent below.',
  );
  await page.reload();
  expect(await storedSecrets()).toEqual(before);
  await expect(page.getByText('New preview secret')).toHaveCount(0);
  await expect(page.getByTestId('webhook-secret')).toHaveCount(0);

  await clickAndConfirm(page, previewForm.getByRole('button', { name: 'Replace preview secret' }));
  await expect(page.getByText('New preview secret')).toBeVisible();
  await clickAndConfirm(page, webhookForm.getByRole('button', { name: 'Rotate secret' }));
  await expect(page.getByTestId('webhook-secret')).toHaveText(/^\s*bpxw_/);
  const after = await storedSecrets();
  expect(after.preview).not.toBe(before.preview);
  expect(after.webhook).not.toBe(before.webhook);

  // Revoking a Delivery Token.
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e confirm');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  const delivery = async () =>
    (
      await page.request.get('/api/delivery/v1/site', {
        headers: { authorization: `Bearer ${token}` },
      })
    ).status();
  expect(await delivery()).toBe(200);
  const tokenRow = page.getByRole('row').filter({ hasText: 'e2e confirm' });
  await clickAndCancel(
    page,
    tokenRow.getByRole('button', { name: 'Revoke' }),
    'Revoke this token? Requests with it are refused from now on; this cannot be undone.',
  );
  await page.reload();
  await expect(tokenRow.getByText('Active', { exact: true })).toBeVisible();
  expect(await delivery()).toBe(200);
  await clickAndConfirm(page, tokenRow.getByRole('button', { name: 'Revoke' }));
  await expect(page.getByText('Token revoked.')).toBeVisible();
  await expect(tokenRow.getByText('Revoked', { exact: true })).toBeVisible();
  expect(await delivery()).toBe(401);

  // Deleting a redirect from the table and from its own page.
  for (const from of ['/confirm-check-list', '/confirm-check-page']) {
    await page.goto('/seo/redirects/new');
    await page.locator('input[name=from]').fill(from);
    await page.locator('select[name=status]').selectOption('410');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page).toHaveURL(`${E2E.cms}/seo/redirects?saved`);
  }
  const redirectRow = (from: string) => page.locator('main tr').filter({ hasText: from });
  await clickAndCancel(
    page,
    redirectRow('/confirm-check-list').getByRole('button', { name: 'Delete' }),
    'Delete the redirect from /confirm-check-list? The path will answer 404 afterwards.',
  );
  await page.reload();
  await expect(redirectRow('/confirm-check-list')).toBeVisible();
  await clickAndConfirm(
    page,
    redirectRow('/confirm-check-list').getByRole('button', { name: 'Delete' }),
  );
  await expectToastWith(page, 'Redirect deleted.');
  await expect(redirectRow('/confirm-check-list')).toHaveCount(0);

  await redirectRow('/confirm-check-page')
    .getByRole('link', { name: '/confirm-check-page' })
    .click();
  await expect(page).toHaveURL(/\/seo\/redirects\/[0-9a-f-]{36}$/);
  const entry = page.url();
  await clickAndCancel(
    page,
    page.getByRole('button', { name: 'Delete redirect' }),
    'Delete the redirect from /confirm-check-page? The path will answer 404 afterwards.',
  );
  expect((await page.reload())?.status()).toBe(200);
  await expect(page.locator('input[name=from]')).toHaveValue('/confirm-check-page');
  await clickAndConfirm(page, page.getByRole('button', { name: 'Delete redirect' }));
  await expect(page).toHaveURL(`${E2E.cms}/seo/redirects?deleted`);
  await expectToastWith(page, 'Redirect deleted.');
  await expect(redirectRow('/confirm-check-page')).toHaveCount(0);
  expect((await page.goto(entry))?.status()).toBe(404);
});

// PostgreSQL text cannot hold U+0000, so whatever carries one is refused before it reaches a
// query (docs/adr/0042): 400 for a parameter or a form, 404 for an address.
test('a null character in an address, a parameter or a form is refused, not a server error', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  const status = async (path: string) => (await page.request.get(path)).status();
  const parameters = [
    '/pages?q=%00',
    '/pages?locale=%00',
    '/posts?q=a%00b',
    '/posts/picker?locale=en&q=%00',
    '/media?q=%00',
    '/media/picker?mime=%00',
    '/seo/redirects?q=%00',
    '/seo/not-found?q=%00',
  ];
  const addresses = ['/pages/%00', '/posts/tags/a%00', '/settings/backups/%00', '/no%00such'];
  expect(
    Object.fromEntries(
      await Promise.all(
        [...parameters, ...addresses].map(async (path) => [path, await status(path)]),
      ),
    ),
  ).toEqual(
    Object.fromEntries([
      ...parameters.map((path) => [path, 400]),
      ...addresses.map((path) => [path, 404]),
    ]),
  );

  // A form as the admin's own pages post it: an ordinary field, a field's name, a JSON field
  // (where the character is an escape) and a file's name.
  const post = async (action: string, form: FormData) => {
    const response = await page.request.post(action, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      multipart: form,
    });
    const body = (await response.json()) as { type: string; status?: number; location?: string };
    return { type: body.type, status: body.status ?? response.status(), location: body.location };
  };
  const form = (fields: Record<string, string | File>) => {
    const data = new FormData();
    for (const [name, value] of Object.entries(fields)) data.append(name, value);
    return data;
  };
  const draft = { locale: 'en', title: 'Null characters', slug: 'null-characters' };
  const refused = { type: 'error', status: 400 };
  expect(await post('/pages/new?/create', form({ ...draft, title: 'a\0b' }))).toMatchObject(
    refused,
  );
  expect(await post('/pages/new?/create', form({ ...draft, locale: '\0' }))).toMatchObject(refused);
  const created = await post('/pages/new?/create', form(draft));
  expect(created.type).toBe('redirect');
  const address = new URL(created.location!, E2E.cms).pathname;
  const save = (text: string) => {
    const content = [{ type: 'paragraph', content: [{ type: 'text', text }] }];
    const blocks = [{ type: 'rich-text', data: { body: { type: 'doc', content } } }];
    return post(`${address}?/save`, form({ ...draft, blocks: JSON.stringify(blocks) }));
  };
  expect(await save('ab')).toMatchObject({ type: 'success' });
  expect(await save('a\0b')).toMatchObject({ type: 'failure', status: 400 });
  expect(await post(`${address}?/deletePage`, form({ locale: draft.locale }))).toMatchObject({
    type: 'redirect',
  });

  // Anyone can reach the login form.
  await page.context().clearCookies();
  expect(
    await post('/login?/password', form({ email: 'a\0@e2e.example.com', password: 'x' })),
  ).toMatchObject(refused);
  expect(await status('/login?next=%00')).toBe(400);
});

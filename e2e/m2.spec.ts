// End-to-end tests of the M2 items (chapter 12, docs/adr/0018–0021), against the same
// instance as m1.spec.ts. Playwright runs the files in name order in one worker, so the admin
// and editor accounts from m1.spec.ts exist here.
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { createPool } from '../packages/db/src/index.ts';
import { E2E } from './config.ts';

test.describe.configure({ mode: 'serial' });

/** A backup file placed in the instance's backups folder (taking a real one needs pg_dump). */
const BACKUP = 'manual-20261128-120000Z.dump';

async function logIn(page: Page, account: { email: string; password: string }): Promise<void> {
  await page.goto('/login');
  await page.locator('input[name=email]').fill(account.email);
  await page.locator('input[name=password]').fill(account.password);
  await page.getByRole('button', { name: 'Log in' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/`);
}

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
  await expect(page.getByText('Every day at 03:00 (UTC)')).toBeVisible();

  await page.locator('input[name=time]').fill('04:30');
  await page.locator('input[name=keepDaily]').fill('10');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Saved; the backup schedule is updated.')).toBeVisible();
  await expect(page.getByText('Every day at 04:30 (UTC)')).toBeVisible();
  await expect(page.getByText('The latest 10 daily backups are kept')).toBeVisible();
  // The settings are part of the exported instance configuration.
  const config = await (await page.request.get('/settings/config/download')).text();
  expect(config).toContain('backups:\n  time: 04:30\n  keepDaily: 10\n  keepWeekly: 4\n');

  const row = page.getByRole('row').filter({ hasText: BACKUP });
  await expect(row).toBeVisible();
  const download = page.waitForEvent('download');
  await row.getByRole('link', { name: 'Download' }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe(BACKUP);
  expect(await readFile(await file.path(), 'utf8')).toBe('PGDMP fake backup for the e2e tests');

  page.once('dialog', (dialog) => void dialog.accept());
  await row.getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('Backup deleted.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: BACKUP })).toHaveCount(0);
  expect((await page.request.get(`/settings/backups/${BACKUP}`)).status()).toBe(404);
});

test('a published page changes only when published, and a rollback only fills the working copy', async ({
  page,
}) => {
  page.on('dialog', (dialog) => void dialog.accept());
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
  await expect(page.getByText('Saved as unpublished changes')).toBeVisible();
  // Shown in the status bar and on the language tab.
  const changes = page.getByText('Unpublished changes', { exact: true });
  await expect(changes).toHaveCount(2);
  // Chapter 12: saved, but the frontend still gets the published version.
  expect(await liveHero()).toBe('Notes from an end-to-end test');

  // Published: now it is live, and the history has a snapshot more.
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  expect(await liveHero()).toBe('Edited after publishing');
  const history = page.getByRole('region', { name: 'Version history' });
  const load = history.getByRole('button', { name: 'Load into working copy' });
  await expect(load).toHaveCount(2);

  // Rolling back to the first version only fills the working copy.
  await load.nth(1).click();
  await expect(page.getByText('The version was loaded into the working copy')).toBeVisible();
  await expect(heroTitle).toHaveValue('Notes from an end-to-end test');
  await expect(changes).toHaveCount(2);
  expect(await liveHero()).toBe('Edited after publishing');

  // Published again: the first version is live, and the history keeps all three.
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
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
  page.on('dialog', (dialog) => void dialog.accept());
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

  // The editor writes a new page and schedules it two hours ahead (the site's zone is UTC).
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
  await expect(page.getByText('The scheduled publication was cancelled.')).toBeVisible();
  await expect(page.getByText(/^Goes live at /)).toHaveCount(0);
  expect(await jobState(job)).toBe('cancelled');
  expect((await delivery('/pages/never-shown?locale=en')).status()).toBe(404);
});

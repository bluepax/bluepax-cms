// End-to-end tests of the M3 items (chapter 28, docs/adr/0026–0032), against the same instance
// as m1.spec.ts and m2.spec.ts. R2 is the S3 emulator (deploy/dev/compose.yaml, the CI service
// `s3`): without TEST_S3_ENDPOINT the R2 tests are skipped.
import { spawn } from 'node:child_process';
import { readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { storageCheckSchema, type StorageCheck } from '../packages/cms-client/src/manage.ts';
import { createPool } from '../packages/db/src/index.ts';
import { backupFileName } from '../packages/jobs/src/backups/files.ts';
import { createR2Driver } from '../packages/storage/src/index.ts';
import {
  createTestBucket,
  s3TestServer,
  type TestBucket,
} from '../packages/storage/src/testing.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

const s3 = s3TestServer();
/** Fictional, like every value here: the emulator ignores the account. */
const ACCOUNT_ID = '0123456789abcdef0123456789abcdef';
let bucket: TestBucket;

test.beforeAll(async () => {
  if (s3) bucket = await createTestBucket(s3, 'e2e');
});

test.afterAll(async () => {
  await bucket?.remove();
});

test('the admin connects R2 and tests the connection', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  await logIn(page, E2E.admin);
  await page.goto('/media/storage');
  const state = page.getByTestId('r2-state');
  const save = page.locator('form[action="?/r2Save"]').getByRole('button', { name: 'Save' });
  await expect(state).toHaveText('Not connected');
  await expect(page.getByText(`R2 requests go to ${s3!.endpoint}`)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Test connection' })).toHaveCount(0);

  // A wrong Account ID is refused field by field; nothing is saved.
  await page.getByLabel('Account ID').fill('not-an-account');
  await page.getByLabel('Access Key ID').fill(s3!.accessKeyId);
  await page.getByLabel('Secret Access Key').fill(s3!.secretAccessKey);
  await page.getByLabel('Bucket', { exact: true }).fill(bucket.name);
  await page.getByLabel('Public domain').fill(bucket.publicBaseUrl);
  await save.click();
  await expect(page.getByRole('status')).toHaveText(
    'Some fields are not valid. Please check the highlighted inputs.',
  );
  await expect(page.getByLabel('Account ID')).toHaveAttribute('aria-invalid', 'true');
  await expect(state).toHaveText('Not connected');

  await page.getByLabel('Account ID').fill(ACCOUNT_ID);
  await save.click();
  await expect(page.getByRole('status')).toHaveText(
    'R2 settings saved. Please test the connection.',
  );
  await expect(state).toHaveText('Saved, not tested');
  // The Secret is never shown again.
  await expect(page.getByLabel('Secret Access Key')).toHaveValue('');
  await expect(page.getByText('Saved. Leave empty to keep it.')).toBeVisible();

  await page.getByRole('button', { name: 'Test connection' }).click();
  // The emulator sends no X-Robots-Tag: noindex, which only warns.
  await expect(state).toHaveText('Test passed with a warning');
  const steps = page.getByTestId('r2-steps').getByRole('listitem');
  await expect(steps).toHaveCount(4);
  await expect(steps).toContainText([
    'Write a test file · Passed',
    'Read it back · Passed',
    /Fetch it from the public domain · Warning.*X-Robots-Tag: noindex/,
    'Delete it · Passed',
  ]);
  // The test object is gone again.
  const left: string[] = [];
  for await (const o of createR2Driver(bucket.driverOptions).list()) left.push(o.key);
  expect(left).toEqual([]);

  // Another bucket is a new revision: the earlier result no longer counts.
  await page.getByLabel('Bucket', { exact: true }).fill('bluepax-e2e-elsewhere');
  await save.click();
  await expect(state).toHaveText('Changed, test again');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(state).toHaveText('Test failed');
  await expect(steps.first()).toContainText('No such bucket');

  await page.getByLabel('Bucket', { exact: true }).fill(bucket.name);
  await save.click();
  await expect(state).toHaveText('Changed, test again');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(state).toHaveText('Test passed with a warning');
});

test('editors cannot see or change the R2 settings', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  await logIn(page, E2E.editor);
  expect((await page.goto('/media/storage'))?.status()).toBe(403);
  for (const action of [
    'r2Save',
    'r2Test',
    'r2Remove',
    'mirrorEnable',
    'mirrorDisable',
    'mirrorRetry',
    'originR2',
    'originLocal',
    'verifyStart',
    'checkStart',
  ]) {
    const response = await page.request.post(`/media/storage?/${action}`, {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: {
        accountId: ACCOUNT_ID,
        jurisdiction: 'default',
        accessKeyId: 'taken-over',
        secretAccessKey: 'taken-over',
        bucket: 'elsewhere',
        publicBaseUrl: 'https://elsewhere.example.com',
      },
    });
    expect(response.status(), action).toBe(403);
  }
  await page.context().clearCookies();

  // The settings are unchanged.
  await logIn(page, E2E.admin);
  await page.goto('/media/storage');
  await expect(page.getByTestId('r2-state')).toHaveText('Test passed with a warning');
  await expect(page.getByLabel('Bucket', { exact: true })).toHaveValue(bucket.name);
});

/** A public request to the bucket, as through R2's public domain. */
const fromBucket = (key: string) => fetch(`${bucket.publicBaseUrl}/${key}`);
const cacheControl = (days: number) => `public, max-age=${days * 86_400}, immutable`;

// Mirroring (docs/adr/0029): the existing files are copied, a new SVG reaches the bucket with its
// headers and as a download, changed keys pause the sync until they pass a test, a new cache
// lifetime is rewritten on R2, a deletion follows, and switching off keeps the files.
test('the admin mirrors the media to R2', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  test.setTimeout(180_000);
  const json = { origin: E2E.cms, 'x-sveltekit-action': 'true' };
  await logIn(page, E2E.admin);
  await page.goto('/media/storage');
  const state = page.getByTestId('mirror-state');
  const mode = page.getByTestId('storage-mode');
  const notice = page.getByRole('status');
  await expect(state).toHaveText('Off');
  await expect(mode).toHaveText('Local only');
  const days = Number(await page.getByLabel('Cache lifetime (days)').inputValue());

  await page.getByRole('button', { name: 'Enable mirroring' }).click();
  await expect(notice).toHaveText('Mirroring is on; files are copied to R2 in the background.');
  await expect(state).toHaveText('On');
  await expect(mode).toHaveText('Local + R2 mirror');
  // The bucket is fixed while mirroring, and the settings stay.
  await expect(page.getByLabel('Bucket', { exact: true })).toHaveAttribute('readonly', '');
  await expect(page.getByRole('button', { name: 'Remove R2 settings' })).toHaveCount(0);
  const refused = await page.request.post('/media/storage?/r2Remove', { headers: json, form: {} });
  expect(await refused.json()).toMatchObject({ type: 'failure', status: 400 });

  // The files uploaded by the earlier tests are copied; the page follows without a reload.
  await expect(page.getByTestId('storage-backfill')).toContainText('Backfill completed', {
    timeout: 90_000,
  });
  // Then every local object is on R2 (derived files of earlier uploads may still come in).
  const cell = (row: string) => page.getByTestId(row).getByRole('cell').nth(1).textContent();
  await expect
    .poll(
      async () => {
        await page.reload();
        const [r2, local, pending] = await Promise.all([
          cell('storage-r2'),
          cell('storage-local'),
          page.getByTestId('storage-pending').textContent(),
        ]);
        return r2 === local && pending === '0';
      },
      { timeout: 60_000, intervals: [2_000] },
    )
    .toBe(true);
  await expect(page.getByTestId('storage-failed')).toHaveText('0');

  // A new SVG: cleaned of its external reference, on R2 with the cache header, as a download.
  await page.goto('/media');
  await page.getByLabel('Choose files').setInputFiles({
    name: 'e2e-mirror.svg',
    mimeType: 'image/svg+xml',
    buffer: Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4">' +
        '<style>@import url(https://tracker.example.com/a.css);</style>' +
        '<rect width="4" height="4" fill="#2a6"/></svg>',
    ),
  });
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('link', { name: 'Uploaded' }).click();
  await expect(page.getByRole('heading', { name: 'e2e-mirror.svg' })).toBeVisible();
  const src = (await page.locator('main img').first().getAttribute('src'))!;
  const key = new URL(src, E2E.cms).pathname.replace(/^\/uploads\//, '');
  await expect.poll(async () => (await fromBucket(key)).status, { timeout: 30_000 }).toBe(200);
  const svg = await fromBucket(key);
  expect(svg.headers.get('content-type')).toBe('image/svg+xml');
  expect(svg.headers.get('cache-control')).toBe(cacheControl(days));
  expect(svg.headers.get('content-disposition')).toBe('attachment');
  const body = await svg.text();
  expect(body).toContain('<rect');
  expect(body).not.toContain('tracker.example.com');

  // "关于" reports the sync.
  await page.goto('/about');
  const sync = page.getByTestId('system-status').getByRole('listitem').filter({
    hasText: 'Storage sync',
  });
  await expect(sync).toContainText('Mirrored to R2:');

  // A changed public domain is a new revision: the sync pauses until it passes a test. The
  // cache lifetime changed meanwhile is applied on R2 once it runs again.
  await page.goto('/media/storage');
  const domain = bucket.publicBaseUrl.includes('127.0.0.1')
    ? bucket.publicBaseUrl.replace('127.0.0.1', 'localhost')
    : bucket.publicBaseUrl.replace('localhost', '127.0.0.1');
  await page.getByLabel('Public domain').fill(domain);
  await page.locator('form[action="?/r2Save"]').getByRole('button', { name: 'Save' }).click();
  await expect(state).toHaveText('Paused');
  await expect(mode).toHaveText('R2 mirror paused');
  await expect(page.getByText(/The R2 settings changed and have not passed a test/)).toBeVisible();
  await page.getByLabel('Cache lifetime (days)').fill('30');
  await page.locator('form[action="?/save"]').getByRole('button', { name: 'Save' }).click();
  await expect(notice).toHaveText('Saved.');
  await page.waitForTimeout(3_000);
  expect((await fromBucket(key)).headers.get('cache-control')).toBe(cacheControl(days));
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.getByTestId('r2-state')).toHaveText('Test passed with a warning');
  await expect(state).toHaveText('On');
  await expect
    .poll(async () => (await fromBucket(key)).headers.get('cache-control'), { timeout: 30_000 })
    .toBe(cacheControl(30));
  expect((await fromBucket(key)).headers.get('content-disposition')).toBe('attachment');
  await page.getByLabel('Cache lifetime (days)').fill(String(days));
  await page.locator('form[action="?/save"]').getByRole('button', { name: 'Save' }).click();
  await expect(notice).toHaveText('Saved.');

  // A photo: its derived files follow once the worker made them, and deleting it deletes them
  // all on R2.
  await page.goto('/media');
  await page.getByLabel('Choose files').setInputFiles({
    name: 'e2e-mirror.png',
    mimeType: 'image/png',
    buffer: png(800, 500, [200, 80, 40]),
  });
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('link', { name: 'Uploaded' }).click();
  await expect(page.getByRole('heading', { name: 'e2e-mirror.png' })).toBeVisible();
  const photo = new URL(
    (await page.locator('main img').first().getAttribute('src'))!,
    E2E.cms,
  ).pathname.replace(/^\/uploads\//, '');
  const folder = photo.replace(/\.png$/, '/');
  const onR2 = async (prefix: string) => {
    const keys: string[] = [];
    for await (const o of createR2Driver(bucket.driverOptions).list(prefix)) keys.push(o.key);
    return keys.sort();
  };
  await expect
    .poll(async () => (await onR2(folder)).map((k) => k.slice(folder.length)), {
      timeout: 60_000,
    })
    .toEqual(['w480.avif', 'w480.webp', 'w800.avif', 'w800.webp']);
  expect((await fromBucket(photo)).status).toBe(200);
  page.once('dialog', (dialog) => void dialog.accept());
  await page.getByRole('button', { name: 'Delete' }).click();
  await expect(page).toHaveURL(/\/media(\?.*)?$/);
  await expect.poll(async () => (await fromBucket(photo)).status, { timeout: 30_000 }).toBe(404);
  await expect.poll(() => onR2(folder), { timeout: 30_000 }).toEqual([]);

  // Switching off keeps the files on R2; the settings may go again.
  await page.goto('/media/storage');
  await page.getByRole('button', { name: 'Disable mirroring' }).click();
  await expect(notice).toHaveText('Mirroring is off. The files on R2 stay as they are.');
  await expect(state).toHaveText('Off');
  await expect(mode).toHaveText('Local only');
  expect(await onR2(key)).toEqual([key]);
  expect((await fromBucket(key)).status).toBe(200);
  await expect(page.getByRole('button', { name: 'Remove R2 settings' })).toBeVisible();
});

/** The IDs of the instance's `media.origin_changed` deliveries. */
async function originChanges(): Promise<string[]> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    const result = await pool.query<{ id: string }>(
      `select id from webhook_deliveries where event = 'media.origin_changed'`,
    );
    return result.rows.map((r) => r.id);
  } finally {
    await pool.end();
  }
}

/** Uploads one file in the media library; its ID and storage key. */
async function uploadMedia(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await page.goto('/media');
  await page.getByLabel('Choose files').setInputFiles({ name, mimeType, buffer });
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('link', { name: 'Uploaded' }).click();
  await expect(page.getByRole('heading', { name })).toBeVisible();
  const id = /\/media\/([0-9a-f-]{36})/.exec(page.url())![1]!;
  const src = (await page.locator('main img').first().getAttribute('src'))!;
  return { id, key: new URL(src, E2E.cms).pathname.replace(/^\/uploads\//, '') };
}

// The media origin and full verification (docs/adr/0030): R2 becomes the origin once the backfill
// is complete, Delivery URLs move there except SVGs, `/site` names both prefixes, every switch
// sends `media.origin_changed`, a full verification uploads a file missing on R2 again and
// fetches a file missing here back, and disabling the mirror switches back.
test('the admin switches the media origin to R2 and verifies both sides', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  test.setTimeout(240_000);
  const json = { origin: E2E.cms, 'x-sveltekit-action': 'true' };
  page.on('dialog', (dialog) => void dialog.accept());
  await logIn(page, E2E.admin);

  // A Delivery Token to read what the frontend gets.
  await page.goto('/integration');
  const issue = page.locator('form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e media origin');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  const site = async () => {
    const response = await page.request.get('/api/delivery/v1/site?locale=en', {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(response.status()).toBe(200);
    return (await response.json()) as {
      mediaOrigin: Record<string, string | null>;
      branding: {
        logo: { id: string; url: string; variants: { url: string }[] } | null;
        icon: { id: string } | null;
        themeColor: string;
      };
    };
  };
  const original = (await site()).branding;
  const brand = async (logo: string) => {
    const response = await page.request.post('/settings/branding?/branding', {
      headers: json,
      form: { themeColor: original.themeColor, logo, icon: original.icon?.id ?? '' },
    });
    expect(await response.json()).toMatchObject({ type: 'success' });
  };

  const photo = await uploadMedia(
    page,
    'e2e-origin.png',
    'image/png',
    png(600, 400, [30, 160, 90]),
  );
  const icon = await uploadMedia(
    page,
    'e2e-origin.svg',
    'image/svg+xml',
    Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><rect width="4" height="4"/></svg>',
    ),
  );

  await page.goto('/media/storage');
  const origin = page.getByTestId('origin-state');
  const notice = page.getByRole('status');
  const toR2 = page.getByRole('button', { name: 'Switch to R2' });
  await expect(origin).toHaveText('This server');
  await expect(toR2).toBeDisabled();
  await expect(page.getByTestId('origin-blocked')).toHaveText(
    'Enable mirroring first: R2 can become the origin once its backfill is complete.',
  );
  await expect(page.getByTestId('origin-verified')).toHaveText(
    'No full verification yet: running one before switching is recommended (see Storage status).',
  );
  await page.getByRole('button', { name: 'Enable mirroring' }).click();
  await expect(page.getByTestId('storage-backfill')).toContainText('Backfill completed', {
    timeout: 90_000,
  });
  await expect(toR2).toBeEnabled();
  const r2Base = (await page.getByLabel('Public domain').inputValue()).replace(/\/$/, '');
  // The new files and the photo's derived files are on R2.
  await expect
    .poll(async () => (await fromBucket(photo.key)).status, { timeout: 30_000 })
    .toBe(200);
  const folder = photo.key.replace(/\.png$/, '/');
  await expect
    .poll(
      async () => {
        const keys: string[] = [];
        for await (const o of createR2Driver(bucket.driverOptions).list(folder)) keys.push(o.key);
        return keys.length;
      },
      { timeout: 60_000 },
    )
    .toBe(4);

  // Switching sends the webhook; the public domain is fixed now.
  const before = await originChanges();
  await toR2.click();
  await expect(notice).toHaveText('Media URLs now point at R2.');
  await expect(origin).toHaveText('R2');
  await expect(page.getByLabel('Public domain')).toHaveAttribute('readonly', '');
  await expect(
    page.getByText('R2 is the media origin: switch back to this server before changing'),
  ).toBeVisible();
  await expect
    .poll(async () => (await originChanges()).filter((id) => !before.includes(id)).length)
    .toBe(1);

  // The Delivery API: the photo and its derived files from R2, the SVG from here.
  await brand(photo.id);
  let current = await site();
  expect(current.mediaOrigin).toEqual({
    driver: 'r2',
    baseUrl: r2Base,
    localBaseUrl: `${E2E.cms}/uploads`,
    r2BaseUrl: r2Base,
  });
  expect(current.branding.logo!.url).toBe(`${r2Base}/${photo.key}`);
  expect(current.branding.logo!.variants.length).toBeGreaterThan(0);
  for (const variant of current.branding.logo!.variants) {
    expect(variant.url.startsWith(`${r2Base}/`)).toBe(true);
  }
  await brand(icon.id);
  current = await site();
  expect(current.branding.logo!.url).toBe(`${E2E.cms}/uploads/${icon.key}`);

  // "关于" names the origin.
  await page.goto('/about');
  await expect(
    page.getByTestId('system-status').getByRole('listitem').filter({ hasText: 'Storage sync' }),
  ).toContainText('Media origin: R2');

  // Full verification: the photo deleted from the bucket is uploaded again, the SVG deleted
  // here is fetched back from R2.
  await createR2Driver(bucket.driverOptions).delete(photo.key);
  await rm(join(E2E.uploadsDir, icon.key));
  expect((await page.request.get(`/uploads/${icon.key}`)).status()).toBe(404);
  await page.goto('/media/storage');
  await page.getByRole('button', { name: 'Start full verification' }).click();
  await expect(notice).toHaveText(
    'The full verification is queued; its progress shows under Storage status.',
  );
  // The page follows the run without a reload.
  await expect(page.getByTestId('verify-result')).toBeVisible({ timeout: 60_000 });
  await expect(page.getByTestId('verify-reuploaded')).toHaveText('1');
  await expect(page.getByTestId('verify-fetched')).toHaveText('1');
  await expect(page.getByTestId('verify-unrecoverable')).toHaveText('0');
  await expect(page.getByTestId('origin-verified')).toContainText('Files repaired: 2.');
  expect((await page.request.get(`/uploads/${icon.key}`)).status()).toBe(200);
  await expect
    .poll(async () => (await fromBucket(photo.key)).status, { timeout: 30_000 })
    .toBe(200);

  // Back to this server, then to R2 again, and disabling the mirror switches back too.
  await page.getByRole('button', { name: 'Switch back to this server' }).click();
  await expect(notice).toHaveText('Media URLs now point at this server.');
  await expect(origin).toHaveText('This server');
  await brand(photo.id);
  current = await site();
  expect(current.mediaOrigin).toMatchObject({ driver: 'local', r2BaseUrl: null });
  expect(current.branding.logo!.url).toBe(`${E2E.cms}/uploads/${photo.key}`);
  await toR2.click();
  await expect(origin).toHaveText('R2');
  await page.getByRole('button', { name: 'Disable mirroring' }).click();
  await expect(notice).toHaveText('Mirroring is off. The files on R2 stay as they are.');
  await expect(origin).toHaveText('This server');
  await expect(page.getByLabel('Public domain')).not.toHaveAttribute('readonly', '');
  expect((await site()).mediaOrigin).toMatchObject({ driver: 'local' });
  await expect
    .poll(async () => (await originChanges()).filter((id) => !before.includes(id)).length)
    .toBe(4);
  await brand(original.logo?.id ?? '');
});

/** The example frontend with a Delivery Token, until `stop()`. */
async function startSite(token: string): Promise<{ stop: () => Promise<void> }> {
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: token,
    },
    stdio: 'ignore',
  });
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
  return {
    stop: () =>
      new Promise((resolve) => {
        site.once('exit', () => resolve());
        site.kill();
      }),
  };
}

// The origin check of the frontend (docs/adr/0031): the example frontend's default pages take
// their media from this server; a page with a deleted file, an R2 address while this server is
// the origin, a proxy and a missing file shows each problem on the storage page, in the report,
// on "关于" and through the Management API. Editors can do none of it.
test('the admin checks where the frontend takes its media from', async ({ page }) => {
  test.setTimeout(180_000);
  page.on('dialog', (dialog) => void dialog.accept());
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e origin check');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  const photo = await uploadMedia(page, 'e2e-check.png', 'image/png', png(40, 30, [200, 60, 60]));

  const card = page.getByTestId('origin-check');
  const notice = page.getByRole('status');
  const count = (name: string) => card.getByTestId(`check-count-${name}`);
  const start = async (urls = '') => {
    await page.goto('/media/storage');
    await page.getByLabel('Pages to check (optional)').fill(urls);
    await card.getByRole('button', { name: 'Start check' }).click();
    await expect(notice).toHaveText(
      'The origin check is queued; its result shows under Frontend origin check.',
    );
    // The page follows the check without a reload.
    await expect(card.getByTestId('check-progress')).toHaveCount(0, { timeout: 60_000 });
    await expect(card.getByTestId('check-result')).toBeVisible();
  };

  // 1. The example frontend: its pages are read, its media are on this server.
  const site = await startSite(token);
  try {
    await page.goto('/media/storage');
    await expect(card.getByTestId('check-none')).toBeVisible();
    // The frontend runs on this machine: the webhook's switch allows it (set in m2.spec.ts).
    await expect(card.getByTestId('check-private')).toContainText('(now: on)');
    await start();
    await expect(card.getByTestId('check-failed')).toHaveCount(0);
    await expect(card.getByTestId('check-clean')).toBeVisible();
    await expect(count('mismatch')).toHaveText('0');
    await expect(count('unreachable')).toHaveText('0');
    await expect(count('stale')).toHaveText('0');
  } finally {
    await site.stop();
  }

  // 2. A page of the frontend's own making, with every kind of problem. R2's public domain is
  // the one saved (the mirror test above switched its host).
  await page.goto('/media/storage');
  const r2Base = s3
    ? (await page.getByLabel('Public domain').inputValue()).replace(/\/$/, '')
    : null;
  if (r2Base) {
    // R2 has the photo, but this server is the origin: the address differs from the settings.
    await createR2Driver(bucket.driverOptions).put(photo.key, png(40, 30, [200, 60, 60]), {
      contentType: 'image/png',
    });
  }
  const gone = `${E2E.cms}/uploads/2026/01/e2e-gone.png`;
  const stub = createServer((request, response) => {
    const path = new URL(request.url ?? '/', E2E.site).pathname;
    if (path === '/stub') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html><head>
        <link rel="icon" href="http://127.0.0.1:${E2E.sitePort}/missing.ico">
        ${r2Base ? `<meta property="og:image" content="${r2Base}/${photo.key}">` : ''}
        </head><body>
        <img src="${E2E.cms}/uploads/${photo.key}" srcset="${gone} 2x">
        <img src="http://127.0.0.1:${E2E.sitePort}/proxied/${photo.key}">
        </body></html>`);
    } else if (path.startsWith('/proxied/')) {
      response.writeHead(200, { 'x-bluepax-origin': 'local', 'content-type': 'image/png' });
      response.end();
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => stub.listen(E2E.sitePort, '127.0.0.1', resolve));
  try {
    await start('/stub\n/nothing');
    await expect(count('addresses')).toHaveText(r2Base ? '5' : '4');
    await expect(count('local')).toHaveText('2');
    await expect(count('proxied')).toHaveText('1');
    await expect(count('r2')).toHaveText(r2Base ? '1' : '0');
    await expect(count('other')).toHaveText('1');
    await expect(count('mismatch')).toHaveText(r2Base ? '1' : '0');
    await expect(count('unreachable')).toHaveText('2');
    await expect(count('stale')).toHaveText('1');
    await expect(card.getByTestId('check-failed-pages')).toContainText(
      `${E2E.site}/nothing · answered HTTP 404`,
    );
    const problems = card.getByTestId('check-problems').getByRole('listitem');
    await expect(problems).toHaveCount(r2Base ? 3 : 2);
    await expect(problems.filter({ hasText: gone })).toContainText(/Gone\s*Unreachable/);
    if (r2Base) {
      await expect(problems.filter({ hasText: `${r2Base}/${photo.key}` })).toContainText(
        'Differ from the settings',
      );
      await expect(problems.filter({ hasText: `${r2Base}/${photo.key}` })).toContainText(
        'Should be on: This server',
      );
    }

    // The full report lists every address.
    await card.getByTestId('check-report-link').click();
    await expect(page.getByRole('heading', { name: 'Origin check report' })).toBeVisible();
    await expect(page.getByTestId('report-state')).toHaveText('Done');
    await expect(page.getByTestId('report-address')).toHaveCount(r2Base ? 5 : 4);
    await expect(page.getByTestId('report-address').filter({ hasText: '/proxied/' })).toContainText(
      'This server (via a proxy)',
    );
    const reportUrl = page.url();

    // "关于" warns.
    await page.goto('/about');
    const status = page
      .getByTestId('system-status')
      .getByRole('listitem')
      .filter({ hasText: 'Frontend origin check' });
    await expect(status).toContainText('Warning');
    await expect(status).toContainText(
      'The latest check found media addresses on the frontend for files that are gone.',
    );

    // 3. The Management API: a token with storage:check starts one and reads it.
    await page.goto('/integration');
    const issueManagement = page.locator('main form[action="?/issueManagement"]');
    await issueManagement.locator('input[name=name]').fill('e2e origin checks');
    await issueManagement.getByRole('button', { name: 'Issue token' }).click();
    const managementToken = (
      (await page.getByTestId('issued-management-token').textContent()) ?? ''
    ).trim();
    const headers = { authorization: `Bearer ${managementToken}` };
    const refused = await page.request.post('/api/manage/v1/storage/check', {
      headers,
      data: { urls: ['https://evil.example.net/'] },
    });
    expect(refused.status()).toBe(400);
    expect((await refused.json()).error).toMatchObject({
      code: 'check_urls',
      details: { foreign: ['https://evil.example.net/'] },
    });
    const started = await page.request.post('/api/manage/v1/storage/check', {
      headers,
      data: { urls: ['/stub'] },
    });
    expect(started.status()).toBe(202);
    const queued = storageCheckSchema.parse(await started.json());
    expect(queued).toMatchObject({ status: 'queued', source: 'api', urls: [`${E2E.site}/stub`] });
    expect(started.headers()['location']).toBe(`/api/manage/v1/storage/checks/${queued.id}`);
    let finished: StorageCheck = queued;
    await expect
      .poll(
        async () => {
          const read = await page.request.get(started.headers()['location']!, { headers });
          finished = storageCheckSchema.parse(await read.json());
          return finished.status;
        },
        { timeout: 60_000 },
      )
      .toBe('done');
    expect(finished.counts).toMatchObject({ stale: 1, proxied: 1, unreachable: 2 });
    expect(finished.addresses?.find((a) => a.url === gone)).toMatchObject({
      source: 'local',
      problems: ['stale', 'unreachable'],
      status: 404,
    });
    const latest = await page.request.get('/api/manage/v1/storage/checks/latest', { headers });
    expect((await latest.json()).id).toBe(queued.id);
    await page.goto('/media/storage');
    await card.getByText('Recent checks').click();
    await expect(card.getByTestId('check-history').getByRole('row')).toHaveCount(4);
    await expect(card.getByTestId('check-history')).toContainText('Management API');
    await page.goto('/integration');
    await page
      .getByRole('row')
      .filter({ hasText: 'e2e origin checks' })
      .getByRole('button', { name: 'Revoke' })
      .click();
    await expect(page.getByText('Token revoked.')).toBeVisible();

    // 4. Editors can neither start checks nor read the reports.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    expect((await page.goto(reportUrl))?.status()).toBe(403);
    const editorStart = await page.request.post('/media/storage?/checkStart', {
      headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
      form: { urls: '/stub' },
    });
    expect(editorStart.status()).toBe(403);
    await page.context().clearCookies();
  } finally {
    await new Promise((resolve) => stub.close(resolve));
  }
  if (r2Base) await createR2Driver(bucket.driverOptions).delete(photo.key);
});

test('the admin removes the R2 settings', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  await logIn(page, E2E.admin);
  await page.goto('/media/storage');
  await page.getByRole('button', { name: 'Remove R2 settings' }).click();
  await expect(page.getByRole('status')).toHaveText('R2 settings removed.');
  await expect(page.getByTestId('r2-state')).toHaveText('Not connected');
  await expect(page.getByLabel('Account ID')).toHaveValue('');
});

/** A PNG of one colour, without an image library. */
function png(width: number, height: number, rgb: [number, number, number]): Buffer {
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) row.set(rgb, 1 + x * 3);
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bits per channel
  header[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Derived files come from the worker (docs/adr/0028): the upload is usable at once and the
// media page shows the AVIF / WebP files once they are made, without a reload.
test('an uploaded image gets its derived files from the worker', async ({ page }) => {
  await logIn(page, E2E.admin);
  await page.goto('/media');
  await page.getByLabel('Choose files').setInputFiles({
    name: 'e2e-derived.png',
    mimeType: 'image/png',
    buffer: png(1000, 600, [20, 120, 220]),
  });
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('link', { name: 'Uploaded' }).click();
  await expect(page.getByRole('heading', { name: 'e2e-derived.png' })).toBeVisible();
  // The original is there right away.
  const original = await page.request.get(
    (await page.locator('main img').first().getAttribute('src'))!,
  );
  expect(original.status()).toBe(200);
  await page.evaluate(() => {
    (window as { notReloaded?: boolean }).notReloaded = true;
  });
  // The worker hands pending items to the queue every 2 s; the page asks every 3 s.
  const derived = page.getByRole('link', { name: '1000 px wide' });
  await expect(derived).toHaveCount(2, { timeout: 30_000 });
  await expect(page.getByRole('link', { name: '480 px wide' })).toHaveCount(2);
  await expect(page.getByText('Processing', { exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => (window as { notReloaded?: boolean }).notReloaded)).toBe(true);
  const webp = await page.request.get((await derived.last().getAttribute('href'))!);
  expect(webp.status()).toBe(200);
  expect(webp.headers()['content-type']).toBe('image/webp');
});

/** Clicks a button that asks first and answers OK. */
async function clickAndConfirm(page: Page, button: Locator): Promise<void> {
  page.once('dialog', (dialog) => void dialog.accept());
  await button.click();
}

/** The row of one check on "关于". */
const statusRow = (page: Page, name: string) =>
  page
    .getByTestId('system-status')
    .getByRole('listitem')
    .filter({ has: page.getByText(name, { exact: true }) });

// The off-site backup (docs/adr/0032): a private bucket of its own, tested before it can be
// switched on; the worker copies the daily backups, encrypted, and the page and "关于" say so. The
// switch of the daily backup stops it. Backup files are placed by the test: taking one needs
// pg_dump, which the restore drill of the acceptance covers.
test('the admin copies the daily backups to a private bucket, encrypted', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  const offsite = await createTestBucket(s3!, 'e2e-offsite', { private: true });
  const driver = createR2Driver(offsite.driverOptions);
  const today = backupFileName('daily', new Date());
  const yesterday = backupFileName('daily', new Date(Date.now() - 86_400_000));
  const manual = backupFileName('manual', new Date(Date.now() - 3_600_000));
  for (const [name, size] of [
    [today, 3000],
    [yesterday, 2000],
    [manual, 1000],
  ] as const) {
    await writeFile(join(E2E.backupsDir, name), `PGDMP ${'x'.repeat(size)}`);
  }
  const dailies = (await readdir(E2E.backupsDir)).filter((f) => f.startsWith('daily-')).sort();
  const copies = async () => {
    const keys: string[] = [];
    for await (const o of driver.list()) keys.push(o.key);
    return keys.sort();
  };
  try {
    await logIn(page, E2E.admin);
    await page.goto('/settings/backups');
    const card = page.getByTestId('offsite');
    const state = page.getByTestId('offsite-state');
    await expect(state).toHaveText('Not set up');
    const keyId = (await page.getByTestId('offsite-key-id').textContent())!.trim();
    expect(keyId).toMatch(/^[0-9a-f]{16}$/);

    await card.getByLabel('Account ID').fill(ACCOUNT_ID);
    await card.getByLabel('Access Key ID').fill(s3!.accessKeyId);
    await card.getByLabel('Secret Access Key').fill(s3!.secretAccessKey);
    await card.getByLabel('Bucket', { exact: true }).fill(offsite.name);
    await card.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status')).toHaveText('Saved. Test the connection.');
    await expect(state).toHaveText('Off');
    await expect(card.getByLabel('Secret Access Key')).toHaveValue('');
    await expect(card.getByRole('button', { name: 'Switch on off-site backup' })).toBeDisabled();

    await card.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Test finished; see the steps under Off-site backup.',
    );
    const steps = page.getByTestId('offsite-steps').getByRole('listitem');
    await expect(steps).toContainText([
      'Write a test file · Passed',
      'Read it back · Passed',
      'Find it in the listing · Passed',
      'Delete it · Passed',
    ]);
    expect(await copies()).toEqual([]);

    await card.getByRole('button', { name: 'Switch on off-site backup' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'The off-site backup is on; the first sync is queued.',
    );
    await expect(state).toHaveText('On');

    // The worker copies the daily backups only, each as the backup + 44 bytes, under the key whose
    // fingerprint the page shows; anonymous reads are refused.
    await expect
      .poll(copies, { timeout: 30_000 })
      .toEqual(dailies.map((name) => `${name}.enc`).sort());
    for (const name of [today, yesterday]) {
      const local = await stat(join(E2E.backupsDir, name));
      expect((await driver.stat(`${name}.enc`))?.size).toBe(local.size + 44);
      const head = Buffer.from(
        await new Response(await driver.get(`${name}.enc`, { start: 0, end: 15 })).arrayBuffer(),
      );
      expect(head.subarray(0, 6).toString('latin1')).toBe('BPXBAK');
      expect(head.subarray(8, 16).toString('hex')).toBe(keyId);
      expect(head.includes(Buffer.from('PGDMP'))).toBe(false);
    }
    expect((await fetch(`${offsite.publicBaseUrl}/${today}.enc`)).status).toBe(403);

    await page.getByRole('button', { name: 'Refresh' }).click();
    await expect(card.getByTestId('offsite-last-sync')).toContainText(
      `daily backups in R2: ${dailies.length}`,
    );
    const fileRow = (name: string) => page.getByRole('row').filter({ hasText: name });
    await expect(fileRow(today).getByTestId('offsite-cell')).toHaveText('Synced');
    await expect(fileRow(manual).getByTestId('offsite-cell')).toHaveText('Local only');
    await expect(page.getByRole('row').filter({ hasText: 'Off-site sync' }).first()).toContainText(
      `Succeeded · ${dailies.length} uploaded`,
    );

    // "立即同步" queues one more; nothing new to copy.
    await card.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Sync queued for the worker; click Refresh later to see the result.',
    );

    // "关于" reports the newest copy.
    await page.goto('/about');
    await expect(statusRow(page, 'Off-site backup')).toContainText(
      `Newest daily backup in R2: ${today}`,
    );
    await expect(statusRow(page, 'Off-site backup')).toContainText(`Bucket: ${offsite.name}`);

    // The switch of the daily backup: off stops the daily backup and the sync.
    await page.goto('/settings/backups');
    await clickAndConfirm(page, page.getByRole('button', { name: 'Switch off daily backups' }));
    await expect(page.getByRole('status')).toHaveText('Daily backups are switched off.');
    await expect(page.getByTestId('backups-switched-off')).toBeVisible();
    await expect(page.getByText('Switched off', { exact: true })).toBeVisible();
    await expect(card.getByRole('button', { name: 'Sync now' })).toBeDisabled();
    await expect(card).toContainText('Daily backups are switched off, so nothing is synced');
    // Files stay; a backup can still be started by hand.
    await expect(fileRow(today)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Back up now' })).toBeEnabled();
    await page.goto('/about');
    await expect(statusRow(page, 'Daily backups')).toContainText(
      'An admin switched daily backups off',
    );
    await expect(statusRow(page, 'Off-site backup')).toContainText(
      'Daily backups are switched off, so nothing is copied off-site.',
    );

    await page.goto('/settings/backups');
    await page.getByRole('button', { name: 'Switch on daily backups' }).click();
    await expect(page.getByRole('status')).toHaveText(
      'Daily backups are switched on; the schedule is back within a minute.',
    );
    await expect(page.getByTestId('backups-switched-off')).toHaveCount(0);

    // Editors can do none of it.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    for (const action of [
      'toggle',
      'offsiteSave',
      'offsiteTest',
      'offsiteEnable',
      'offsiteDisable',
      'offsiteSync',
      'offsiteRemove',
    ]) {
      const response = await page.request.post(`/settings/backups?/${action}`, {
        headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
        form: { enabled: 'false', bucket: 'taken-over' },
      });
      expect(response.status(), action).toBe(403);
    }
    await page.context().clearCookies();
    await logIn(page, E2E.admin);

    // Switched off, the settings can go; the copies stay in the bucket.
    await page.goto('/settings/backups');
    await expect(card.getByRole('button', { name: 'Remove settings' })).toHaveCount(0);
    await clickAndConfirm(page, card.getByRole('button', { name: 'Switch off off-site backup' }));
    await expect(page.getByRole('status')).toHaveText(
      'The off-site backup is off; backups in R2 are kept.',
    );
    await card.getByRole('button', { name: 'Remove settings' }).click();
    await expect(page.getByRole('status')).toHaveText('Off-site backup settings removed.');
    await expect(state).toHaveText('Not set up');
    expect(await copies()).toHaveLength(dailies.length);
  } finally {
    for (const name of [today, yesterday, manual]) {
      await rm(join(E2E.backupsDir, name), { force: true });
    }
    await offsite.remove();
  }
});

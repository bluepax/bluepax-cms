// End-to-end tests of the M3 items (chapter 12, docs/adr/0026–0027), against the same instance
// as m1.spec.ts and m2.spec.ts. R2 is the S3 emulator (deploy/dev/compose.yaml, the CI service
// `s3`): without TEST_S3_ENDPOINT these tests are skipped.
import { expect, test } from '@playwright/test';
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
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(state).toHaveText('Test passed with a warning');
});

test('editors cannot see or change the R2 settings', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  await logIn(page, E2E.editor);
  expect((await page.goto('/media/storage'))?.status()).toBe(403);
  for (const action of ['r2Save', 'r2Test', 'r2Remove']) {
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

test('the admin removes the R2 settings', async ({ page }) => {
  test.skip(!s3, 'needs the S3 emulator (TEST_S3_ENDPOINT)');
  await logIn(page, E2E.admin);
  await page.goto('/media/storage');
  await page.getByRole('button', { name: 'Remove R2 settings' }).click();
  await expect(page.getByRole('status')).toHaveText('R2 settings removed.');
  await expect(page.getByTestId('r2-state')).toHaveText('Not connected');
  await expect(page.getByLabel('Account ID')).toHaveValue('');
});

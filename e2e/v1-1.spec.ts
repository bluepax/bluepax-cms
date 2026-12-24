// End-to-end tests of 1.1 (chapter 28, "看板"; docs/adr/0054 and 0055), against the same
// instance as the earlier spec files: set up by this version from the blog preset, so
// `insights` is on from the start. Each later 1.1 feature adds its tests here.
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import { E2E } from './config.ts';
import { createFakeGoogle, FAKE_GA4_PROPERTY } from './fake-google.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

const panels = (page: Page) =>
  page
    .locator('[data-panel]')
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-panel')));

test('the dashboards show every panel, with the technical health from this instance', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  // One menu entry, right after SEO.
  const menu = await page
    .locator('aside nav a')
    .evaluateAll((links) => links.map((link) => link.getAttribute('href')));
  expect(menu.indexOf('/insights')).toBe(menu.indexOf('/seo') + 1);

  await page.locator('aside nav a[href="/insights"]').click();
  await expect(page.getByRole('heading', { level: 1, name: 'Insights' })).toBeVisible();
  expect(await panels(page)).toEqual([
    'search-performance',
    'opportunities',
    'indexing',
    'traffic',
    'content-audit',
    'technical-health',
  ]);
  // 28 days unless asked otherwise.
  await expect(page.locator('[data-range] [aria-current="true"]')).toHaveText('Last 28 days');

  // The technical health is real: the earlier specs published content and reported 404s.
  const health = page.locator('[data-panel="technical-health"]');
  await expect(health.locator('[data-pending]')).toHaveCount(0);
  await expect(health.locator('[data-health="redirect-hits"]')).toBeVisible();
  const publishing = health.locator('[data-health="publishing"]');
  await expect(publishing.getByTestId('publishing-summary')).not.toHaveText(
    'Publications in this period: 0.',
  );
  await expect(publishing.getByRole('img', { name: 'Publications per day' })).toBeVisible();
  await expect(publishing.locator('li').first()).toBeVisible();
  const notFound = health.locator('[data-health="not-found"]');
  await expect(notFound.getByRole('link', { name: 'Open the 404 log' })).toHaveAttribute(
    'href',
    '/seo/not-found?days=28',
  );

  // The chart can be read without a pointer: the arrow keys, and the table under it.
  const chart = publishing.getByRole('group', { name: /^Chart: Publications per day/ });
  await chart.focus();
  await page.keyboard.press('End');
  const today = new Date().toISOString().slice(0, 4);
  await expect(chart.locator('[aria-live]')).toContainText(today);
  await page.keyboard.press('Escape');
  await expect(chart.locator('[aria-live]')).toHaveText('');
  await publishing.getByText('Data table').click();
  await expect(publishing.locator('details table tbody tr')).toHaveCount(28);

  // Another range: in the address, in every number and chart.
  await page.locator('[data-range]').getByRole('link', { name: 'Last 7 days' }).click();
  await expect(page).toHaveURL(/\/insights\?days=7$/);
  await expect(publishing.locator('details table tbody tr')).toHaveCount(7);
  await expect(notFound.getByRole('link', { name: 'Open the 404 log' })).toHaveAttribute(
    'href',
    '/seo/not-found?days=7',
  );

  // The GEO tab keeps the range and shows its four panels; two are still to come.
  await page.getByRole('link', { name: 'GEO', exact: true }).click();
  await expect(page).toHaveURL(/\/insights\/geo\?days=7$/);
  expect(await panels(page)).toEqual([
    'ai-crawlers',
    'ai-referrals',
    'citations',
    'content-readiness',
  ]);
  await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(1);
});

// docs/acceptance/1.1.md, K4: what the scan lists is what the content is like, and a problem
// is gone at the next scan after the fix is live (docs/adr/0056).
test('the content panels list a problem and drop it at the next scan after the fix', async ({
  page,
}) => {
  test.setTimeout(120_000);
  page.on('dialog', (dialog) => void dialog.accept());
  // An editor may view the dashboards, so an editor may scan.
  await logIn(page, E2E.editor);
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Audit me');
  await page.locator('input[name=slug]').fill('audit-me');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  const editor = new URL(page.url()).pathname;
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  await page.goto('/insights?days=7');
  const audit = page.locator('[data-panel="content-audit"]');
  const listed = (panel: typeof audit, category: string) =>
    panel.locator(`[data-category="${category}"] a`, { hasText: 'Audit me' });
  const scanAgain = async (panel: typeof audit) => {
    const before = await panel.getByTestId('scan-summary').textContent();
    await panel.getByRole('button', { name: /^Scan/ }).click();
    // The page updates by itself when the worker is done.
    await expect(panel.getByTestId('scan-summary')).not.toHaveText(before ?? '', {
      timeout: 60_000,
    });
    await expect(panel.locator('[data-scan="running"]')).toHaveCount(0);
    await expect(panel.getByTestId('scan-summary')).toContainText('Last scan:');
  };
  await scanAgain(audit);
  await expect(page).toHaveURL(/\/insights\?days=7$/);
  // The new page has no description, no Chinese version and links to nothing.
  for (const category of ['missing-meta', 'missing-translation', 'no-internal-links']) {
    await expect(listed(audit, category), category).toHaveCount(1);
  }
  await expect(listed(audit, 'broken-links')).toHaveCount(0);
  await expect(
    audit.getByRole('img', { name: 'Problems found by the content audit' }),
  ).toBeVisible();
  // Every category of the panel is there, with its number.
  await expect(audit.locator('[data-category]')).toHaveCount(9);
  const count = async (category: string) =>
    Number(await audit.locator(`[data-category="${category}"]`).getAttribute('data-count'));
  const metaBefore = await count('missing-meta');
  expect(metaBefore).toBeGreaterThan(0);

  // From the entry to the editor of that language version; the fix is published.
  const meta = audit.locator('[data-category="missing-meta"]');
  await meta.locator('summary').click();
  await meta.getByRole('link', { name: 'Audit me' }).click();
  await expect(page).toHaveURL(new RegExp(`${editor}\\?locale=en$`));
  await page.locator('textarea[name="seo.metaDescription"]').fill('A page the audit looked at.');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  // Still listed until the next scan; then gone, and only that.
  await page.goto('/insights?days=7');
  await expect(listed(audit, 'missing-meta')).toHaveCount(1);
  await scanAgain(audit);
  await expect(listed(audit, 'missing-meta')).toHaveCount(0);
  expect(await count('missing-meta')).toBe(metaBefore - 1);
  await expect(listed(audit, 'missing-translation')).toHaveCount(1);

  // The readiness panel on the GEO tab reads the same scan.
  await page.getByRole('link', { name: 'GEO', exact: true }).click();
  const readiness = page.locator('[data-panel="content-readiness"]');
  await expect(readiness.getByTestId('scan-summary')).toContainText('Last scan:');
  // Four categories: the earlier specs switched the catalog on, so its specs are checked.
  await expect(readiness.locator('[data-category]')).toHaveCount(4);
  await expect(listed(readiness, 'no-summary')).toHaveCount(1);
  await expect(listed(readiness, 'stale')).toHaveCount(0);

  // Each scan someone asked for is in the audit log.
  await page.context().clearCookies();
  await logIn(page, E2E.admin);
  await page.goto('/users/audit');
  await expect(page.getByText('insights.content_scan').first()).toBeVisible();
});

test('the settings of the dashboards are for admins; editors see the panels only', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  await page.goto('/insights/settings');
  await page.locator('select[name=defaultCountry]').selectOption('DE');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toBeVisible();
  await page.reload();
  await expect(page.locator('select[name=defaultCountry]')).toHaveValue('DE');
  // Not a country: refused, the stored one stays.
  expect((await post(page, '/insights/settings?/save', { defaultCountry: 'XX' })).status()).toBe(
    400,
  );
  // The brand terms are the site's, shown here with the way to them.
  await expect(
    page.getByTestId('insights-brand-terms').getByRole('link', { name: /Settings → Site/ }),
  ).toHaveAttribute('href', '/settings');
  // The system status lists the data sources while the module is on: none set up is fine.
  await page.goto('/about');
  const sources = page.getByTestId('system-status').locator('li', { hasText: 'Data source sync' });
  await expect(sources).toContainText('No data source is configured yet');
  // The configuration export carries the section.
  const exported = await page.request.get('/settings/config/download');
  expect(exported.status()).toBe(200);
  expect(await exported.text()).toContain('insights:\n  defaultCountry: DE\n');

  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await expect(page.locator('aside nav a[href="/insights"]')).toBeVisible();
  await page.goto('/insights');
  expect((await panels(page)).length).toBe(6);
  await expect(page.getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
  expect((await page.goto('/insights/settings'))?.status()).toBe(403);
  expect((await post(page, '/insights/settings?/save', { defaultCountry: 'FR' })).status()).toBe(
    403,
  );

  await page.context().clearCookies();
  await logIn(page, E2E.admin);
  await page.goto('/insights/settings');
  await expect(page.locator('select[name=defaultCountry]')).toHaveValue('DE');
  await page.locator('select[name=defaultCountry]').selectOption('');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toBeVisible();
});

let eventsToken = '';
const GPTBOT =
  'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.3; +https://openai.com/gptbot)';
/** Inside the ranges shipped for GPTBot; the frontend reads it from the header named below. */
const OPENAI_ADDRESS = '20.171.206.5';

// docs/acceptance/1.1.md, K5 and K8 (docs/adr/0057): the example frontend, with nothing but the
// public SDK, reports the requests of crawlers and the hits of 301 entries; the dashboards count
// verified and unverified visits apart, and a forged User-Agent is unverified.
test('crawler visits and 301 hits reach the dashboards from the example frontend', async ({
  page,
}) => {
  test.setTimeout(150_000);
  page.on('dialog', (dialog) => void dialog.accept());
  await logIn(page, E2E.admin);

  // The list of crawlers: the built-in ones, with the tick the robots form set earlier (m2).
  await page.goto('/seo/crawlers');
  const list = page.getByTestId('crawlers');
  const row = (name: string) => list.locator(`tr[data-crawler="${name}"]`);
  await expect(list.locator('tbody tr')).toHaveCount(20);
  await expect(row('GPTBot').locator('input[name=blocked]')).toBeChecked();
  await expect(row('GPTBot').locator('[data-ranges="builtin"]')).toBeVisible();
  // A search engine's crawler is counted only; a robots-only name cannot be counted.
  await expect(row('Googlebot').locator('input[name=tracked]')).toBeChecked();
  await expect(row('Googlebot').locator('input[name=blocked]')).toHaveCount(0);
  await expect(row('Google-Extended').locator('input[name=tracked]')).toHaveCount(0);
  await expect(page.getByTestId('crawlers-not-counting')).toHaveCount(0);

  // No request leaves the machine here: the files cannot be read, the shipped ranges stay.
  await page.getByRole('button', { name: 'Read address ranges now' }).click();
  await expect(page.getByRole('status')).toContainText(
    /Address ranges read: 0 files updated, \d+ failed/,
  );
  await expect(row('GPTBot').locator('[data-ranges="builtin"]')).toBeVisible();
  await expect(row('GPTBot').locator('[data-ranges-error]')).toBeVisible();

  // A crawler of the admin's own, turned away in robots.txt.
  await page.getByRole('link', { name: 'Add a crawler' }).click();
  await page.locator('input[name=token]').fill('E2EBot');
  await page.locator('input[name=operator]').fill('E2E Corp');
  await page.locator('input[name=blocked]').check();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/seo/crawlers?saved`);
  await expect(page.getByRole('status')).toHaveText('Crawler saved.');
  await expect(list.locator('tbody tr')).toHaveCount(21);
  await page.goto('/seo/robots');
  await expect(page.locator('input[name=blockedAiCrawlers][value=E2EBot]')).toBeChecked();
  await expect(page.locator('main pre')).toContainText(/User-agent: E2EBot\s+Disallow: \//);
  // The same name again is refused, whatever its case.
  await page.goto('/seo/crawlers/new');
  await page.locator('input[name=token]').fill('e2ebot');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('alert')).toHaveText('The list already has a crawler of this name.');

  // A 301 entry, and a token for the frontend.
  await page.goto('/seo/redirects/new');
  await page.locator('input[name=from]').fill('/old-insights');
  await page.locator('input[name=to]').fill('/en');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/seo/redirects?saved`);
  await page.goto('/integration');
  // The specs before this one issued the Delivery Tokens an instance allows: theirs are done.
  await page
    .getByRole('row')
    .filter({ hasText: 'e2e working copies' })
    .getByRole('button', { name: 'Revoke' })
    .click();
  await expect(page.getByText('Token revoked.')).toBeVisible();
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e crawlers');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  eventsToken = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(eventsToken).toMatch(/^bpxd_/);

  // The example frontend behind a gateway that names the visitor in X-Real-IP.
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      ADDRESS_HEADER: 'x-real-ip',
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: eventsToken,
    },
    stdio: 'ignore',
  });
  try {
    const visit = (path: string, headers: Record<string, string>) =>
      fetch(`${E2E.site}${path}`, { headers, redirect: 'manual' }).then((r) => r.status);
    const browser = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0) Chrome/140.0',
      'x-real-ip': '198.51.100.20',
    };
    await expect.poll(() => visit('/en', browser).catch(() => 0), { timeout: 20_000 }).toBe(200);
    expect(await visit('/en', { 'user-agent': GPTBOT, 'x-real-ip': OPENAI_ADDRESS })).toBe(200);
    expect(
      await visit('/en/nothing-for-gptbot?x=1', {
        'user-agent': GPTBOT,
        'x-real-ip': OPENAI_ADDRESS,
      }),
    ).toBe(404);
    // GPTBot's User-Agent from somebody else's address.
    expect(await visit('/en', { 'user-agent': GPTBOT, 'x-real-ip': '198.51.100.99' })).toBe(200);
    expect(await visit('/old-insights', browser)).toBe(301);

    // The frontend sends its events in batches every ten seconds.
    await expect
      .poll(
        async () => {
          await page.goto('/insights/geo?days=7');
          return page.getByTestId('crawler-summary').textContent();
        },
        { timeout: 40_000, intervals: [2000] },
      )
      .toContain('2 verified and 1 unverified visits');
  } finally {
    site.kill();
  }

  const panel = page.locator('[data-panel="ai-crawlers"]');
  await expect(panel.locator('[data-pending]')).toHaveCount(0);
  const cells = panel.locator('tr[data-crawler="GPTBot"] td');
  await expect(cells.nth(1)).toHaveText('2');
  await expect(cells.nth(2)).toHaveText('1');
  await expect(cells.nth(3)).toHaveText('2');
  await expect(panel.locator('tr[data-status="2xx"] td').nth(1)).toHaveText('2');
  await expect(panel.locator('tr[data-status="4xx"] td').nth(1)).toHaveText('1');
  await expect(panel.locator('[data-crawlers="top-pages"]')).toContainText('/en');
  await expect(panel.getByRole('img', { name: 'Visits of crawlers per day' })).toBeVisible();
  await expect(panel.getByTestId('uncrawled-summary')).toContainText('addresses the sitemap lists');

  // The visits one by one, with the address and the reason: for admins.
  await panel.getByRole('link', { name: 'Recent visits' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/insights/geo/visits`);
  const visits = page.getByTestId('visits');
  await expect(visits.locator('tbody tr')).toHaveCount(3);
  await page.locator('select[name=verified]').selectOption('no');
  await page.getByRole('button', { name: 'Filter' }).click();
  await expect(visits.locator('tbody tr')).toHaveCount(1);
  await expect(visits.locator('tbody tr')).toContainText('198.51.100.99');
  await expect(visits.locator('td[data-reason="not_in_ranges"]')).toContainText('Unverified');
  await page.locator('select[name=verified]').selectOption('yes');
  await page.getByRole('button', { name: 'Filter' }).click();
  await expect(visits.locator('td[data-reason="ip_range"]')).toHaveCount(2);
  await expect(visits.locator('tbody')).toContainText('/en/nothing-for-gptbot');

  // The hit of the 301 entry, in the technical health panel.
  await page.goto('/insights?days=7');
  const hits = page.locator('[data-health="redirect-hits"]');
  await expect(hits.getByTestId('redirect-hits-summary')).toContainText('1 hits in this range');
  await expect(hits.locator('tbody tr').filter({ hasText: '/old-insights' })).toContainText(
    '→ /en',
  );
  await expect(hits.getByRole('link', { name: 'Open the redirect table' })).toBeVisible();

  // Editors see the numbers; the addresses and the list of crawlers are not theirs.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await page.goto('/insights/geo?days=7');
  await expect(page.getByTestId('crawler-summary')).toContainText('2 verified and 1 unverified');
  await expect(page.getByRole('link', { name: 'Recent visits' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'List of crawlers' })).toHaveCount(0);
  expect((await page.goto('/insights/geo/visits'))?.status()).toBe(403);
  expect((await page.goto('/seo/crawlers'))?.status()).toBe(403);
  expect((await post(page, '/seo/crawlers?/save', {})).status()).toBe(403);
  expect((await post(page, '/seo/crawlers?/refresh', {})).status()).toBe(403);
  expect((await post(page, '/seo/crawlers/new?/save', { token: 'EditorBot' })).status()).toBe(403);

  // The admin removes the crawler again; robots.txt lets it in.
  await page.context().clearCookies();
  await logIn(page, E2E.admin);
  await page.goto('/seo/crawlers');
  await row('E2EBot').getByRole('link', { name: 'E2EBot' }).click();
  await page.getByRole('button', { name: 'Delete this crawler' }).click();
  await expect(page).toHaveURL(`${E2E.cms}/seo/crawlers?deleted`);
  await expect(page.getByRole('status')).toHaveText('Crawler deleted; its counts stay.');
  await expect(list.locator('tbody tr')).toHaveCount(20);
  await page.goto('/seo/robots');
  await expect(page.locator('main pre')).not.toContainText('E2EBot');
});

// docs/acceptance/1.1.md, K2 and K3 (docs/adr/0058): the key of a service account, the choice of
// a property, a sync and the three panels of Search Console. Google is the stand-in of
// e2e/fake-google.ts, which checks the signature of the assertion; nothing leaves the machine.
test('Search Console: the key, a property, a sync and the three panels', async ({ page }) => {
  test.setTimeout(180_000);
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const google = createFakeGoogle({ site: E2E.site, publicKey: pair.publicKey });
  await new Promise<void>((resolve) =>
    google.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const keyFile = JSON.stringify({
    type: 'service_account',
    project_id: 'e2e-project',
    private_key_id: 'e2e0000000000000000000000000000000001a2b',
    private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: 'dashboards@e2e-project.iam.gserviceaccount.com',
  });
  page.on('dialog', (dialog) => void dialog.accept());
  const key = page.getByTestId('insights-google');
  const gsc = page.getByTestId('insights-gsc');
  /** Reloads the settings until the latest sync has ended. */
  const synced = async () => {
    await expect(async () => {
      await page.goto('/insights/settings');
      await expect(page.getByTestId('gsc-sync-running')).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 90_000 });
  };

  try {
    await logIn(page, E2E.admin);
    // Before anything is set up the panels say so and lead to the settings.
    await page.goto('/insights');
    const search = page.locator('[data-panel="search-performance"]');
    await expect(search.locator('[data-gsc-empty="off"]')).toBeVisible();
    await expect(search.getByRole('link', { name: /settings/i })).toHaveAttribute(
      'href',
      '/insights/settings',
    );
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);

    await page.goto('/insights/settings');
    await expect(page.getByTestId('gsc-needs-key')).toBeVisible();
    // Not a service account key: refused with the reason.
    await key.locator('textarea[name=key]').fill('{"type":"authorized_user"}');
    await key.getByRole('button', { name: 'Save key' }).click();
    await expect(page.getByRole('status')).toContainText('This is not a service account key');
    await expect(page.getByTestId('google-email')).toHaveCount(0);

    await key.locator('textarea[name=key]').fill(keyFile);
    await key.getByRole('button', { name: 'Save key' }).click();
    await expect(page.getByTestId('google-email')).toHaveText(
      'dashboards@e2e-project.iam.gserviceaccount.com',
    );
    await expect(page.getByTestId('google-key-id')).toHaveText('…1a2b');
    // The key itself never comes back to the browser.
    await page.reload();
    await expect(key.locator('textarea[name=key]')).toHaveValue('');
    const html = await page.content();
    expect(html).not.toContain('PRIVATE KEY');
    expect(html).not.toContain('e2e00000000');

    // Nothing is synced before the connection is tested and a property chosen.
    await expect(page.getByTestId('gsc-test-state')).toContainText('has not been tested');
    await expect(page.getByTestId('gsc-sync-state')).toHaveCount(0);
    expect((await post(page, '/insights/settings?/gscSync', {})).status()).toBe(400);
    await gsc.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByTestId('gsc-test-state')).toContainText('Test passed');
    // A test Google refuses shows its reason right away, without a reload.
    google.state.sitesDenied = true;
    await gsc.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByTestId('gsc-test-state')).toContainText('did not pass');
    google.state.sitesDenied = false;
    await gsc.getByRole('button', { name: 'Test connection' }).click();
    await expect(page.getByTestId('gsc-test-state')).toContainText('Test passed');
    // The properties the account can read; the unverified one is left out.
    const options = gsc.locator('select[name=property] option:not([disabled])');
    await expect(options).toHaveCount(2);
    await expect(options.first()).toContainText(`${E2E.site}/`);
    expect(
      (
        await post(page, '/insights/settings?/gscProperty', { property: 'https://nope.example/' })
      ).status(),
    ).toBe(400);
    await gsc.locator('select[name=property]').selectOption(`${E2E.site}/`);
    await gsc.getByRole('button', { name: 'Save property' }).click();
    await expect(page.getByTestId('gsc-sync-state')).toBeVisible();

    // The first sync starts by itself and brings back 90 days.
    await synced();
    await expect(page.getByTestId('gsc-last-success')).not.toHaveText('None yet');
    await expect(page.getByTestId('gsc-sync-error')).toHaveCount(0);
    // The token of the connection test served the whole sync.
    expect(google.state.requests.token).toBe(1);
    expect(google.state.requests.query).toBeGreaterThan(200);
    expect(google.state.requests.inspect).toBeGreaterThan(0);
    await page.goto('/about');
    const sources = page
      .getByTestId('system-status')
      .locator('li', { hasText: 'Data source sync' });
    await expect(sources).toContainText('Google Search Console: last synced');
    await expect(sources).not.toContainText('No data source is configured yet');

    // The three panels.
    await page.goto('/insights');
    await expect(search.locator('[data-pending]')).toHaveCount(0);
    await expect(search.locator('[data-total="clicks"]')).not.toContainText(/^\s*Clicks\s*0\s*$/);
    await expect(search.locator('[data-total="position"]')).toContainText('9.1');
    await expect(search.getByRole('img', { name: 'Clicks per day' })).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toContainText(
      'example blog',
    );
    await expect(search.locator('[data-gsc-list="pages"] tbody tr').first()).toContainText(
      '/en/blog/hello-world',
    );
    await expect(search.locator('[data-gsc-list="countries"] tbody tr')).toHaveCount(4);
    await expect(search.locator('[data-gsc-list="devices"] tbody tr')).toHaveCount(3);
    await expect(search.locator('[data-gsc-standing]')).toContainText('Data through');
    const found = page.locator('[data-panel="opportunities"]');
    // Ranked 5–20, shown often, seldom clicked; the query that ranks first is none.
    await expect(found.locator('[data-opportunity]')).toHaveCount(3);
    await expect(found.locator('[data-opportunity="example blog"]')).toHaveCount(0);
    await expect(found.locator('[data-opportunity="marmalade recipe"]')).toContainText(
      '/en/blog/hello-world',
    );
    const indexing = page.locator('[data-panel="indexing"]');
    await expect(indexing.locator('[data-count="indexed"]')).not.toContainText(/^\s*\D*0\s*$/);
    await expect(indexing.locator('[data-count="not-indexed"]')).toContainText('0');
    await expect(indexing.locator('[data-count="unchecked"]')).toContainText('0');
    await expect(indexing.locator('[data-sitemap]')).toHaveCount(1);
    await expect(indexing.locator('[data-sitemap]')).toContainText(`${E2E.site}/sitemap.xml`);

    // One country: totals for any, queries and pages only for the default one.
    await search.locator('select[name=country]').selectOption('DE');
    await search.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/country=DE/);
    await expect(search.locator('[data-gsc-list="devices"] tbody tr')).toHaveCount(1);
    await expect(search.getByTestId('gsc-scope-note')).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"]')).toHaveCount(0);
    await expect(found.getByTestId('opportunities-scope-note')).toBeVisible();

    // Editors see the panels and cannot touch the key or the sync.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    await page.goto('/insights');
    await expect(search.locator('[data-total="clicks"]')).toBeVisible();
    for (const action of ['googleSave', 'googleRemove', 'gscTest', 'gscProperty', 'gscSync']) {
      expect((await post(page, `/insights/settings?/${action}`, {})).status(), action).toBe(403);
    }
    await page.context().clearCookies();
    await logIn(page, E2E.admin);

    // The account is taken off the property, and an address is no longer indexed: the sync
    // fails, the system status warns and the panels keep what they had.
    google.state.denied = true;
    await page.goto('/insights/settings');
    await gsc.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').first()).toBeVisible();
    await synced();
    await expect(page.getByTestId('gsc-sync-error')).toContainText('Google refused');
    await page.goto('/about');
    await expect(sources).toContainText('The latest sync of a data source failed');
    await page.goto('/insights');
    await expect(search.locator('[data-gsc-standing="failed"]')).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toBeVisible();

    google.state.denied = false;
    google.state.notIndexed.set(`${E2E.site}/en`, {
      verdict: 'NEUTRAL',
      coverageState: 'Excluded by ‘noindex’ tag',
      robotsTxtState: 'ALLOWED',
      indexingState: 'BLOCKED_BY_META_TAG',
      pageFetchState: 'SUCCESSFUL',
    });
    await page.goto('/insights/settings');
    await gsc.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').first()).toBeVisible();
    await synced();
    await expect(page.getByTestId('gsc-sync-error')).toHaveCount(0);
    await page.goto('/about');
    await expect(sources).not.toContainText('failed');
    await page.goto('/insights');
    await expect(indexing.locator('[data-count="not-indexed"]')).toContainText('1');
    await expect(indexing.locator('tr[data-reason="noindex"]')).toContainText('1');
    await expect(indexing.locator('[data-not-indexed="/en"]')).toBeVisible();

    // Both steps are in the audit log, without the key.
    await page.goto('/users/audit');
    for (const action of ['insights.google_save', 'insights.gsc_property', 'insights.gsc_sync']) {
      await expect(page.getByText(action).first()).toBeVisible();
    }

    // Removing the key stops the sync and keeps what was brought back.
    await page.goto('/insights/settings');
    await key.getByRole('button', { name: 'Remove key' }).click();
    await expect(page.getByTestId('gsc-needs-key')).toBeVisible();
    await expect(page.getByTestId('google-email')).toHaveCount(0);
    await page.goto('/about');
    await expect(sources).toContainText('No data source is configured yet');
    await page.goto('/insights');
    await expect(search.locator('[data-gsc-standing="off"]')).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toBeVisible();
  } finally {
    google.server.closeAllConnections();
    await new Promise((resolve) => google.server.close(resolve));
  }
});

// docs/acceptance/1.1.md, K5 and K6 (docs/adr/0059): the GA4 property, its test, a sync and the
// two panels it fills. Google is the stand-in of e2e/fake-google.ts; nothing leaves the machine.
test('GA4: the property, a sync, traffic and AI referrals', async ({ page }) => {
  test.setTimeout(180_000);
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const google = createFakeGoogle({ site: E2E.site, publicKey: pair.publicKey });
  await new Promise<void>((resolve) =>
    google.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const keyFile = JSON.stringify({
    type: 'service_account',
    project_id: 'e2e-project',
    private_key_id: 'e2e0000000000000000000000000000000002c3d',
    private_key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    client_email: 'dashboards@e2e-project.iam.gserviceaccount.com',
  });
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  const key = page.getByTestId('insights-google');
  const ga4 = page.getByTestId('insights-ga4');
  const ai = page.getByTestId('insights-ai-sources');
  const notice = (text: string | RegExp) => page.getByRole('status').filter({ hasText: text });
  /** Reloads the settings until the latest sync has ended. */
  const synced = async () => {
    await expect(async () => {
      await page.goto('/insights/settings');
      await expect(page.getByTestId('ga4-sync-running')).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 90_000 });
  };

  try {
    await logIn(page, E2E.admin);
    // Before anything is set up both panels say so and lead to the settings.
    await page.goto('/insights');
    const traffic = page.locator('[data-panel="traffic"]');
    await expect(traffic.locator('[data-ga4-empty="off"]')).toBeVisible();
    await expect(traffic.getByRole('link', { name: /settings/i })).toHaveAttribute(
      'href',
      '/insights/settings',
    );
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);
    await page.goto('/insights/geo');
    const referrals = page.locator('[data-panel="ai-referrals"]');
    await expect(referrals.locator('[data-ga4-empty="off"]')).toBeVisible();
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(1);

    // GA4 shares the service account key of Search Console.
    await page.goto('/insights/settings');
    await expect(page.getByTestId('ga4-needs-key')).toBeVisible();
    expect(
      (
        await post(page, '/insights/settings?/ga4Property', { property: FAKE_GA4_PROPERTY })
      ).status(),
    ).toBe(400);
    await key.locator('textarea[name=key]').fill(keyFile);
    await key.getByRole('button', { name: 'Save key' }).click();
    await expect(page.getByTestId('google-email')).toBeVisible();

    // A measurement ID is no property ID; nothing is synced before a test passes.
    expect(
      (await post(page, '/insights/settings?/ga4Property', { property: 'G-ABC1234567' })).status(),
    ).toBe(400);
    expect((await post(page, '/insights/settings?/ga4Sync', {})).status()).toBe(400);
    // A property the account is no user of: the test says why.
    await ga4.locator('input[name=property]').fill('999999999');
    await ga4.getByRole('button', { name: 'Save property' }).click();
    await expect(notice('The property is saved')).toBeVisible();
    await expect(page.getByTestId('ga4-test-state')).toContainText('Not tested yet');
    await ga4.getByRole('button', { name: 'Test connection' }).click();
    await expect(notice('Google refused the request')).toBeVisible();
    await expect(page.getByTestId('ga4-test-state')).toContainText('did not pass');
    await expect(page.getByTestId('ga4-sync-state')).toHaveCount(0);

    // Another property is confirmed first; its test starts the first sync, 90 days.
    expect(dialogs).toEqual([]);
    await ga4.locator('input[name=property]').fill(FAKE_GA4_PROPERTY);
    await ga4.getByRole('button', { name: 'Save property' }).click();
    await expect(notice('The property is saved')).toBeVisible();
    expect(dialogs).toHaveLength(1);
    await ga4.getByRole('button', { name: 'Test connection' }).click();
    await expect(notice('The first sync has started')).toBeVisible();
    await expect(page.getByTestId('ga4-sync-state')).toContainText('Asia/Shanghai');
    await synced();
    await expect(page.getByTestId('ga4-last-success')).not.toHaveText('None yet');
    await expect(page.getByTestId('ga4-sync-error')).toHaveCount(0);
    // Two tests, then two calls for each of the 90 days.
    expect(google.state.requests.ga4).toBe(182);
    expect(google.state.requests.token).toBe(1);
    await page.goto('/about');
    const sources = page
      .getByTestId('system-status')
      .locator('li', { hasText: 'Data source sync' });
    await expect(sources).toContainText('Google Analytics 4: last synced');

    // Traffic and conversions: 28 days, 27 of them with data (today has none yet).
    await page.goto('/insights');
    await expect(traffic.locator('[data-total="sessions"]')).toContainText('5,400');
    await expect(traffic.locator('[data-total="engagement"]')).toContainText('62.0%');
    await expect(traffic.locator('[data-total="key-events"]')).toContainText('243');
    await expect(traffic.locator('[data-total="users"]')).toContainText('160');
    await expect(traffic.getByRole('img', { name: 'Sessions per day' })).toBeVisible();
    await expect(traffic.getByRole('img', { name: 'Key events per day' })).toBeVisible();
    await expect(traffic.locator('[data-ga4-list="channels"] tbody tr')).toHaveCount(6);
    await expect(traffic.locator('[data-ga4-list="channels"] tbody tr').first()).toContainText(
      'Organic Search',
    );
    await expect(traffic.locator('[data-ga4-list="landing-pages"] tbody tr').first()).toContainText(
      '/en',
    );
    await expect(traffic.locator('[data-ga4-list="events"] tbody tr').first()).toContainText(
      'inquiry_submit',
    );
    // The one path that is a live post, both spellings of it counted: 160 views a day.
    const popular = traffic.locator('[data-ga4-list="posts"] tbody tr');
    await expect(popular).toHaveCount(1);
    await expect(popular).toContainText('4,320');
    await expect(popular.getByRole('link')).toHaveAttribute(
      'href',
      /^\/posts\/[0-9a-f-]+\?locale=en$/,
    );
    await expect(traffic.locator('[data-ga4-standing="ok"]')).toContainText('Asia/Shanghai');
    await page.goto('/insights?days=7');
    await expect(traffic.locator('[data-total="sessions"]')).toContainText('1,200');

    // AI referrals: 20 of 200 sessions a day come from the built-in assistants.
    await page.goto('/insights/geo');
    await expect(referrals.locator('[data-total="sessions"]')).toContainText('540');
    await expect(referrals.locator('[data-total="share"]')).toContainText('10.0%');
    await expect(referrals.getByRole('img', { name: /AI assistants per day/ })).toBeVisible();
    const assistants = referrals.locator('[data-ai-list="assistants"] tbody tr');
    await expect(assistants).toHaveCount(4);
    await expect(assistants.first()).toContainText('ChatGPT');
    await expect(referrals.locator('[data-ai-list="sources"] tbody tr').first()).toContainText(
      'chatgpt.com',
    );
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(1);

    // A host name of the admin's own re-sorts what was brought back; a bad line is refused.
    await referrals.getByRole('link', { name: 'Edit the list of sources' }).click();
    await expect(page).toHaveURL(/\/insights\/settings#ai-sources$/);
    await expect(page.getByTestId('ai-sources-builtin')).toContainText('ChatGPT (chatgpt.com');
    await ai.locator('textarea[name=aiSources]').fill('not a host');
    await ai.getByRole('button', { name: 'Save sources' }).click();
    await expect(ai.getByRole('alert')).toContainText('host name');
    await ai.locator('textarea[name=aiSources]').fill('https://Assistant.Example/chat\n');
    await ai.getByRole('button', { name: 'Save sources' }).click();
    await expect(notice('The AI referral sources are saved')).toBeVisible();
    await page.reload();
    await expect(ai.locator('textarea[name=aiSources]')).toHaveValue('assistant.example');
    await page.goto('/insights/geo');
    await expect(assistants).toHaveCount(5);
    await expect(referrals.locator('[data-total="share"]')).toContainText('11.5%');

    // Editors see both panels and cannot touch the property, the sync or the list.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    await page.goto('/insights/geo');
    await expect(referrals.locator('[data-total="sessions"]')).toBeVisible();
    await expect(referrals.getByRole('link', { name: 'Edit the list of sources' })).toHaveCount(0);
    await page.goto('/insights');
    await expect(traffic.locator('[data-total="sessions"]')).toBeVisible();
    for (const action of ['ga4Property', 'ga4Test', 'ga4Sync', 'ga4Remove', 'aiSources']) {
      expect((await post(page, `/insights/settings?/${action}`, {})).status(), action).toBe(403);
    }
    await page.context().clearCookies();
    await logIn(page, E2E.admin);

    // The account is taken off the property: the sync fails, the system status warns and the
    // panels keep what they had. Back on, the next sync clears the failure.
    google.state.denied = true;
    await page.goto('/insights/settings');
    await ga4.getByRole('button', { name: 'Sync now' }).click();
    await expect(notice('The sync has started')).toBeVisible();
    await synced();
    await expect(page.getByTestId('ga4-sync-error')).toContainText('Google refused the request');
    await page.goto('/about');
    await expect(sources).toContainText('The latest sync of a data source failed');
    await page.goto('/insights');
    await expect(traffic.locator('[data-ga4-standing="failed"]')).toBeVisible();
    await expect(traffic.locator('[data-total="sessions"]')).toContainText('5,400');
    google.state.denied = false;
    await page.goto('/insights/settings');
    await ga4.getByRole('button', { name: 'Sync now' }).click();
    await synced();
    await expect(page.getByTestId('ga4-sync-error')).toHaveCount(0);
    await page.goto('/about');
    await expect(sources).not.toContainText('failed');

    await page.goto('/users/audit');
    for (const action of ['insights.ga4_property', 'insights.ga4_sync', 'insights.update']) {
      await expect(page.getByText(action).first()).toBeVisible();
    }

    // Removing the property is confirmed; it stops the sync and keeps what was brought back.
    await page.goto('/insights/settings');
    await ga4.getByRole('button', { name: 'Remove property' }).click();
    await expect(notice('The property is removed')).toBeVisible();
    expect(dialogs).toHaveLength(2);
    await expect(ga4.locator('input[name=property]')).toHaveValue('');
    await expect(page.getByTestId('ga4-sync-state')).toHaveCount(0);
    await page.goto('/about');
    await expect(sources).toContainText('No data source is configured yet');
    await page.goto('/insights');
    await expect(traffic.locator('[data-ga4-standing="off"]')).toBeVisible();
    await expect(traffic.locator('[data-total="sessions"]')).toContainText('5,400');

    // Left as the other tests expect it: no key, no host names of its own.
    await page.goto('/insights/settings');
    await ai.locator('textarea[name=aiSources]').fill('');
    await ai.getByRole('button', { name: 'Save sources' }).click();
    await expect(notice('The AI referral sources are saved')).toBeVisible();
    await key.getByRole('button', { name: 'Remove key' }).click();
    await expect(page.getByTestId('ga4-needs-key')).toBeVisible();
  } finally {
    google.server.closeAllConnections();
    await new Promise((resolve) => google.server.close(resolve));
  }
});

test('switching insights off removes the dashboards for everyone, and on brings them back', async ({
  page,
}) => {
  test.setTimeout(60_000);
  await logIn(page, E2E.admin);
  await page.goto('/settings/modules');
  const row = page.locator('li[data-module="insights"]');
  await expect(row.getByText('On', { exact: true })).toBeVisible();
  await row.getByRole('button', { name: 'Switch off Insights' }).click();
  await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
  try {
    await expect(page.locator('aside nav a[href="/insights"]')).toHaveCount(0);
    for (const address of [
      '/insights',
      '/insights/geo',
      '/insights/geo/visits',
      '/insights/settings',
    ]) {
      expect((await page.goto(address))?.status(), address).toBe(404);
    }
    // The frontend is told not to report, and what it still sends is answered and dropped
    // (docs/adr/0057); the list of crawlers stays, it belongs to SEO.
    const api = (path: string, init: RequestInit = {}) =>
      fetch(`${E2E.cms}/api/delivery/v1${path}`, {
        ...init,
        headers: { authorization: `Bearer ${eventsToken}`, 'content-type': 'application/json' },
      });
    expect(await (await api('/seo/crawlers')).json()).toMatchObject({ reporting: false });
    const dropped = await api('/events', {
      method: 'POST',
      body: JSON.stringify({
        events: [
          {
            type: 'crawler_visit',
            path: '/en',
            status: 200,
            userAgent: GPTBOT,
            ip: OPENAI_ADDRESS,
          },
          { type: 'redirect_hit', path: '/old-insights' },
        ],
      }),
    });
    expect(dropped.status).toBe(202);
    expect(await dropped.json()).toEqual({ accepted: 2, recorded: 0 });
    await page.goto('/seo/crawlers');
    await expect(page.getByTestId('crawlers-not-counting')).toBeVisible();
    expect((await post(page, '/insights/settings?/save', { defaultCountry: 'DE' })).status()).toBe(
      404,
    );
    expect((await post(page, '/insights?/scan', {})).status()).toBe(404);
    expect((await post(page, '/insights/geo?/scan', {})).status()).toBe(404);
    await page.goto('/users/roles');
    await expect(page.locator('input[name=permission][value="pages.edit"]').first()).toBeVisible();
    await expect(page.locator('input[name=permission][value="insights.view"]')).toHaveCount(0);
    // The system status no longer lists the data sources.
    await page.goto('/about');
    await expect(page.getByTestId('system-status')).toBeVisible();
    await expect(page.getByTestId('system-status').getByText('Data source sync')).toHaveCount(0);
  } finally {
    await page.goto('/settings/modules');
    await row.getByRole('button', { name: 'Switch on Insights' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is on.');
  }
  expect(
    await (
      await fetch(`${E2E.cms}/api/delivery/v1/seo/crawlers`, {
        headers: { authorization: `Bearer ${eventsToken}` },
      })
    ).json(),
  ).toMatchObject({ reporting: true });
  // Nothing was stored while the module was off.
  await page.goto('/insights/geo?days=7');
  await expect(page.getByTestId('crawler-summary')).toContainText('2 verified and 1 unverified');
  await page.goto('/insights');
  expect((await panels(page)).length).toBe(6);
  await page.goto('/users/roles');
  await expect(page.locator('input[name=permission][value="insights.view"]').first()).toBeVisible();
});

// End-to-end tests of 1.1 (chapter 28, "看板"; docs/adr/0054 and 0055), against the same
// instance as the earlier spec files: set up by this version from the blog preset, so
// `insights` is on from the start. Each later 1.1 feature adds its tests here.
import { spawn } from 'node:child_process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { E2E } from './config.ts';
import { createFakeEngines } from './fake-engines.ts';
import { FAKE_OAUTH_CLIENT } from './fake-google-oauth.ts';
import { createFakeGoogle, FAKE_GA4_PROPERTY, FAKE_GA4_TIME_ZONE } from './fake-google.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

// The dashboards count by days of two fixed zones — UTC (crawler visits, 404s, the month of
// the cost limit) and Google's Pacific time (Search Console) — and a test compares what it
// stored with what a page shows a minute later. The instance starts nothing by the clock
// (BLUEPAX_INSIGHTS_SCHEDULES=off) and the stand-in GA4 property lives where it is noon; what
// is left is a test that would start right before one of these two midnights: it starts right
// after it instead (docs/adr/0062).
const MARGIN_MS = 5 * 60_000;
export function untilPastMidnight(now = new Date()): number {
  let wait = 0;
  for (const timeZone of ['UTC', 'America/Los_Angeles']) {
    const [hour, minute, second] = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .format(now)
      .split(':')
      .map(Number) as [number, number, number];
    const left = 86_400_000 - (hour * 3600 + minute * 60 + second) * 1000;
    if (left <= MARGIN_MS) wait = Math.max(wait, left + 2000);
  }
  return wait;
}
// Playwright wants the fixtures as a pattern, also when none is used.
// eslint-disable-next-line no-empty-pattern
test.beforeEach(async ({}, testInfo) => {
  const wait = untilPastMidnight();
  if (wait === 0) return;
  testInfo.setTimeout(testInfo.timeout + wait);
  await new Promise((resolve) => setTimeout(resolve, wait));
});

const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

/** The insights cards on the admin home, in the order shown (docs/adr/0061). */
const INSIGHTS_CARDS = ['popular-posts', 'search-summary', 'conversion-summary'];
const insightsCards = (page: Page) =>
  page
    .locator('[data-card]')
    .evaluateAll(
      (nodes, wanted) =>
        nodes.map((node) => node.getAttribute('data-card')!).filter((key) => wanted.includes(key)),
      INSIGHTS_CARDS,
    );
/** The headline numbers of a panel or a card, by their keys. */
const totalsOf = (scope: Locator) =>
  scope
    .locator('[data-total]')
    .evaluateAll((nodes) =>
      Object.fromEntries(
        nodes.map((node) => [
          node.getAttribute('data-total')!,
          node.querySelector('dd')?.textContent?.trim() ?? '',
        ]),
      ),
    );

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
  await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);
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
  // The home shows the dashboards' three cards in the blog order; nothing is set up yet, so
  // each says so and points admins to the settings (docs/adr/0061).
  await page.goto('/');
  expect(await insightsCards(page)).toEqual(INSIGHTS_CARDS);
  await expect(page.locator('[data-card="search-summary"] [data-gsc-empty="off"]')).toBeVisible();
  for (const card of ['conversion-summary', 'popular-posts']) {
    await expect(page.locator(`[data-card="${card}"] [data-ga4-empty="off"]`)).toBeVisible();
  }
  await expect(
    page.locator('[data-card="search-summary"]').getByRole('link', { name: /settings/i }),
  ).toHaveAttribute('href', '/insights/settings');
  await expect(page.locator('[data-card="search-summary"] [data-country="DE"]')).toBeVisible();
  // The configuration export carries the section.
  const exported = await page.request.get('/settings/config/download');
  expect(exported.status()).toBe(200);
  expect(await exported.text()).toContain('insights:\n  defaultCountry: DE\n');

  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  await expect(page.locator('aside nav a[href="/insights"]')).toBeVisible();
  // Editors get the cards too, without the way to the settings.
  expect(await insightsCards(page)).toEqual(INSIGHTS_CARDS);
  await expect(page.locator('[data-card="popular-posts"] [data-ga4-empty="off"]')).toBeVisible();
  await expect(page.locator('[data-card] a[href="/insights/settings"]')).toHaveCount(0);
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
    // A link clicked inside the site asks for the page's data: SvelteKit answers the redirect
    // inside a 200, and the hit counts all the same (docs/adr/0062).
    expect(await visit('/old-insights/__data.json', browser)).toBe(200);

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
  await expect(hits.getByTestId('redirect-hits-summary')).toContainText('2 hits in this range');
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

/** Where Google sends the browser back to: registered with the stand-in's OAuth client. */
const GOOGLE_CALLBACK = `${E2E.cms}/insights/settings/google/callback`;
const fakeGoogle = () =>
  createFakeGoogle({ site: E2E.site, client: { redirectUris: [GOOGLE_CALLBACK] } });

/**
 * Saves the stand-in's OAuth client on the settings page and signs in with Google there: the
 * browser goes to the stand-in's consent page and comes back through the callback.
 */
async function signInWithGoogle(page: Page) {
  const card = page.getByTestId('insights-google');
  await card.locator('input[name=clientId]').fill(FAKE_OAUTH_CLIENT.id);
  await card.locator('input[name=clientSecret]').fill(FAKE_OAUTH_CLIENT.secret);
  await card.getByRole('button', { name: 'Save client' }).click();
  await expect(page.getByTestId('google-client-id')).toHaveText(FAKE_OAUTH_CLIENT.id);
  await card.getByRole('button', { name: 'Sign in with Google' }).click();
  await expect(page).toHaveURL(/[?&]google=connected/);
  await expect(page.getByTestId('google-email')).toBeVisible();
}

// docs/acceptance/1.1.md, K2 and K3 (docs/adr/0058, 0064): the OAuth client, signing in with a
// Google account, the choice of a property, a sync and the three panels of Search Console, an
// authorization Google takes back, a new one and disconnecting. Google is the stand-in of
// e2e/fake-google.ts, as strict about the OAuth flow as Google; nothing leaves the machine.
test('Search Console: the authorization, a property, a sync and the three panels', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const google = fakeGoogle();
  // One address Google does not index, from the first check on: an address is inspected once
  // a day, so a later sync of the same day would not find out (docs/adr/0062).
  google.state.notIndexed.set(`${E2E.site}/en`, {
    verdict: 'NEUTRAL',
    coverageState: 'Excluded by ‘noindex’ tag',
    robotsTxtState: 'ALLOWED',
    indexingState: 'BLOCKED_BY_META_TAG',
    pageFetchState: 'SUCCESSFUL',
  });
  await new Promise<void>((resolve) =>
    google.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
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
    // The address to register with Google is this instance's own.
    await expect(page.getByTestId('google-callback')).toHaveText(GOOGLE_CALLBACK);
    await expect(page.getByTestId('google-callback-unusable')).toHaveCount(0);
    // Not a client ID: refused with the reason.
    await key.locator('input[name=clientId]').fill('not-a-client-id');
    await key.locator('input[name=clientSecret]').fill(FAKE_OAUTH_CLIENT.secret);
    await key.getByRole('button', { name: 'Save client' }).click();
    await expect(page.getByRole('status')).toContainText('This is not a client ID');
    await expect(page.getByTestId('google-client-id')).toHaveCount(0);
    // Nothing to authorize with yet.
    expect((await post(page, '/insights/settings?/googleConnect', {})).status()).toBe(400);

    await key.locator('input[name=clientId]').fill(FAKE_OAUTH_CLIENT.id);
    await key.locator('input[name=clientSecret]').fill(FAKE_OAUTH_CLIENT.secret);
    await key.getByRole('button', { name: 'Save client' }).click();
    await expect(page.getByTestId('google-client-id')).toHaveText(FAKE_OAUTH_CLIENT.id);
    await expect(page.getByTestId('google-client-secret')).toHaveText('…9z8y');
    // The secret itself never comes back to the browser.
    await page.reload();
    await expect(key.locator('input[name=clientSecret]')).toHaveValue('');
    expect(await page.content()).not.toContain(FAKE_OAUTH_CLIENT.secret);

    // "Cancel" on Google's page: nothing is authorized, and the page says why.
    google.oauth.consent.deny = true;
    await key.getByRole('button', { name: 'Sign in with Google' }).click();
    await expect(page).toHaveURL(/[?&]google=denied/);
    await expect(page.getByRole('status').first()).toContainText('cancelled or refused at Google');
    await expect(page.getByTestId('google-email')).toHaveCount(0);
    google.oauth.consent.deny = false;
    // An answer to an authorization nobody started is turned away, and nothing is exchanged.
    const forged = await page.request.get(
      '/insights/settings/google/callback?state=forged&code=4/0Aforged',
      { maxRedirects: 0 },
    );
    expect(forged.status()).toBe(303);
    expect(forged.headers().location).toContain('google=state_mismatch');
    expect(google.oauth.requests.code).toBe(0);

    // Signing in: to Google's consent page and back through the callback. The stand-in takes
    // the code only with the registered callback address and the right PKCE verifier.
    google.oauth.consent.email = 'search-owner@example.com';
    await key.getByRole('button', { name: 'Sign in with Google' }).click();
    await expect(page).toHaveURL(/[?&]google=connected/);
    await expect(page.getByRole('status').first()).toContainText(
      'The Google account is authorized',
    );
    await expect(page.getByTestId('google-email')).toHaveText('search-owner@example.com');
    await expect(page.getByTestId('google-connected-by')).toContainText(E2E.admin.name);
    await expect(page.getByTestId('google-scopes')).toContainText('granted');
    await expect(page.getByTestId('google-scopes')).not.toContainText('not ticked');
    expect(google.oauth.requests.code).toBe(1);
    expect(google.oauth.grants.size).toBe(1);
    // Neither the client secret nor the refresh token comes back to the browser.
    await page.reload();
    const html = await page.content();
    expect(html).not.toContain(FAKE_OAUTH_CLIENT.secret);
    for (const refreshToken of google.oauth.grants.keys()) expect(html).not.toContain(refreshToken);

    // The connection was tested right after the authorization; nothing is synced before a
    // property is chosen.
    await expect(page.getByTestId('gsc-test-state')).toContainText('Test passed');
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
    // The access token of the connection test served the whole sync.
    expect(google.oauth.requests.refresh).toBe(1);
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
    await expect(indexing.locator('[data-count="not-indexed"]')).toContainText('1');
    await expect(indexing.locator('tr[data-reason="noindex"]')).toContainText('1');
    await expect(indexing.locator('[data-not-indexed="/en"]')).toBeVisible();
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

    // Editors see the panels and cannot touch the authorization or the sync.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    await page.goto('/insights');
    await expect(search.locator('[data-total="clicks"]')).toBeVisible();
    for (const action of [
      'googleClientSave',
      'googleClientRemove',
      'googleConnect',
      'googleDisconnect',
      'gscTest',
      'gscProperty',
      'gscSync',
    ]) {
      expect((await post(page, `/insights/settings?/${action}`, {})).status(), action).toBe(403);
    }
    expect(
      (
        await page.request.get('/insights/settings/google/callback?state=x&code=y', {
          maxRedirects: 0,
        })
      ).status(),
    ).toBe(403);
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

    // The next sync of the same day succeeds again, and inspects no address a second time.
    google.state.denied = false;
    const inspected = google.state.requests.inspect;
    await page.goto('/insights/settings');
    await gsc.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').first()).toBeVisible();
    await synced();
    await expect(page.getByTestId('gsc-sync-error')).toHaveCount(0);
    await page.goto('/about');
    await expect(sources).not.toContainText('failed');
    expect(google.state.requests.inspect).toBe(inspected);
    await page.goto('/insights');
    await expect(indexing.locator('[data-count="not-indexed"]')).toContainText('1');
    await expect(indexing.locator('[data-not-indexed="/en"]')).toBeVisible();

    // Google takes the authorization back — revoked in the Google account, or seven days after
    // it was given to an app still in testing: the sync fails for good and says what to do.
    google.oauth.revokeAll();
    await page.goto('/insights/settings');
    await gsc.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').first()).toBeVisible();
    await synced();
    await expect(page.getByTestId('gsc-sync-error')).toContainText('has ended or was revoked');
    await expect(page.getByTestId('google-lost')).toContainText('Authorize again');
    await page.goto('/about');
    await expect(sources).toContainText('The latest sync of a data source failed');
    await expect(sources).toContainText('the authorization of the Google account has ended');
    await page.goto('/insights');
    await expect(search.locator('[data-gsc-standing="failed"]')).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toBeVisible();
    // The dead refresh token is not offered to Google again.
    const refreshes = google.oauth.requests.refresh;
    await page.goto('/insights/settings');
    await gsc.getByRole('button', { name: 'Sync now' }).click();
    await expect(page.getByRole('status').first()).toBeVisible();
    await synced();
    await expect(page.getByTestId('gsc-sync-error')).toContainText('has ended or was revoked');
    expect(google.oauth.requests.refresh).toBe(refreshes);

    // Authorizing again: tested and synced by itself, with the property and the data kept.
    const queries = google.state.requests.query;
    await key.getByRole('button', { name: 'Authorize again' }).click();
    await expect(page).toHaveURL(/[?&]google=connected/);
    await expect(page.getByTestId('google-lost')).toHaveCount(0);
    await expect(gsc.locator('select[name=property]')).toHaveValue(`${E2E.site}/`);
    await expect(async () => {
      await page.goto('/insights/settings');
      await expect(page.getByTestId('gsc-sync-error')).toHaveCount(0, { timeout: 500 });
      await expect(page.getByTestId('gsc-sync-running')).toHaveCount(0, { timeout: 500 });
    }).toPass({ timeout: 90_000 });
    // The latest days only, not the 90 of a first sync.
    expect(google.state.requests.query).toBeGreaterThan(queries);
    expect(google.state.requests.query - queries).toBeLessThan(100);
    await page.goto('/about');
    await expect(sources).not.toContainText('failed');
    await page.goto('/insights');
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toBeVisible();

    // The steps are in the audit log, without a secret.
    await page.goto('/users/audit');
    for (const action of [
      'insights.google_client_save',
      'insights.google_connect',
      'insights.gsc_property',
      'insights.gsc_sync',
    ]) {
      await expect(page.getByText(action).first()).toBeVisible();
    }
    const audit = await page.content();
    expect(audit).not.toContain(FAKE_OAUTH_CLIENT.secret);
    for (const refreshToken of google.oauth.grants.keys())
      expect(audit).not.toContain(refreshToken);

    // Disconnecting revokes the authorization at Google, stops the sync and keeps what was
    // brought back.
    await page.goto('/insights/settings');
    expect(google.oauth.grants.size).toBe(1);
    await key.getByRole('button', { name: 'Disconnect' }).click();
    await expect(page.getByTestId('gsc-needs-key')).toBeVisible();
    await expect(page.getByTestId('google-email')).toHaveCount(0);
    expect(google.oauth.grants.size).toBe(0);
    await page.goto('/about');
    await expect(sources).toContainText('No data source is configured yet');
    await page.goto('/insights');
    await expect(search.locator('[data-gsc-standing="off"]')).toBeVisible();
    await expect(search.locator('[data-gsc-list="queries"] tbody tr').first()).toBeVisible();
    // Left as the next test expects it: no client either.
    await page.goto('/insights/settings');
    await key.getByRole('button', { name: 'Remove client' }).click();
    await expect(page.getByTestId('google-client-id')).toHaveCount(0);
  } finally {
    google.server.closeAllConnections();
    await new Promise((resolve) => google.server.close(resolve));
  }
});

// docs/acceptance/1.1.md, K5 and K6 (docs/adr/0059): the GA4 property, its test, a sync and the
// two panels it fills. Google is the stand-in of e2e/fake-google.ts; nothing leaves the machine.
test('GA4: the property, a sync, traffic and AI referrals', async ({ page }) => {
  test.setTimeout(180_000);
  const google = fakeGoogle();
  await new Promise<void>((resolve) =>
    google.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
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
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);

    // GA4 shares the Google authorization of Search Console.
    await page.goto('/insights/settings');
    await expect(page.getByTestId('ga4-needs-key')).toBeVisible();
    expect(
      (
        await post(page, '/insights/settings?/ga4Property', { property: FAKE_GA4_PROPERTY })
      ).status(),
    ).toBe(400);
    await signInWithGoogle(page);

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
    await expect(page.getByTestId('ga4-sync-state')).toContainText(FAKE_GA4_TIME_ZONE);
    await synced();
    await expect(page.getByTestId('ga4-last-success')).not.toHaveText('None yet');
    await expect(page.getByTestId('ga4-sync-error')).toHaveCount(0);
    // Two tests, then two calls for each of the 90 days.
    expect(google.state.requests.ga4).toBe(182);
    expect(google.oauth.requests.refresh).toBe(1);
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
    await expect(traffic.locator('[data-ga4-standing="ok"]')).toContainText(FAKE_GA4_TIME_ZONE);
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
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);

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
    // Without this wait the next step leaves the page before the request is sent.
    await expect(notice('The sync has started')).toBeVisible();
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
    // Search Console came back with the authorization (its property was still chosen); GA4
    // is no data source any more.
    await expect(sources).not.toContainText('Google Analytics 4');
    await page.goto('/insights');
    await expect(traffic.locator('[data-ga4-standing="off"]')).toBeVisible();
    await expect(traffic.locator('[data-total="sessions"]')).toContainText('5,400');

    // Left as the other tests expect it: no authorization, no host names of its own.
    await page.goto('/insights/settings');
    await ai.locator('textarea[name=aiSources]').fill('');
    await ai.getByRole('button', { name: 'Save sources' }).click();
    await expect(notice('The AI referral sources are saved')).toBeVisible();
    await key.getByRole('button', { name: 'Remove client' }).click();
    await expect(page.getByTestId('ga4-needs-key')).toBeVisible();
    expect(google.oauth.grants.size).toBe(0);
  } finally {
    google.server.closeAllConnections();
    await new Promise((resolve) => google.server.close(resolve));
  }
});

// docs/acceptance/1.1.md, K7 (docs/adr/0061): the three cards on the home show what their
// panels show for the range the dashboards open with. The data is what the two tests above
// brought back from the stand-in; its sources are removed again, so the cards say so too.
test('the home shows the search, conversion and popular post cards with their panels’ numbers', async ({
  page,
}) => {
  await logIn(page, E2E.admin);
  const search = page.locator('[data-panel="search-performance"]');
  const traffic = page.locator('[data-panel="traffic"]');
  const card = (key: string) => page.locator(`[data-card="${key}"]`);

  await page.goto('/insights');
  await expect(search.locator('[data-total="clicks"]')).toBeVisible();
  const searched = await totalsOf(search);
  const visited = await totalsOf(traffic);
  const popular = traffic.locator('[data-ga4-list="posts"] tbody tr');
  await expect(popular).toHaveCount(1);
  const title = (await popular.getByRole('link').textContent())!.trim();
  const editor = (await popular.getByRole('link').getAttribute('href'))!;

  await page.goto('/');
  expect(await insightsCards(page)).toEqual(INSIGHTS_CARDS);
  expect(await totalsOf(card('search-summary'))).toEqual(searched);
  expect(await totalsOf(card('conversion-summary'))).toEqual({
    'key-events': visited['key-events'],
    sessions: visited['sessions'],
  });
  expect(visited['sessions']).toBe('5,400');
  await expect(card('conversion-summary').locator('[data-events] li').first()).toBeVisible();
  const posts = card('popular-posts').locator('[data-posts] li');
  await expect(posts).toHaveCount(1);
  await expect(posts.getByRole('link')).toHaveText(title);
  await expect(posts.getByRole('link')).toHaveAttribute('href', editor);
  await expect(posts.locator('[data-views]')).toHaveText('4,320');
  // The sources were removed: the cards keep the numbers and say that nothing new arrives.
  await expect(card('search-summary').locator('[data-gsc-standing="off"]')).toBeVisible();
  await expect(card('popular-posts').locator('[data-ga4-standing="off"]')).toBeVisible();
  await expect(card('search-summary')).toContainText('Last 28 days');
  // A card leads to its panel.
  await card('search-summary').getByRole('link', { name: 'Open search performance' }).click();
  await expect(page).toHaveURL(/\/insights#panel-search-performance$/);
  await expect(search).toBeInViewport();

  // With a default country the card counts that country, as the panel does when it opens.
  await page.goto('/insights/settings');
  await page.locator('select[name=defaultCountry]').selectOption('DE');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toBeVisible();
  try {
    await page.goto('/insights');
    await expect(search.locator('select[name=country]')).toHaveValue('DE');
    const german = await totalsOf(search);
    expect(german).not.toEqual(searched);
    await page.goto('/');
    await expect(card('search-summary').locator('[data-country="DE"]')).toContainText('Germany');
    expect(await totalsOf(card('search-summary'))).toEqual(german);
  } finally {
    await page.goto('/insights/settings');
    await page.locator('select[name=defaultCountry]').selectOption('');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status')).toBeVisible();
  }

  // Editors see the same numbers.
  await page.context().clearCookies();
  await logIn(page, E2E.editor);
  expect(await totalsOf(card('search-summary'))).toEqual(searched);
  await expect(card('popular-posts').locator('[data-posts] li')).toHaveCount(1);
  await page.context().clearCookies();
});

// docs/acceptance/1.1.md, K7 (docs/adr/0060): the monitoring engines, the question library, a
// run, the panel, an engine that fails and the monthly cost limit. The engines are the
// stand-in of e2e/fake-engines.ts; nothing leaves the machine and nothing is spent.
test('citation monitoring: engines, the question library, a run, a failure and the limit', async ({
  page,
}) => {
  test.setTimeout(240_000);
  const BRAND = 'Bluepax E2E';
  const engines = createFakeEngines({ site: E2E.site, brand: BRAND, competitor: 'Rivalco' });
  await new Promise<void>((resolve) =>
    engines.server.listen(E2E.turnstilePort, '127.0.0.1', () => resolve()),
  );
  const dialogs: string[] = [];
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.accept();
  });
  const notice = (text: string | RegExp) => page.getByRole('status').filter({ hasText: text });
  const card = page.getByTestId('insights-geo-engines');
  const monitoring = page.getByTestId('insights-geo-monitoring');
  const engine = (key: string) => card.locator(`[data-engine="${key}"]`);
  const panel = page.locator('[data-panel="citations"]');
  const sources = page.getByTestId('system-status').locator('li', { hasText: 'Data source sync' });
  const setUp = async (key: string, name: string, apiKey: string) => {
    const section = engine(key);
    if (!(await section.locator('input[name=apiKey]').isVisible())) {
      await section.locator('summary').click();
    }
    await section.locator('input[name=apiKey]').fill(apiKey);
    await section.getByRole('button', { name: `Save ${name}`, exact: true }).click();
    await expect(notice('Engine saved')).toBeVisible();
    await section.getByRole('button', { name: `Test ${name}`, exact: true }).click();
  };
  /** Starts a run and reloads the settings until it has ended. */
  const monitor = async () => {
    await page.goto('/insights/settings');
    await monitoring.getByRole('button', { name: 'Monitor now' }).click();
    await expect(notice('Monitoring started')).toBeVisible();
    await expect(async () => {
      await page.goto('/insights/settings');
      await expect(page.getByTestId('geo-running')).toHaveCount(0, { timeout: 500 });
      await expect(page.getByTestId('geo-latest-run')).not.toHaveAttribute('data-status', 'none', {
        timeout: 500,
      });
    }).toPass({ timeout: 90_000 });
  };
  const brandTerms = async (value: string) => {
    await page.goto('/settings');
    await page.locator('#brandTerms').fill(value);
    await page.locator('form:has(#brandTerms) button[type=submit]').click();
    await expect(page.getByRole('status')).toBeVisible();
  };

  try {
    await logIn(page, E2E.admin);
    // Nothing set up: the panel says so, leads to the settings, and is no placeholder.
    await page.goto('/insights/geo');
    await expect(panel.locator('[data-geo-empty="no_engine"]')).toBeVisible();
    await expect(panel.getByRole('link', { name: /settings/i })).toHaveAttribute(
      'href',
      '/insights/settings#geo-engines',
    );
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);
    await expect(panel.getByTestId('geo-no-prompts')).toBeVisible();

    // An engine: a key the engine rejects fails the test, with the reason, without a reload.
    await page.goto('/insights/settings');
    await expect(page.locator('[data-pending]')).toHaveCount(0);
    await expect(card.locator('[data-engine]')).toHaveCount(5);
    await expect(engine('openai').locator('[data-engine-state]')).toHaveText('Not set up');
    await setUp('openai', 'OpenAI', 'sk-bad-key-e2e-0001');
    await expect(notice('The engine rejected the API key')).toBeVisible();
    await expect(engine('openai').locator('[data-engine-test]')).toContainText('did not pass');
    await expect(engine('openai').locator('[data-engine-state]')).toHaveText('Not tested');
    await setUp('openai', 'OpenAI', 'sk-e2e-openai-key-A1B2');
    await expect(notice('Test passed')).toBeVisible();
    await expect(engine('openai').locator('[data-engine-state]')).toHaveText('In use');
    await expect(engine('openai').locator('[data-engine-key]')).toHaveText('••••A1B2');
    await setUp('anthropic', 'Anthropic', 'sk-ant-e2e-key-C3D4');
    await expect(engine('anthropic').locator('[data-engine-state]')).toHaveText('In use');
    await setUp('perplexity', 'Perplexity', 'pplx-e2e-key-E5F6');
    await expect(engine('perplexity').locator('[data-engine-state]')).toHaveText('In use');
    await setUp('deepseek', 'DeepSeek', 'sk-e2e-deepseek-key-G7H8');
    await expect(engine('deepseek').locator('[data-engine-state]')).toHaveText('In use');
    await expect(engine('deepseek').locator('[data-engine-key]')).toHaveText('••••G7H8');
    expect(engines.state.requests.deepseek).toEqual({ models: 1, ask: 0 });
    // The test listed the models and asked nothing; no key comes back to the browser.
    expect(engines.state.requests.openai).toEqual({ models: 1, ask: 0 });
    await page.reload();
    const html = await page.content();
    for (const secret of ['sk-e2e-openai', 'sk-ant-e2e', 'pplx-e2e', 'sk-e2e-deepseek']) {
      expect(html).not.toContain(secret);
    }
    // Other prices are kept with the key and its test.
    await engine('perplexity').locator('summary').click();
    await engine('perplexity').locator('input[name=search]').fill('lots');
    await engine('perplexity').getByRole('button', { name: 'Save Perplexity' }).click();
    await expect(notice('Prices must be numbers')).toBeVisible();
    await engine('perplexity').locator('input[name=search]').fill('2');
    await engine('perplexity').getByRole('button', { name: 'Save Perplexity' }).click();
    await expect(notice('Engine saved')).toBeVisible();
    await expect(engine('perplexity').locator('[data-engine-state]')).toHaveText('In use');

    // No question, then no limit: monitoring cannot start, and says why.
    await expect(page.getByTestId('geo-problem')).toHaveAttribute('data-problem', 'no_prompts');
    await expect(monitoring.getByRole('button', { name: 'Monitor now' })).toBeDisabled();
    expect((await post(page, '/insights/settings?/geoRun', {})).status()).toBe(400);

    // The question library: one-line questions, each once.
    await monitoring.getByRole('link', { name: 'Open the question library' }).click();
    await expect(page).toHaveURL(`${E2E.cms}/insights/geo/prompts`);
    await expect(page.getByTestId('prompts-empty')).toBeVisible();
    const add = async (text: string) => {
      await page.locator('#promptText').fill(text);
      await page.getByRole('button', { name: 'Add question' }).click();
    };
    const listed = (text: string) => page.getByRole('link', { name: text, exact: true });
    await add('Which pump brand is best?');
    await expect(notice('Question added')).toBeVisible();
    await expect(listed('Which pump brand is best?')).toBeVisible();
    await add('which PUMP brand is best?');
    await expect(notice('already in the library')).toBeVisible();
    await add('Does nobody know a valve maker?');
    await expect(listed('Does nobody know a valve maker?')).toBeVisible();
    await add('A question to delete');
    await expect(listed('A question to delete')).toBeVisible();
    await expect(page.getByTestId('prompt-count')).toHaveText('3 of 50 questions.');
    await expect(page.getByTestId('prompts').locator('tbody tr')).toHaveCount(3);
    // Its own page: the wording, pausing and deleting.
    await page.getByRole('link', { name: 'A question to delete' }).click();
    await expect(page.getByTestId('results-empty')).toBeVisible();
    await page.locator('#promptText').fill('A question to delete soon');
    await page.getByRole('button', { name: 'Save question' }).click();
    await expect(notice('Question saved')).toBeVisible();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expect(page.getByTestId('prompt-state')).toHaveText('Paused');
    await page.getByRole('button', { name: 'Resume', exact: true }).click();
    await expect(page.getByTestId('prompt-state')).toHaveText('Active');
    await page.getByRole('button', { name: 'Delete question' }).click();
    await expect(page).toHaveURL(`${E2E.cms}/insights/geo/prompts?removed=1`);
    await expect(notice('Question deleted')).toBeVisible();
    await expect(page.getByTestId('prompts').locator('tbody tr')).toHaveCount(2);

    // The limit, the frequency and the competitor terms; the brand term is the site's.
    await page.goto('/insights/settings');
    await expect(page.getByTestId('geo-problem')).toHaveAttribute('data-problem', 'no_limit');
    await monitoring.locator('input[name=monthlyLimit]').fill('a lot');
    await monitoring.getByRole('button', { name: 'Save frequency and limit' }).click();
    await expect(monitoring.getByRole('alert')).toContainText('Enter an amount');
    await monitoring.locator('select[name=frequency]').selectOption('biweekly');
    await monitoring.locator('input[name=monthlyLimit]').fill('5');
    await monitoring.getByRole('button', { name: 'Save frequency and limit' }).click();
    await expect(notice('Frequency and limit saved')).toBeVisible();
    await monitoring.locator('textarea[name=competitors]').fill('Rivalco\nNobody Inc\n');
    await monitoring.getByRole('button', { name: 'Save competitor terms' }).click();
    await expect(notice('Competitor terms saved')).toBeVisible();
    await expect(page.getByTestId('geo-problem')).toHaveCount(0);
    await expect(page.getByTestId('geo-month-cost')).toHaveText('US$0.00 of US$5.00 this month.');
    await brandTerms(BRAND);
    await page.goto('/about');
    await expect(sources).not.toContainText('failed');

    // A run, confirmed first since it costs money: every question to every engine.
    await monitor();
    expect(dialogs.at(-1)).toContain('costs money');
    await expect(page.getByTestId('geo-latest-run')).toHaveAttribute('data-status', 'done');
    await expect(page.getByTestId('geo-latest-run')).toContainText(
      '8 answered, 0 failed, 0 not asked',
    );
    // OpenAI and Anthropic by their token and search counts, Perplexity by the cost it names,
    // DeepSeek by its tokens alone (its searches are free): 53,400 millionths in all.
    await expect(page.getByTestId('geo-month-cost')).toHaveText('US$0.06 of US$5.00 this month.');
    expect(engines.state.asked).toHaveLength(8);
    expect(engines.state.asked.filter((asked) => asked.engine === 'openai')).toEqual([
      { engine: 'openai', text: 'Which pump brand is best?', model: 'gpt-6-luna', country: '' },
      {
        engine: 'openai',
        text: 'Does nobody know a valve maker?',
        model: 'gpt-6-luna',
        country: '',
      },
    ]);
    expect(engines.state.asked.find((asked) => asked.engine === 'perplexity')!.model).toBe('fast');
    // DeepSeek takes no country and only its one searching model.
    expect(engines.state.asked.filter((asked) => asked.engine === 'deepseek')).toEqual([
      {
        engine: 'deepseek',
        text: 'Which pump brand is best?',
        model: 'deepseek-flash',
        country: '',
      },
      {
        engine: 'deepseek',
        text: 'Does nobody know a valve maker?',
        model: 'deepseek-flash',
        country: '',
      },
    ]);

    // The panel: rates per engine, the competitors, the cited domains, each question's latest.
    await page.goto('/insights/geo');
    await expect(page.locator('[data-panel] [data-pending]')).toHaveCount(0);
    await expect(panel.getByRole('img', { name: /mention the brand/ })).toBeVisible();
    await expect(panel.getByRole('img', { name: /cite this site/ })).toBeVisible();
    const rates = (key: string) =>
      panel.getByTestId('geo-engines').locator(`tr[data-engine="${key}"] [data-rate]`);
    await expect(rates('openai')).toHaveText(['50%', '50%']);
    await expect(rates('anthropic')).toHaveText(['0%', '0%']);
    await expect(rates('perplexity')).toHaveText(['50%', '50%']);
    // Named, but the answer's links are somebody else's.
    await expect(rates('deepseek')).toHaveText(['50%', '0%']);
    await expect(panel.locator('[data-geo-list="competitors"] tbody tr')).toHaveText([
      /Rivalco\s*2/,
    ]);
    await expect(panel.locator('[data-geo-list="domains"] tbody tr').first()).toContainText(
      'en.wikipedia.org',
    );
    await expect(panel.locator('[data-geo-list="domains"] tbody')).toContainText('rival.example');
    const first = panel.getByTestId('geo-prompts').locator('tbody tr').first();
    await expect(first.locator('[data-result]')).toHaveText([
      'Cited',
      'Not mentioned',
      'Cited',
      'Mentioned',
    ]);
    await expect(panel.getByTestId('geo-cost')).toContainText('US$0.06 of US$5.00');
    await expect(panel.getByTestId('geo-standing')).toContainText('Every two weeks');
    // A question's page keeps the answers and their links.
    await first.getByRole('link').click();
    const openai = page.locator('section[data-engine="openai"]');
    await expect(openai.getByTestId('answer').first()).toHaveText(`${BRAND} is a good choice. [1]`);
    await expect(openai.getByTestId('links').first().getByRole('link')).toHaveAttribute(
      'href',
      `${E2E.site}/en`,
    );
    await expect(page.locator('section[data-engine="anthropic"]')).toContainText(
      'Competitors mentioned: Rivalco',
    );

    // One engine is out of credit, another is down: their questions fail, the others go on.
    engines.state.noCredit.add('openai');
    engines.state.down.add('anthropic');
    await monitor();
    await expect(page.getByTestId('geo-latest-run')).toHaveAttribute('data-status', 'done');
    // OpenAI is left after its first refusal; Anthropic is tried twice per question.
    await expect(page.getByTestId('geo-latest-run')).toContainText(
      '4 answered, 3 failed, 1 not asked',
    );
    expect(engines.state.requests.openai.ask).toBe(3);
    expect(engines.state.requests.anthropic.ask).toBe(6);
    engines.state.noCredit.clear();
    engines.state.down.clear();
    await page.goto('/insights/geo');
    const failed = (key: string) =>
      panel.getByTestId('geo-engines').locator(`tr[data-engine="${key}"] td`).nth(2);
    await expect(failed('openai')).toHaveText('1');
    await expect(failed('anthropic')).toHaveText('2');
    await expect(failed('perplexity')).toHaveText('0');
    await expect(failed('deepseek')).toHaveText('0');
    await expect(first.locator('[data-result]').first()).toHaveAttribute('data-result', 'failed');
    await expect(first.locator('[data-result]').first()).toHaveAttribute('title', /no credit left/);

    // The limit: about 7 cents are spent; with 10 cents a month the next reservation of
    // OpenAI or Anthropic (6 cents each) no longer fits, and the run stops there.
    await page.goto('/insights/settings');
    await monitoring.locator('input[name=monthlyLimit]').fill('0.1');
    await monitoring.getByRole('button', { name: 'Save frequency and limit' }).click();
    await expect(notice('Frequency and limit saved')).toBeVisible();
    const before = engines.state.asked.length;
    await monitor();
    await expect(page.getByTestId('geo-latest-run')).toHaveAttribute('data-status', 'stopped');
    await expect(page.getByTestId('geo-latest-run')).toContainText('monthly cost limit');
    // At most the two questions of Perplexity and of DeepSeek (under 3 cents each) were
    // still asked.
    expect(engines.state.asked.length - before).toBeLessThanOrEqual(4);
    await page.goto('/insights/geo');
    await expect(panel.getByTestId('geo-stopped')).toContainText('monthly cost limit');
    await page.goto('/about');
    await expect(sources).toContainText('The latest sync of a data source failed');
    await expect(sources).toContainText('Citation monitoring');

    // Editors see the panel without the money and keep the question library; the engines,
    // the limit and "monitor now" are not theirs.
    await page.context().clearCookies();
    await logIn(page, E2E.editor);
    await page.goto('/insights/geo');
    await expect(panel.getByTestId('geo-engines')).toBeVisible();
    await expect(panel.getByTestId('geo-cost')).toHaveCount(0);
    await expect(panel.getByRole('link', { name: /settings/i })).toHaveCount(0);
    await panel.getByRole('link', { name: 'Manage the question library' }).click();
    await add('Asked by an editor?');
    await expect(notice('Question added')).toBeVisible();
    await page.getByRole('link', { name: 'Asked by an editor?' }).click();
    await page.getByRole('button', { name: 'Delete question' }).click();
    await expect(notice('Question deleted')).toBeVisible();
    for (const action of [
      'geoEngineSave',
      'geoEngineTest',
      'geoEngineRemove',
      'geoMonitoring',
      'geoCompetitors',
      'geoRun',
    ]) {
      expect((await post(page, `/insights/settings?/${action}`, {})).status(), action).toBe(403);
    }
    await page.context().clearCookies();
    await logIn(page, E2E.admin);

    await page.goto('/users/audit');
    for (const action of ['insights.geo_engine', 'insights.geo_prompt', 'insights.geo_run']) {
      await expect(page.getByText(action).first()).toBeVisible();
    }

    // Left as the other tests expect it: no engine, no limit, no terms of its own.
    await page.goto('/insights/settings');
    for (const name of ['OpenAI', 'Anthropic', 'Perplexity', 'DeepSeek']) {
      await card.getByRole('button', { name: `Remove ${name}`, exact: true }).click();
      await expect(notice('Engine removed')).toBeVisible();
    }
    await expect(card.locator('[data-engine-state]')).toHaveText(Array(5).fill('Not set up'));
    await monitoring.locator('input[name=monthlyLimit]').fill('');
    await monitoring.getByRole('button', { name: 'Save frequency and limit' }).click();
    await expect(notice('Frequency and limit saved')).toBeVisible();
    await monitoring.locator('textarea[name=competitors]').fill('');
    await monitoring.getByRole('button', { name: 'Save competitor terms' }).click();
    await expect(notice('Competitor terms saved')).toBeVisible();
    await brandTerms('');
    await page.goto('/about');
    await expect(sources).toContainText('No data source is configured yet');
    // What was measured stays on the panel.
    await page.goto('/insights/geo');
    await expect(panel.getByTestId('geo-engines')).toBeVisible();
  } finally {
    engines.server.closeAllConnections();
    await new Promise((resolve) => engines.server.close(resolve));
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
    // The home loses the dashboards' cards and keeps the others (docs/adr/0061).
    await page.goto('/');
    await expect(page.locator('[data-card="pending-drafts"]')).toBeVisible();
    expect(await insightsCards(page)).toEqual([]);
    for (const address of [
      '/insights',
      '/insights/geo',
      '/insights/geo/visits',
      '/insights/geo/prompts',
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
  await page.goto('/');
  expect(await insightsCards(page)).toEqual(INSIGHTS_CARDS);
  await page.goto('/users/roles');
  await expect(page.locator('input[name=permission][value="insights.view"]').first()).toBeVisible();
});

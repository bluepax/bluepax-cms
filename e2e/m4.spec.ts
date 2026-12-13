// End-to-end tests of the M4 items (chapter 12, docs/adr/0034 and later), against the same
// instance as the earlier spec files: the blog preset, so `tracking` is on and `catalog`,
// `inquiries` and `regions` are off; the regions tests switch `regions` on.
import { spawn } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { pageSchema, regionListSchema, siteSchema } from '../packages/cms-client/src/contract.ts';
import { createPool } from '../packages/db/src/index.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';

test.describe.configure({ mode: 'serial' });

const GTM_ID = 'GTM-E2E1234';
// Runs only with the response's nonce; the script it adds has none and must stay blocked.
const HEAD_CODE = [
  '<script>',
  '  window.__e2eHead = "ran";',
  '  var late = document.createElement("script");',
  '  late.textContent = "window.__e2eInjected = true";',
  '  document.head.appendChild(late);',
  '</script>',
  '<meta name="e2e-tracking" content="head">',
].join('\n');
const BODY_CODE = '<script>window.__e2eBody = document.body.children.length;</script>';

let token = '';

async function startSite(): Promise<{ stop: () => void }> {
  const site = spawn(process.execPath, ['examples/minimal-site/build/index.js'], {
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(E2E.sitePort),
      ORIGIN: E2E.site,
      BLUEPAX_CMS_URL: E2E.cms,
      BLUEPAX_DELIVERY_TOKEN: token,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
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
  return { stop: () => site.kill() };
}

async function siteFromApi(page: Page) {
  const response = await page.request.get('/api/delivery/v1/site', {
    headers: { authorization: `Bearer ${token}` },
  });
  expect(response.status()).toBe(200);
  return siteSchema.parse(await response.json());
}

/** A form action as the admin's own pages post it. */
const post = (page: Page, action: string, form: Record<string, string>) =>
  page.request.post(action, {
    headers: { origin: E2E.cms, 'x-sveltekit-action': 'true' },
    form,
  });

const policy = (headers: Record<string, string>) =>
  Object.fromEntries(
    (headers['content-security-policy'] ?? '').split('; ').map((directive) => {
      const [name, ...sources] = directive.split(' ');
      return [name, sources.join(' ')];
    }),
  );

async function saveTracking(page: Page) {
  await page.getByRole('button', { name: 'Save' }).click();
}

// Chapter 8, "追踪" (docs/adr/0035): what the admin enters reaches the frontend through `/site`
// and nowhere else; the frontend outputs it and opens its policy for it, and only for it.
test('the admin sets up tracking and the example frontend outputs it under its policy', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await logIn(page, E2E.admin);
  await page.goto('/integration');
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e tracking');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxd_/);

  // Nothing is set: the module is on, the field is there and empty.
  expect((await siteFromApi(page)).tracking).toEqual({
    gtmContainerId: null,
    headCode: '',
    bodyCode: '',
    events: ['im_click', 'phone_click', 'email_click', 'search'],
    cspDomains: [],
  });

  await page.locator('nav a[href="/tracking"]').first().click();
  await expect(page.getByRole('heading', { name: 'Tracking', level: 1 })).toBeVisible();
  for (const name of ['Instant messaging click', 'Phone click', 'E-mail click', 'Site search']) {
    await expect(page.getByLabel(name)).toBeChecked();
  }

  // Refused field by field; nothing is saved and what was typed stays.
  await page.locator('#gtmContainerId').fill('UA-12345-6');
  await page.locator('#cspDomains').fill('px.example.com\nhttp://plain.example.com\n*');
  await saveTracking(page);
  await expect(page.getByRole('status')).toHaveText(
    'Some fields are not valid. Please check the highlighted inputs.',
  );
  await expect(page.locator('#gtmContainerId')).toHaveAttribute('aria-invalid', 'true');
  await expect(
    page.getByText('These lines are not valid https hosts: http://plain.example.com, *'),
  ).toBeVisible();
  await expect(page.locator('#gtmContainerId')).toHaveValue('UA-12345-6');
  expect((await siteFromApi(page)).tracking?.gtmContainerId).toBeNull();

  await page.locator('#gtmContainerId').fill(GTM_ID.toLowerCase());
  await page.locator('#headCode').fill(HEAD_CODE);
  await page.locator('#bodyCode').fill(BODY_CODE);
  await page.getByLabel('Phone click').uncheck();
  await page.locator('#cspDomains').fill('px.example.com\n*.Example.org');
  await saveTracking(page);
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.reload();
  await expect(page.locator('#gtmContainerId')).toHaveValue(GTM_ID);
  await expect(page.locator('#headCode')).toHaveValue(HEAD_CODE);
  await expect(page.locator('#cspDomains')).toHaveValue('px.example.com\n*.example.org');
  await expect(page.getByLabel('Phone click')).not.toBeChecked();
  // The admin itself never loads what was entered.
  expect(await page.evaluate(() => '__e2eHead' in window)).toBe(false);

  const tracking = {
    gtmContainerId: GTM_ID,
    headCode: HEAD_CODE,
    bodyCode: BODY_CODE,
    events: ['im_click', 'email_click', 'search'],
    cspDomains: [
      'https://www.googletagmanager.com',
      'https://px.example.com',
      'https://*.example.org',
    ],
  };
  expect((await siteFromApi(page)).tracking).toEqual(tracking);

  // Custom code that repeats the container ID is saved, with a warning that stays on the page.
  const repeated = `${BODY_CODE}\n<!-- ${GTM_ID} -->`;
  await page.locator('#bodyCode').fill(repeated);
  await saveTracking(page);
  const warning = page.getByText(
    `The body code names the container ID ${GTM_ID} that is set above, so GTM would load twice.`,
  );
  await expect(warning).toBeVisible();
  expect((await siteFromApi(page)).tracking?.bodyCode).toBe(repeated);
  await page.reload();
  await expect(warning).toBeVisible();
  await page.locator('#bodyCode').fill(BODY_CODE);
  await saveTracking(page);
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await expect(warning).toHaveCount(0);

  const site = await startSite();
  try {
    // GTM itself is not fetched from the internet: the request is answered here.
    const containers: string[] = [];
    await page.route('https://www.googletagmanager.com/**', async (route) => {
      containers.push(route.request().url());
      await route.fulfill({ contentType: 'text/javascript', body: 'window.__e2eGtm = true;' });
    });
    const blocked: string[] = [];
    page.on('console', (message) => {
      if (message.text().includes('Content Security Policy')) blocked.push(message.text());
    });

    const home = await page.goto(`${E2E.site}/en`);
    const csp = policy(home!.headers());
    const nonce = /^'self' 'nonce-([A-Za-z0-9+/]{24})' /.exec(csp['script-src'] ?? '')?.[1];
    expect(nonce, csp['script-src']).toBeTruthy();
    const hosts = 'https://www.googletagmanager.com https://px.example.com https://*.example.org';
    expect(csp['script-src']).toBe(`'self' 'nonce-${nonce}' ${hosts}`);
    expect(csp['connect-src']).toBe(`'self' ${hosts}`);
    expect(csp['frame-src']).toBe(hosts);
    expect(csp['img-src']).toContain(hosts);
    expect(csp['default-src']).toBe("'self'");

    // The code ran: the container snippet, the head and the body code — each with the nonce.
    await expect
      .poll(() => page.evaluate(() => (window as unknown as Record<string, unknown>)['__e2eGtm']))
      .toBe(true);
    expect(containers).toEqual([`https://www.googletagmanager.com/gtm.js?id=${GTM_ID}`]);
    expect(
      await page.evaluate(() => (window as unknown as Record<string, unknown>)['__e2eHead']),
    ).toBe('ran');
    // The body code comes first in <body>, after the frame for browsers without scripts.
    expect(
      await page.evaluate(() => (window as unknown as Record<string, unknown>)['__e2eBody']),
    ).toBe(2);
    await expect(page.locator('meta[name="e2e-tracking"]')).toHaveAttribute('content', 'head');
    const html = await (await fetch(`${E2E.site}/en`)).text();
    expect(html).toContain(
      `<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=${GTM_ID}"`,
    );
    expect(html).not.toContain('<!--tracking:');
    // A script the code adds without the nonce is blocked, and so is everything not listed.
    expect(await page.evaluate(() => '__e2eInjected' in window)).toBe(false);
    expect(blocked.length).toBe(1);
    expect(
      await page.evaluate(() =>
        fetch('https://not-listed.example.net/collect').then(
          () => 'sent',
          () => 'blocked',
        ),
      ),
    ).toBe('blocked');

    // Another response, another nonce.
    const again = policy((await page.goto(`${E2E.site}/en/blog/hello-world`))!.headers());
    expect(again['script-src']).toMatch(/^'self' 'nonce-[A-Za-z0-9+/]{24}' /);
    expect(again['script-src']).not.toContain(nonce);

    // Conversion events: the ones switched on reach `dataLayer`.
    await page.goto(`${E2E.site}/search?q=marmalade&locale=en`);
    await expect(page.locator('script[src="/tracking.js"]')).toHaveAttribute(
      'data-events',
      'im_click email_click search',
    );
    await expect
      .poll(() =>
        page.evaluate(() =>
          (window as unknown as { dataLayer: { event?: string; search_term?: string }[] }).dataLayer
            .filter((entry) => entry.event === 'search')
            .map((entry) => entry.search_term),
        ),
      )
      .toEqual(['marmalade']);

    // Previews are for editors: no tracking code, and the policy stays closed.
    const preview = await fetch(`${E2E.site}/preview?token=not-a-token`);
    expect(preview.status).toBeGreaterThanOrEqual(400);
    expect(policy(Object.fromEntries(preview.headers))['script-src']).toBe("'self'");
    const previewHtml = await preview.text();
    expect(previewHtml).not.toContain('__e2eHead');
    expect(previewHtml).not.toContain('googletagmanager');
  } finally {
    site.stop();
  }
});

// Chapter 12, 5b: editors cannot reach tracking, in the UI or through the API; nor the module
// switches (site-level settings).
test('editors cannot see or change tracking or the module switches', async ({ page }) => {
  await logIn(page, E2E.editor);
  await expect(page.locator('nav a[href="/pages"]').first()).toBeVisible();
  await expect(page.locator('nav a[href="/tracking"]')).toHaveCount(0);
  expect((await page.goto('/tracking'))?.status()).toBe(403);
  expect((await page.goto('/settings/modules'))?.status()).toBe(403);
  const save = await post(page, '/tracking?/save', {
    gtmContainerId: 'GTM-TAKEN99',
    headCode: '<script>window.takenOver = true</script>',
    bodyCode: '',
    cspDomains: 'elsewhere.example.com',
  });
  expect(save.status()).toBe(403);
  const off = await post(page, '/settings/modules?/switch', { id: 'tracking', enabled: 'false' });
  expect(off.status()).toBe(403);
  await page.context().clearCookies();

  // Nothing changed.
  await logIn(page, E2E.admin);
  const site = await siteFromApi(page);
  expect(site.modules).toContain('tracking');
  expect(site.tracking).toMatchObject({ gtmContainerId: GTM_ID, headCode: HEAD_CODE });
  expect(site.tracking?.cspDomains).not.toContain('https://elsewhere.example.com');
});

// Chapter 12, 3 (chapter 3, "模块开关"): off — no menu, no page, no permission point, no `/site`
// field, nothing on the frontend; on again — everything is back as it was.
test('switching tracking off removes it everywhere, and switching it on brings it back', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await logIn(page, E2E.admin);
  await page.goto('/settings/modules');
  const row = (id: string) => page.locator(`li[data-module="${id}"]`);
  await expect(page.locator('li[data-module]')).toHaveCount(6);
  await expect(row('tracking').getByText('On', { exact: true })).toBeVisible();
  // Modules this version has no code for are listed and cannot be switched.
  await expect(row('catalog').getByText('Not available yet')).toBeVisible();
  await expect(row('catalog').getByRole('button')).toHaveCount(0);
  const refused = await post(page, '/settings/modules?/switch', { id: 'catalog', enabled: 'true' });
  expect(refused.status()).toBe(400);
  await page.goto('/users/roles');
  await expect(
    page.locator('input[name=permission][value="tracking.manage"]').first(),
  ).toBeVisible();

  const site = await startSite();
  try {
    expect(await (await fetch(`${E2E.site}/en`)).text()).toContain('__e2eHead');

    await page.goto('/settings/modules');
    await row('tracking').getByRole('button', { name: 'Switch off Tracking' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
    await expect(row('tracking').getByText('Off', { exact: true })).toBeVisible();
    await expect(page.locator('nav a[href="/tracking"]')).toHaveCount(0);

    // The page and its action answer 404, also to the admin; the permission point is gone.
    expect((await page.goto('/tracking'))?.status()).toBe(404);
    const save = await post(page, '/tracking?/save', { gtmContainerId: 'GTM-WHILEOFF' });
    expect(save.status()).toBe(404);
    await page.goto('/users/roles');
    await expect(page.locator('input[name=permission][value="pages.edit"]').first()).toBeVisible();
    await expect(page.locator('input[name=permission][value="tracking.manage"]')).toHaveCount(0);

    // The API: no field, not among the modules; the frontend outputs nothing and closes its policy.
    const off = await siteFromApi(page);
    expect(off.tracking).toBeNull();
    expect(off.modules).not.toContain('tracking');
    const closed = await fetch(`${E2E.site}/en`);
    expect(policy(Object.fromEntries(closed.headers))['script-src']).toBe("'self'");
    const closedHtml = await closed.text();
    expect(closedHtml).not.toContain('__e2eHead');
    expect(closedHtml).not.toContain('googletagmanager');
    expect(closedHtml).not.toContain('tracking.js');

    // On again: the settings are still there, for the admin, the API and the frontend.
    await page.goto('/settings/modules');
    await row('tracking').getByRole('button', { name: 'Switch on Tracking' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is on.');
    await page.locator('nav a[href="/tracking"]').first().click();
    await expect(page.locator('#gtmContainerId')).toHaveValue(GTM_ID);
    await expect(page.locator('#headCode')).toHaveValue(HEAD_CODE);
    await expect(page.getByLabel('Phone click')).not.toBeChecked();
    const on = await siteFromApi(page);
    expect(on.modules).toContain('tracking');
    expect(on.tracking).toMatchObject({
      gtmContainerId: GTM_ID,
      headCode: HEAD_CODE,
      bodyCode: BODY_CODE,
      events: ['im_click', 'email_click', 'search'],
    });
    expect(await (await fetch(`${E2E.site}/en`)).text()).toContain('__e2eHead');

    // Both switches are in the audit log.
    await page.goto('/users/audit');
    await expect(page.getByText('site.module_enable').first()).toBeVisible();
    await expect(page.getByText('site.module_disable').first()).toBeVisible();

    // Leave no tracking code behind for later tests of the frontend.
    await page.goto('/tracking');
    await page.locator('#gtmContainerId').fill('');
    await page.locator('#headCode').fill('');
    await page.locator('#bodyCode').fill('');
    await page.locator('#cspDomains').fill('');
    await page.getByLabel('Phone click').check();
    await saveTracking(page);
    await expect(page.getByRole('status')).toHaveText('Saved.');
    expect(policy(Object.fromEntries((await fetch(`${E2E.site}/en`)).headers))['script-src']).toBe(
      "'self'",
    );
  } finally {
    site.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// Regions and offices (chapter 4, "区域与分部" and block 10; docs/adr/0036)

const fromApi = (page: Page, path: string) =>
  page.request.get(`/api/delivery/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

/**
 * Puts block 10 among the instance's available blocks, as a corporate site's configuration has
 * it: the blog preset leaves it out and the admin has no page that changes the list.
 */
async function offerServiceNetwork(): Promise<void> {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    await pool.query(
      `update settings
          set value = jsonb_set(value, '{available}', value -> 'available' || '["service-network"]')
        where key = 'blocks' and not value -> 'available' ? 'service-network'`,
    );
  } finally {
    await pool.end();
  }
}

const moduleRow = (page: Page, id: string) => page.locator(`li[data-module="${id}"]`);

test('the admin enters regions and offices, and the example frontend shows the service network', async ({
  page,
}) => {
  test.setTimeout(90_000);
  page.on('dialog', (dialog) => dialog.accept());
  await logIn(page, E2E.admin);

  // Off in a blog: no menu, no page, no endpoint.
  await expect(page.locator('nav a[href="/regions"]')).toHaveCount(0);
  expect((await page.goto('/regions'))?.status()).toBe(404);
  expect((await fromApi(page, '/regions')).status()).toBe(404);
  await page.goto('/settings/modules');
  await moduleRow(page, 'regions').getByRole('button', { name: 'Switch on Regions' }).click();
  await expect(page.getByRole('status')).toHaveText('The module is on.');
  await offerServiceNetwork();
  expect(regionListSchema.parse(await (await fromApi(page, '/regions')).json())).toEqual({
    locale: 'en',
    regions: [],
    relationTypes: [],
  });

  // Relation types: the list offices choose from.
  await page.locator('nav a[href="/regions"]').first().click();
  await expect(page.getByRole('heading', { name: 'Regions and offices', level: 1 })).toBeVisible();
  await page.getByRole('link', { name: 'Relation types' }).click();
  for (const [index, [key, label]] of [
    ['branch', 'Branch'],
    ['distributor', 'Distributor'],
  ].entries()) {
    await page.getByRole('button', { name: 'Add a type' }).click();
    await page.locator('input[name=key]').nth(index).fill(key!);
    await page.locator('input[name="label.en"]').nth(index).fill(label!);
  }
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');

  // A region and two offices.
  await page.goto('/regions/new');
  await page.locator('#name-en').fill('Europe');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Region created.');
  const regionUrl = page.url().replace('?created', '');
  await page.goto('/regions');
  await page.getByRole('link', { name: 'New office' }).click();
  await page.locator('#name-en').fill('Berlin office');
  await page.locator('#relationType').selectOption('branch');
  await page.locator('#company-en').fill('Example GmbH');
  await page.locator('#country').fill('de');
  await page.locator('#city-en').fill('Berlin');
  await page.locator('#tags-en').fill('Sales\nService');
  await page.locator('#coverage-en').fill('Germany, Austria and Switzerland');
  await page.locator('#phone').fill('+49 30 000000');
  await page.locator('#email').fill('berlin@example.com');
  await page.locator('#linkType').selectOption('contact');
  await page.locator('#sortOrder').fill('1');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Office created.');
  const officeUrl = page.url().replace('?created', '');

  await page.goto('/regions');
  await page.getByRole('link', { name: 'New office' }).click();
  await page.locator('#name-en').fill('Paris partner');
  await page.locator('#relationType').selectOption('distributor');
  await page.locator('#linkType').selectOption('external');
  // An external link needs an http(s) address.
  await page.locator('#linkUrl').fill('ftp://partner.example.com');
  await page.locator('#sortOrder').fill('2');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Some fields are not valid. Please check the highlighted inputs.',
  );
  await expect(page.locator('#linkUrl')).toHaveAttribute('aria-invalid', 'true');
  await page.locator('#linkUrl').fill('https://partner.example.com/fr');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Office created.');

  // Live once saved: the API has both, in order.
  const list = regionListSchema.parse(await (await fromApi(page, '/regions')).json());
  expect(list.relationTypes).toEqual([
    { key: 'branch', label: 'Branch' },
    { key: 'distributor', label: 'Distributor' },
  ]);
  expect(list.regions.map((region) => region.name)).toEqual(['Europe']);
  expect(list.regions[0]!.offices).toMatchObject([
    {
      name: 'Berlin office',
      company: 'Example GmbH',
      country: 'DE',
      city: 'Berlin',
      relationType: { key: 'branch', label: 'Branch' },
      tags: ['Sales', 'Service'],
      link: { type: 'contact', url: null },
    },
    {
      name: 'Paris partner',
      relationType: { key: 'distributor', label: 'Distributor' },
      link: { type: 'external', url: 'https://partner.example.com/fr' },
    },
  ]);

  // What is in use cannot go: a region with offices, a relation type of an office.
  await page.goto(regionUrl);
  await page.getByRole('button', { name: 'Delete region' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'This region still has offices (count: 2). Move them to another region or delete them first.',
  );
  await page.goto('/regions/relation-types');
  await page.getByRole('button', { name: 'Remove this type' }).first().click();
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status')).toHaveText(
    'Offices still use these relation types, so they cannot be removed or renamed: branch',
  );

  // Block 10 on a page.
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Network');
  await page.locator('input[name=slug]').fill('network');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  await page.getByLabel('Block type').selectOption('service-network');
  await page.getByRole('button', { name: 'Add block' }).click();
  const blocks = page.getByRole('region', { name: 'Blocks' });
  await blocks.getByLabel('Title', { exact: true }).fill('Where we work');
  await expect(blocks.getByLabel('Show legal entities')).toBeChecked();
  await expect(blocks.getByLabel('Show regions and offices')).toBeChecked();
  await blocks.getByLabel('Only these regions').selectOption({ label: 'Europe' });
  await expect(blocks.getByText('Europe', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  const delivered = pageSchema.parse(await (await fromApi(page, '/pages/network')).json());
  expect(delivered.blocks[0]!.regions!.map((region) => region.name)).toEqual(['Europe']);
  expect(delivered.blocks[0]!.legalEntities).toEqual([]);

  const site = await startSite();
  try {
    await page.goto(`${E2E.site}/en/network`);
    const network = page.locator('section.service-network');
    await expect(network.getByRole('heading', { name: 'Where we work' })).toBeVisible();
    await expect(network.getByRole('heading', { name: 'Europe' })).toBeVisible();
    const berlin = network.locator('.offices > li', { hasText: 'Berlin office' });
    await expect(berlin.getByText('Branch', { exact: true })).toBeVisible();
    await expect(berlin.getByText('Example GmbH')).toBeVisible();
    await expect(berlin.getByText('Berlin, Germany')).toBeVisible();
    await expect(berlin.locator('.tags li')).toHaveText(['Sales', 'Service']);
    // "Contact this office": its own contact details until the inquiry form exists.
    await expect(berlin.getByText('Contact this office')).toBeVisible();
    await expect(berlin.getByRole('link', { name: 'berlin@example.com' })).toHaveAttribute(
      'href',
      'mailto:berlin@example.com',
    );
    await expect(berlin.getByRole('link', { name: '+49 30 000000' })).toHaveAttribute(
      'href',
      'tel:+4930000000',
    );
    const paris = network.locator('.offices > li', { hasText: 'Paris partner' });
    await expect(paris.getByRole('link', { name: 'Website' })).toHaveAttribute(
      'href',
      'https://partner.example.com/fr',
    );
    await expect(paris.getByText('Contact this office')).toHaveCount(0);

    // A change in the admin is live at once.
    await page.goto(officeUrl);
    await page.locator('#name-en').fill('Berlin head office');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByRole('status')).toHaveText('Saved.');
    await page.goto(`${E2E.site}/en/network`);
    await expect(page.getByRole('heading', { name: 'Berlin head office' })).toBeVisible();
  } finally {
    site.stop();
  }

  // Every change is in the audit log.
  await page.goto('/users/audit');
  for (const action of [
    'regions.relation_types_update',
    'regions.region_create',
    'regions.office_create',
    'regions.office_update',
  ]) {
    await expect(page.getByText(action).first()).toBeVisible();
  }
});

// Chapter 12, 5b: regions and offices are site-level data; editors cannot see or change them.
test('editors cannot see or change regions and offices', async ({ page }) => {
  await logIn(page, E2E.editor);
  await expect(page.locator('nav a[href="/pages"]').first()).toBeVisible();
  await expect(page.locator('nav a[href="/regions"]')).toHaveCount(0);
  for (const path of [
    '/regions',
    '/regions/new',
    '/regions/offices/new',
    '/regions/relation-types',
  ]) {
    expect((await page.goto(path))?.status(), path).toBe(403);
  }
  const create = await post(page, '/regions/new', { 'name.en': 'Taken over', sortOrder: '0' });
  expect(create.status()).toBe(403);
  const types = await post(page, '/regions/relation-types', { key: 'mine', 'label.en': 'Mine' });
  expect(types.status()).toBe(403);
  await page.context().clearCookies();

  // Nothing changed.
  await logIn(page, E2E.admin);
  const list = regionListSchema.parse(await (await fromApi(page, '/regions')).json());
  expect(list.regions.map((region) => region.name)).toEqual(['Europe']);
  expect(list.relationTypes.map((type) => type.key)).toEqual(['branch', 'distributor']);
});

// Chapter 12, 3 (chapter 3, "模块开关"): switching off a module whose block is in use asks first;
// off — no menu, page, endpoint or block output, the block stays in the content; on again —
// everything is back.
test('switching regions off asks about the content in use, hides it, and keeps the data', async ({
  page,
}) => {
  test.setTimeout(90_000);
  await logIn(page, E2E.admin);
  const site = await startSite();
  try {
    await page.goto('/settings/modules');
    await moduleRow(page, 'regions').getByRole('button', { name: 'Switch off Regions' }).click();
    const question = page.getByRole('alert');
    await expect(question).toContainText('Content uses blocks of “Regions”');
    await expect(question).toContainText('Page language versions using these blocks: 1.');
    // Not switched yet.
    await expect(moduleRow(page, 'regions').getByText('On', { exact: true })).toBeVisible();
    expect((await fromApi(page, '/regions')).status()).toBe(200);

    await question.getByRole('button', { name: 'Switch off anyway' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
    await expect(page.locator('nav a[href="/regions"]')).toHaveCount(0);
    expect((await page.goto('/regions'))?.status()).toBe(404);
    expect((await post(page, '/regions/new', { 'name.en': 'While off' })).status()).toBe(404);
    expect((await fromApi(page, '/regions')).status()).toBe(404);
    expect((await siteFromApi(page)).modules).not.toContain('regions');
    await page.goto('/users/roles');
    await expect(page.locator('input[name=permission][value="regions.manage"]')).toHaveCount(0);

    // The block is not given out, on the API or the frontend, but stays in the page.
    expect(pageSchema.parse(await (await fromApi(page, '/pages/network')).json()).blocks).toEqual(
      [],
    );
    await page.goto(`${E2E.site}/en/network`);
    await expect(page.getByRole('heading', { name: 'Network', level: 1 })).toBeVisible();
    await expect(page.locator('section.service-network')).toHaveCount(0);
    await page.goto('/pages');
    await page.getByRole('link', { name: 'Network', exact: true }).click();
    await expect(page.getByText('This instance does not offer this block type')).toBeVisible();

    // On again: nothing was lost.
    await page.goto('/settings/modules');
    await moduleRow(page, 'regions').getByRole('button', { name: 'Switch on Regions' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is on.');
    await page.locator('nav a[href="/regions"]').first().click();
    await expect(page.getByRole('link', { name: 'Berlin head office' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Paris partner' })).toBeVisible();
    const list = regionListSchema.parse(await (await fromApi(page, '/regions')).json());
    expect(list.regions[0]!.offices.map((office) => office.name)).toEqual([
      'Berlin head office',
      'Paris partner',
    ]);
    expect((await siteFromApi(page)).modules).toContain('regions');
    await page.goto(`${E2E.site}/en/network`);
    await expect(
      page.locator('section.service-network').getByRole('heading', { name: 'Paris partner' }),
    ).toBeVisible();
  } finally {
    site.stop();
  }
});

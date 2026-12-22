// End-to-end tests of the M4 items (chapter 28, docs/adr/0034 and later), against the same
// instance as the earlier spec files: the blog preset, so `tracking` is on and `catalog`,
// `inquiries` and `regions` are off; the regions and catalog tests switch theirs on.
import { spawn } from 'node:child_process';
import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  catalogCategoryListSchema,
  catalogItemListSchema,
  catalogItemSchema,
  pageSchema,
  postSchema,
  previewSchema,
  regionListSchema,
  siteSchema,
} from '../packages/cms-client/src/contract.ts';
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

// Chapter 13, "追踪" (docs/adr/0035): what the admin enters reaches the frontend through `/site`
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

// Chapter 28, 5b: editors cannot reach tracking, in the UI or through the API; nor the module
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

// Chapter 28, 3 (chapter 4, "模块开关"): off — no menu, no page, no permission point, no `/site`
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
  await expect(row('insights').getByText('Not available yet')).toBeVisible();
  await expect(row('insights').getByRole('button')).toHaveCount(0);
  const refused = await post(page, '/settings/modules?/switch', {
    id: 'insights',
    enabled: 'true',
  });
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
    // The note for places that cannot reach Google (chapter 13).
    await expect(page.getByTestId('gtm-region-note')).toContainText(
      'where Google cannot be reached, do not set up anything for GTM',
    );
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
// Regions and offices (chapter 9, "区域与分部" and block 10; docs/adr/0036)

const fromApi = (page: Page, path: string) =>
  page.request.get(`/api/delivery/v1${path}`, { headers: { authorization: `Bearer ${token}` } });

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
  // A blog does not offer block 10; the first switch-on adds it to the available blocks.
  await expect(page.getByRole('status')).toContainText('The module is on.');
  await expect(page.getByRole('status')).toContainText(
    'These blocks were added to the available blocks: Service network',
  );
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

// Chapter 28, 5b: regions and offices are site-level data; editors cannot see or change them.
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

// Chapter 28, 3 (chapter 4, "模块开关"): switching off a module whose block is in use asks first;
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

// ---------------------------------------------------------------------------------------------
// Available blocks (chapter 3, "区块"; docs/adr/0037)

// Unticking a block that pages use asks first; unticked, the API no longer gives it out and the
// content keeps it; ticking it again brings it back.
test('the admin unticks an available block in use and ticks it again', async ({ page }) => {
  await logIn(page, E2E.admin);
  const blocksOf = async () =>
    pageSchema.parse(await (await fromApi(page, '/pages/network')).json()).blocks;
  expect(await blocksOf()).toHaveLength(1);

  await page.goto('/settings/modules');
  const block = page.locator('li[data-block="service-network"]').getByRole('checkbox');
  await expect(block).toBeChecked();
  // Blocks of a module that is off are listed; they are given out once the module is on.
  await expect(page.locator('li[data-block="catalog-list"]')).toContainText('Its module is off');
  await block.uncheck();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  const question = page.getByRole('alert');
  await expect(question).toContainText('Content uses blocks you unticked');
  await expect(question).toContainText('(working copies included): 1.');
  // Not saved yet.
  expect(await blocksOf()).toHaveLength(1);

  await page.getByRole('button', { name: 'Save anyway' }).click();
  await expect(page.getByRole('status')).toContainText('The available blocks are saved.');
  await expect(block).not.toBeChecked();
  expect(await blocksOf()).toEqual([]);
  await page.goto('/pages');
  await page.getByRole('link', { name: 'Network', exact: true }).click();
  await expect(page.getByText('This instance does not offer this block type')).toBeVisible();

  await page.goto('/settings/modules');
  await block.check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('The available blocks are saved.');
  expect(await blocksOf()).toHaveLength(1);
  // Reached without a full page load the boxes have no state to fall back to: saving leaves
  // every tick where it is (docs/adr/0038).
  await page.goto('/settings');
  await page.locator('a[href="/settings/modules"]').first().click();
  const logos = page.locator('li[data-block="logos"]').getByRole('checkbox');
  await logos.uncheck();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('The available blocks are saved.');
  await expect(logos).not.toBeChecked();
  await expect(block).toBeChecked();
  await expect(page.locator('li[data-block="hero"]').getByRole('checkbox')).toBeChecked();
  await logos.check();
  await Promise.all([
    page.waitForResponse((response) => response.url().includes('?/blocks')),
    page.getByRole('button', { name: 'Save', exact: true }).click(),
  ]);
  await expect(logos).toBeChecked();
  await page.reload();
  await expect(logos).toBeChecked();
  await expect(block).toBeChecked();
  // The last block cannot go.
  const none = await post(page, '/settings/modules?/blocks', {});
  expect(none.status()).toBe(400);
  expect(await blocksOf()).toHaveLength(1);

  await page.goto('/users/audit');
  await expect(page.getByText('site.blocks_update').first()).toBeVisible();
});

// ---------------------------------------------------------------------------------------------
// Catalog: data and admin (chapter 8, "目录"; docs/adr/0037). Its delivery (routes, endpoints,
// blocks 7 and 8) follows in an item of its own, so these tests stay in the admin.

/** The catalog item the tests below work on, its brand and its category. */
let itemUrl = '';
let brandUrl = '';
let pumpsUrl = '';

test('the admin switches the catalog on and defines types, categories, specs and brands', async ({
  page,
}) => {
  await logIn(page, E2E.admin);

  // Off in a blog: no menu, no pages.
  await expect(page.locator('nav a[href="/catalog"]')).toHaveCount(0);
  expect((await page.goto('/catalog'))?.status()).toBe(404);
  expect((await page.goto('/catalog/types'))?.status()).toBe(404);
  await page.goto('/settings/modules');
  await moduleRow(page, 'catalog').getByRole('button', { name: 'Switch on Catalog' }).click();
  await expect(page.getByRole('status')).toContainText('The module is on.');
  // The editor role gets the content permissions, not the definitions.
  await expect(page.getByRole('status')).toContainText(
    'The Editor role got these permissions: catalog.categories, catalog.delete, catalog.edit, catalog.publish',
  );
  // Its two blocks join the available blocks (docs/adr/0040).
  await expect(page.getByRole('status')).toContainText(
    'These blocks were added to the available blocks: Category entry, Catalog items',
  );
  await expect(page.locator('li[data-block="catalog-list"]').getByRole('checkbox')).toBeChecked();
  await expect(page.locator('li[data-block="category-entry"]').getByRole('checkbox')).toBeChecked();

  // Nothing to put items in yet: the list says what comes first.
  await page.locator('nav a[href="/catalog"]').first().click();
  await expect(page.getByText('There are no categories to put items in yet.')).toBeVisible();
  await expect(page.getByRole('link', { name: 'New item' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Create a catalog type' }).click();

  // A catalog type.
  await page.getByRole('link', { name: 'New catalog type' }).click();
  await page.locator('#key').fill('products');
  await page.locator('#name-en').fill('Products');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Catalog type created.');
  // Its key is taken now.
  const again = await post(page, '/catalog/types/new', { key: 'products', 'name.en': 'Again' });
  expect(again.status()).toBe(409);

  // A category in it.
  await page.goto('/catalog/categories');
  const create = page.locator('form[action="?/create"]');
  await create.locator('input[name=name]').fill('Pumps');
  await create.locator('input[name=slug]').fill('pumps');
  await create.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('heading', { name: 'Pumps', level: 2 })).toBeVisible();
  await expect(page.getByText('Catalog type: Products')).toBeVisible();

  // A number spec for the whole type, and an option spec for the category.
  await page.goto('/catalog/specs/new');
  await page.locator('#key').fill('flow');
  await page.locator('#name-en').fill('Flow');
  await page.locator('#unit').fill('m³/h');
  await page.locator('input[name=scopeType]').check();
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Spec created.');
  await page.goto('/catalog/specs/new');
  await page.locator('#key').fill('material');
  await page.locator('#name-en').fill('Material');
  await page.locator('#type').selectOption('enum');
  await page.locator('input[name=scopeCategory]').check();
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Spec created.');
  for (const [index, [key, label]] of [
    ['steel', 'Steel'],
    ['brass', 'Brass'],
  ].entries()) {
    await page.locator('#key-new').fill(key!);
    await page.locator('#label-new-en').fill(label!);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
    // The notice of the option before is still there: wait for this one in the list.
    await expect(page.locator('form[action^="?/optionUpdate"]')).toHaveCount(index + 1);
    await expect(page.getByRole('status')).toHaveText('Option added.');
  }

  // A second category, after the specs: the option spec above belongs to the first only.
  await page.goto('/catalog/categories');
  await create.locator('input[name=name]').fill('Valves');
  await create.locator('input[name=slug]').fill('valves');
  await create.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('heading', { name: 'Valves', level: 2 })).toBeVisible();
  await page.goto('/catalog/categories');
  await page.getByRole('link', { name: 'Pumps', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pumps', level: 2 })).toBeVisible();
  pumpsUrl = new URL(page.url()).pathname;

  // A brand.
  await page.goto('/catalog/brands/new');
  await page.locator('#key').fill('acme');
  await page.locator('#name-en').fill('Acme');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('status')).toHaveText('Brand created.');
  brandUrl = new URL(page.url()).pathname;

  await page.goto('/users/audit');
  for (const action of [
    'catalog.type_create',
    'catalog.category_create',
    'catalog.spec_create',
    'catalog.brand_create',
  ]) {
    await expect(page.getByText(action).first()).toBeVisible();
  }
});

// Chapter 6, "工作副本与版本", for catalog items: the same mechanism as pages and posts.
test('an editor writes, publishes, revises, copies and deletes a catalog item', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.editor);

  // Editors fill the catalog; its definitions are the administrator's.
  await page.locator('nav a[href="/catalog"]').first().click();
  const tabs = page.getByRole('navigation', { name: 'Catalog' });
  await expect(tabs.getByRole('link', { name: 'Categories' })).toBeVisible();
  await expect(tabs.getByRole('link', { name: 'Catalog types' })).toHaveCount(0);
  for (const path of ['/catalog/types', '/catalog/specs', '/catalog/brands', brandUrl]) {
    expect((await page.goto(path))?.status(), path).toBe(403);
  }
  const taken = await post(page, '/catalog/types/new', { key: 'mine', 'name.en': 'Mine' });
  expect(taken.status()).toBe(403);

  // A new item is a draft.
  await page.goto('/catalog');
  await page.getByRole('link', { name: 'New item' }).click();
  await page.locator('#categoryId').selectOption({ label: 'Pumps' });
  await page.locator('input[name=name]').fill('Pump A100');
  await page.locator('input[name=slug]').fill('pump-a100');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/catalog\/[0-9a-f-]{36}\?locale=en$/);
  itemUrl = new URL(page.url()).pathname;
  const bar = page.locator('form[action^="?/save"] .bg-card').first();
  await expect(bar.getByText('Draft', { exact: true })).toBeVisible();

  // The specs of its category, its brand and its other fields.
  await page.locator('#item-model').fill('A100');
  await page.locator('#item-brand').selectOption({ label: 'Acme' });
  await page.locator('[data-spec=flow] input').fill('12.5');
  await page.locator('[data-spec=material] select').selectOption({ label: 'Steel' });
  await page.locator('textarea[name=applications]').fill('Water supply\nCooling loops');
  // The sort order is a number field: typing in it must not break saving (docs/adr/0038).
  await page.locator('#item-sort-order').fill('5');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved.');
  await page.reload();
  await expect(page.locator('#item-sort-order')).toHaveValue('5');
  // Searching for a related item is no edit of this one.
  await page.getByRole('button', { name: 'Add item' }).click();
  const search = page.getByRole('searchbox', { name: 'Search name, slug or model' });
  await search.fill('nothing like it');
  await search.blur();
  await expect(page.getByText('No items found.')).toBeVisible();
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  await page.getByRole('button', { name: 'Add item' }).click();
  await expect(page.locator('#item-model')).toHaveValue('A100');
  await expect(page.locator('[data-spec=flow] input')).toHaveValue('12.5');
  await expect(page.locator('[data-spec=material] select option:checked')).toHaveText('Steel');
  await expect(page.locator('textarea[name=applications]')).toHaveValue(
    'Water supply\nCooling loops',
  );

  // Shared fields that make no sense are refused.
  const refused = await post(page, `${itemUrl}?/save&locale=en`, {
    locale: 'en',
    name: 'Pump A100',
    slug: 'pump-a100',
    description: '{"type":"doc"}',
    shared: JSON.stringify({ categoryId: 'nope' }),
  });
  expect(refused.status()).toBe(400);

  // Published; from now on edits go into the working copy.
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  await page.locator('input[name=name]').fill('Pump A100 Pro');
  await page.locator('#item-model').fill('A100-PRO');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
  await expect(page.getByText('The shared fields have unpublished changes')).toBeVisible();
  await page.goto('/catalog');
  const row = page.getByRole('row', { name: /pump-a100/ });
  await expect(row.getByRole('link', { name: 'Pump A100', exact: true })).toBeVisible();
  await expect(row).toContainText('A100');
  await expect(row).not.toContainText('A100-PRO');
  await expect(row.getByText('Unpublished changes')).toBeVisible();
  // The list finds it by model number, and by status.
  await page.goto('/catalog?q=a100&status=published');
  await expect(page.getByRole('row', { name: /pump-a100/ })).toBeVisible();
  await page.goto('/catalog?status=draft');
  await expect(page.getByText('No items match.')).toBeVisible();

  await page.goto(`${itemUrl}?locale=en`);
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  await page.goto('/catalog');
  await expect(page.getByRole('row', { name: /pump-a100/ })).toContainText('A100-PRO');

  // Two snapshots; the older one goes back into the working copy, which is then discarded.
  await page.goto(`${itemUrl}?locale=en`);
  const views = page.getByRole('link', { name: 'View', exact: true });
  await expect(views).toHaveCount(2);
  await views.nth(1).click();
  await expect(page.getByRole('status')).toHaveText(
    'Differs from what you edit now in: Name, Item / model number.',
  );
  await expect(page.getByText('Flow: 12.5 m³/h')).toBeVisible();
  await expect(page.getByText('Material: Steel')).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: 'Load into working copy' }).click();
  await expect(page).toHaveURL(/\/revisions\//);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Load into working copy' }).click();
  await expect(page.getByRole('status').first()).toContainText(
    'The version was loaded into the working copy.',
  );
  await expect(page.locator('input[name=name]')).toHaveValue('Pump A100');
  await expect(page.locator('#item-model')).toHaveValue('A100');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('status').first()).toContainText('Changes discarded');
  await expect(page.locator('input[name=name]')).toHaveValue('Pump A100 Pro');
  await expect(page.locator('#item-model')).toHaveValue('A100-PRO');

  // A second language shares the model, brand and specs; a change of them made there reaches
  // the live English version, so publishing asks first.
  await page.goto(`${itemUrl}?locale=zh-CN`);
  await page.locator('input[name=name]').fill('水泵 A100');
  await page.locator('input[name=slug]').fill('pump-a100');
  await page.getByRole('button', { name: 'Create language version' }).click();
  await expect(page.locator('#item-model')).toHaveValue('A100-PRO');
  // Its category has no version in this language, so the item would have no address there:
  // the editor says so and publishing is refused until the category has one (docs/adr/0038).
  await expect(page.locator('[data-category-language]')).toContainText(
    'The chosen category has no zh-CN version yet',
  );
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('alert').first()).toContainText(
    'The category of this item has no version in zh-CN',
  );
  await page.goto(`${pumpsUrl}?locale=zh-CN`);
  await page.locator('input[name=name]').fill('水泵');
  await page.locator('input[name=slug]').fill('pumps');
  await page.getByRole('button', { name: 'Add zh-CN version' }).click();
  await expect(page.getByRole('button', { name: 'Delete the zh-CN version' })).toBeVisible();
  await page.goto(`${itemUrl}?locale=zh-CN`);
  await expect(bar.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.locator('[data-category-language]')).toHaveCount(0);
  await page.locator('[data-spec=flow] input').fill('14');
  let asked = '';
  page.once('dialog', (dialog) => {
    asked = dialog.message();
    void dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect.poll(() => asked).toContain('will go live in en too');
  await page.reload();
  await expect(bar.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.locator('[data-spec=flow] input')).toHaveValue('12.5');
  await page.locator('[data-spec=flow] input').fill('14');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  // The live Chinese version needs the category's for its address, so that one stays.
  await page.goto(`${pumpsUrl}?locale=zh-CN`);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete the zh-CN version' }).click();
  await expect(page.getByRole('alert').first()).toContainText(
    'Published items in this language need this language version of the category',
  );
  await page.reload();
  await expect(page.locator('input[name=name]')).toHaveValue('水泵');

  await page.goto(`${itemUrl}?locale=en`);
  await expect(page.locator('[data-spec=flow] input')).toHaveValue('14');
  await expect(page.getByText('The shared fields have unpublished changes')).toHaveCount(0);

  // A copy is a new item, every language a draft. Choosing where it goes is no edit of this
  // item, so the button stays usable.
  await page.getByText('Copy to another category').click();
  await page.getByLabel('Target category').selectOption({ label: 'Valves' });
  await expect(page.getByText('Unsaved changes')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Copy', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Copied: this is the new item');
  const copyUrl = new URL(page.url()).pathname;
  expect(copyUrl).not.toBe(itemUrl);
  await expect(page.locator('#item-category option:checked')).toContainText('Valves');
  await expect(bar.getByText('Draft', { exact: true })).toBeVisible();
  await expect(page.locator('#item-model')).toHaveValue('A100-PRO');
  await expect(page.locator('[data-spec=flow] input')).toHaveValue('14');
  await page.goto('/catalog?status=draft');
  await expect(page.getByRole('row', { name: /Pump A100 Pro/ })).toHaveCount(1);

  // Deleting asks first: cancelled, nothing happens; confirmed, the copy is gone.
  await page.goto(`${copyUrl}?locale=en`);
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByRole('button', { name: 'Delete item' }).click();
  await expect(page).toHaveURL(new RegExp(`${copyUrl}\\?locale=en$`));
  expect((await page.goto(`${copyUrl}?locale=en`))?.status()).toBe(200);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete item' }).click();
  await expect(page.getByRole('status')).toHaveText('The item was deleted.');
  expect((await page.goto(`${copyUrl}?locale=en`))?.status()).toBe(404);
  expect((await page.goto(`${itemUrl}?locale=en`))?.status()).toBe(200);
});

test('definitions in use stay, the brand switch hides the field, and switching the catalog off keeps the data', async ({
  page,
}) => {
  await logIn(page, E2E.admin);

  // A brand that items use cannot be deleted.
  await page.goto(brandUrl);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete brand' }).click();
  await expect(page.getByText('Items still use it, so it cannot be deleted.')).toBeVisible();

  // The brand dictionary off: items have no brand field; on again: the brand is still chosen.
  await page.goto('/catalog/brands');
  await page.getByLabel('Catalog items have a brand').uncheck();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('The brand dictionary is off')).toBeVisible();
  await page.goto(`${itemUrl}?locale=en`);
  await expect(page.locator('#item-model')).toHaveValue('A100-PRO');
  await expect(page.locator('#item-brand')).toHaveCount(0);
  await page.goto('/catalog/brands');
  await page.getByLabel('Catalog items have a brand').check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('The brand dictionary is off')).toHaveCount(0);
  await page.goto(`${itemUrl}?locale=en`);
  await expect(page.locator('#item-brand option:checked')).toHaveText('Acme');

  // The definitions are part of the exported configuration; items are not.
  const config = await (await page.request.get('/settings/config/download')).text();
  expect(config).toContain('catalog:\n');
  expect(config).toContain('key: products');
  expect(config).toContain('key: material');
  expect(config).toContain('key: acme');
  expect(config).not.toContain('pump-a100');

  // The audit log has the item's history.
  await page.goto('/users/audit');
  for (const action of [
    'catalog.item_create',
    'catalog.item_publish',
    'catalog.item_rollback',
    'catalog.item_discard',
    'catalog.item_copy',
    'catalog.item_delete',
  ]) {
    await expect(page.getByText(action).first()).toBeVisible();
  }

  // Off: no menu, page or permission; on again: nothing was lost.
  await page.goto('/settings/modules');
  await moduleRow(page, 'catalog').getByRole('button', { name: 'Switch off Catalog' }).click();
  await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
  await expect(page.locator('nav a[href="/catalog"]')).toHaveCount(0);
  expect((await page.goto(`${itemUrl}?locale=en`))?.status()).toBe(404);
  expect((await page.goto('/catalog/types'))?.status()).toBe(404);
  const whileOff = await post(page, `${itemUrl}?/unpublish&locale=en`, { locale: 'en' });
  expect(whileOff.status()).toBe(404);
  await page.goto('/users/roles');
  await expect(page.locator('input[name=permission][value="catalog.edit"]')).toHaveCount(0);
  await page.goto('/settings/modules');
  await moduleRow(page, 'catalog').getByRole('button', { name: 'Switch on Catalog' }).click();
  await expect(page.getByRole('status')).toHaveText('The module is on.');
  await page.goto(`${itemUrl}?locale=en`);
  await expect(page.locator('input[name=name]')).toHaveValue('Pump A100 Pro');
  await expect(page.locator('[data-spec=material] select option:checked')).toHaveText('Steel');
});

// ---------------------------------------------------------------------------------------------
// The catalog for the outside (chapter 16, "路由模板"; chapter 17, "目录接口"; docs/adr/0039)

/** What the CMS says a frontend path is: 200, or 301 with its target, or 404 / 410. */
async function resolved(page: Page, path: string): Promise<string> {
  const response = await fromApi(page, `/routes/resolve?path=${encodeURIComponent(path)}`);
  const body = (await response.json()) as { status?: number; type?: string; location?: string };
  if (body.status === 301) return `301 ${body.location}`;
  if (body.status === 200) return `200 ${body.type}`;
  return String(body.status ?? response.status());
}

const itemSlugs = async (page: Page, query: string) => {
  const response = await fromApi(page, `/catalog/products/items?locale=en${query}`);
  expect(response.status(), query).toBe(200);
  return catalogItemListSchema
    .parse(await response.json())
    .items.map((item) => item.slug)
    .sort();
};

test('the catalog API lists, filters and finds items, and the editor shows their address and preview', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);

  // The two specs become filters, and the first one is shown on cards.
  await page.goto('/catalog/specs');
  await page.getByRole('link', { name: 'Flow', exact: true }).click();
  await page.getByLabel('Can be used as a filter').check();
  await page.getByLabel('Shown on cards').check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.goto('/catalog/specs');
  await page.getByRole('link', { name: 'Material', exact: true }).click();
  await page.getByLabel('Can be used as a filter').check();
  // Every option of the spec has a form of its own; this is the spec's.
  await page
    .locator('form[action="?/update"]')
    .getByRole('button', { name: 'Save', exact: true })
    .click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await page.reload();
  await expect(page.getByLabel('Can be used as a filter')).toBeChecked();
  // The category shows them, and says where it is on the frontend.
  await page.goto(`${pumpsUrl}?locale=en`);
  await page.locator('input[name=showFilters]').check();
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved.');
  await page.reload();
  await expect(page.locator('input[name=showFilters]')).toBeChecked();
  await expect(page.getByText(`${E2E.site}/en/products/pumps`, { exact: true })).toBeVisible();

  // A second item, with other values.
  await page.goto('/catalog');
  await page.getByRole('link', { name: 'New item' }).click();
  await page.locator('#categoryId').selectOption({ label: 'Pumps' });
  await page.locator('input[name=name]').fill('Pump B200');
  await page.locator('input[name=slug]').fill('pump-b200');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/catalog\/[0-9a-f-]{36}\?locale=en$/);
  secondUrl = new URL(page.url()).pathname;
  await page.locator('#item-model').fill('B-200');
  await page.locator('[data-spec=flow] input').fill('30');
  await page.locator('[data-spec=material] select').selectOption({ label: 'Brass' });
  // The SEO panel shows the address the route template gives it.
  await expect(
    page.getByText(`${E2E.site}/en/products/pumps/pump-b200`, { exact: true }),
  ).toBeVisible();

  // A draft has no address and is not in the API, but it has a preview.
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved.');
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe('404');
  expect(await itemSlugs(page, '')).toEqual(['pump-a100']);
  await page.getByRole('button', { name: 'Preview', exact: true }).click();
  const link = page.getByRole('link', { name: 'Open preview' });
  await expect(link).toHaveAttribute('href', new RegExp(`^${E2E.site}/preview\\?token=`));
  previewLink = (await link.getAttribute('href'))!;
  const previewToken = new URL(previewLink).searchParams.get('token')!;
  const preview = previewSchema.parse(
    await (await fromApi(page, `/preview/${encodeURIComponent(previewToken)}`)).json(),
  );
  expect(preview.type).toBe('catalogItem');
  expect(preview.type === 'catalogItem' && preview.item).toMatchObject({
    name: 'Pump B200',
    model: 'B-200',
    path: '/en/products/pumps/pump-b200',
  });

  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe('200 catalogItem');

  // The type's categories, with the number of live items in this language.
  const categories = catalogCategoryListSchema.parse(
    await (await fromApi(page, '/catalog/products/categories?locale=en')).json(),
  );
  expect(categories.type).toMatchObject({
    key: 'products',
    name: 'Products',
    path: '/en/products',
  });
  expect(categories.categories.map((c) => [c.slug, c.itemCount, c.path])).toEqual([
    ['pumps', 2, '/en/products/pumps'],
    ['valves', 0, '/en/products/valves'],
  ]);
  const zh = catalogCategoryListSchema.parse(
    await (await fromApi(page, '/catalog/products/categories?locale=zh-CN')).json(),
  );
  expect(zh.categories.map((c) => [c.slug, c.itemCount])).toEqual([['pumps', 1]]);

  // The list, its filter options, and every kind of filter.
  const list = catalogItemListSchema.parse(
    await (await fromApi(page, '/catalog/products/items?locale=en&category=pumps')).json(),
  );
  expect(list.total).toBe(2);
  expect(list.filters.brands.map((b) => b.key)).toEqual(['acme']);
  expect(
    list.filters.specs.map((s) =>
      s.type === 'enum' ? [s.key, s.options.map((o) => o.key)] : [s.key, s.min, s.max],
    ),
  ).toEqual([
    ['flow', 14, 30],
    ['material', ['steel', 'brass']],
  ]);
  const a100 = list.items.find((item) => item.slug === 'pump-a100')!;
  expect(a100).toMatchObject({
    name: 'Pump A100 Pro',
    model: 'A100-PRO',
    path: '/en/products/pumps/pump-a100',
    brand: { key: 'acme', name: 'Acme' },
  });
  // Cards carry the specs marked for them only.
  expect(a100.specs.map((s) => s.key)).toEqual(['flow']);
  expect(await itemSlugs(page, '&spec.material=brass')).toEqual(['pump-b200']);
  expect(await itemSlugs(page, '&spec.material=brass,steel')).toEqual(['pump-a100', 'pump-b200']);
  expect(await itemSlugs(page, '&spec.flow.max=20')).toEqual(['pump-a100']);
  expect(await itemSlugs(page, '&spec.flow.min=20&spec.material=steel')).toEqual([]);
  expect(await itemSlugs(page, '&brand=acme')).toEqual(['pump-a100']);
  expect(await itemSlugs(page, '&category=valves')).toEqual([]);
  // Model numbers are found without their punctuation, and with a small typing error.
  expect(await itemSlugs(page, '&q=b200')).toEqual(['pump-b200']);
  expect(await itemSlugs(page, '&q=A100%20PRO')).toEqual(['pump-a100']);
  expect(await itemSlugs(page, '&q=a100-prp')).toEqual(['pump-a100']);
  expect(await itemSlugs(page, '&q=zzz999')).toEqual([]);
  // A parameter that is no filter is an error, not an unfiltered list.
  const wrong = await fromApi(page, '/catalog/products/items?spec.colour=red');
  expect(wrong.status()).toBe(400);
  expect(await wrong.json()).toMatchObject({
    error: { code: 'invalid_query', details: { parameter: 'spec.colour' } },
  });

  // The item itself, all at once.
  const detail = await fromApi(page, '/catalog/products/items/pump-a100?locale=en');
  expect(detail.headers()['etag']).toBeTruthy();
  const item = catalogItemSchema.parse(await detail.json());
  expect(item.specs.map((s) => s.key)).toEqual(['flow', 'material']);
  expect(item.applications).toEqual(['Water supply', 'Cooling loops']);
  expect(item.seo.hreflang.map((entry) => [entry.hreflang, entry.href])).toEqual(
    expect.arrayContaining([
      ['en', `${E2E.site}/en/products/pumps/pump-a100`],
      ['zh-CN', `${E2E.site}/zh-cn/products/pumps/pump-a100`],
    ]),
  );
  expect(item.seo.jsonLd).toMatchObject({
    '@type': 'ItemPage',
    mainEntity: { '@type': 'Product', mpn: 'A100-PRO', brand: { name: 'Acme' } },
  });
  expect((await fromApi(page, '/catalog/products/items/nothing')).status()).toBe(404);
  expect((await fromApi(page, '/catalog/nothing/items')).status()).toBe(404);

  // `/site` names the types and their pages.
  expect((await siteFromApi(page)).catalogTypes).toEqual([
    {
      id: expect.any(String),
      key: 'products',
      name: 'Products',
      paths: { en: '/en/products', 'zh-CN': '/zh-cn/products' },
    },
  ]);
});

let secondUrl = '';
let previewLink = '';

test('a new key, slug or template leaves a 301 at every old catalog address', async ({ page }) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);

  // A fixed segment of a template cannot be the key of a catalog type.
  await page.goto('/settings/frontend');
  const routes = page.locator('main form[action="?/routes"]');
  await page.locator('#route-tag').fill('/{locale}/products/{slug}');
  await routes.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(routes.getByRole('alert')).toContainText(
    'A fixed segment is the key of a catalog type',
  );
  await page.reload();
  await expect(page.locator('#route-tag')).toHaveValue('/{locale}/blog/tag/{slug}');

  // A template of the catalog: the change is asked about, then every item address moves.
  await page.locator('#route-catalogItem').fill('/{locale}/{type}/{category}/item/{slug}');
  await routes.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(routes.getByRole('alert')).toContainText('The change moves 3 frontend addresses');
  await expect(routes.getByRole('alert')).toContainText(
    '/en/products/pumps/pump-b200 → /en/products/pumps/item/pump-b200',
  );
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe('200 catalogItem');
  await routes.getByRole('button', { name: 'Confirm the change' }).click();
  await expect(page.getByRole('status')).toHaveText('Route templates saved.');
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe(
    '301 /en/products/pumps/item/pump-b200',
  );
  expect(await resolved(page, '/en/products/pumps/item/pump-b200')).toBe('200 catalogItem');
  await page.goto(`${secondUrl}?locale=en`);
  await expect(
    page.getByText(`${E2E.site}/en/products/pumps/item/pump-b200`, { exact: true }),
  ).toBeVisible();
  // And back: the newer address wins, nothing loops.
  await page.goto('/settings/frontend');
  await page.locator('#route-catalogItem').fill('/{locale}/{type}/{category}/{slug}');
  await routes.getByRole('button', { name: 'Save', exact: true }).click();
  await routes.getByRole('button', { name: 'Confirm the change' }).click();
  await expect(page.getByRole('status')).toHaveText('Route templates saved.');
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe('200 catalogItem');
  expect(await resolved(page, '/en/products/pumps/item/pump-b200')).toBe(
    '301 /en/products/pumps/pump-b200',
  );

  // The key of the type: taken keys are refused, a free one moves every address after a
  // confirmation that lists them.
  await page.goto('/catalog/types');
  await page.getByRole('link', { name: 'Products', exact: true }).click();
  await expect(page).toHaveURL(/\/catalog\/types\/[0-9a-f-]{36}$/);
  const typeUrl = new URL(page.url()).pathname;
  await page.locator('#key').fill('blog');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status')).toContainText(
    'This key is a reserved slug of the frontend or a fixed segment of a route template',
  );
  await page.locator('#key').fill('goods');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  // The type page and the categories (2 + 3) and the live items (3).
  const question = page.getByRole('alert');
  await expect(question).toContainText('Changing the key moves 8 frontend addresses');
  await expect(question).toContainText('/en/products → /en/goods');
  await expect(question).toContainText(
    '/zh-cn/products/pumps/pump-a100 → /zh-cn/goods/pumps/pump-a100',
  );
  // Not confirmed: nothing has changed.
  await page.getByRole('button', { name: 'Discard changes' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect((await fromApi(page, '/catalog/products/items')).status()).toBe(200);
  await page.goto(typeUrl);
  await expect(page.locator('#key')).toHaveValue('products');
  await page.locator('#key').fill('goods');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm the change' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  await expect(page.locator('#key')).toHaveValue('goods');
  expect(await resolved(page, '/en/products')).toBe('301 /en/goods');
  expect(await resolved(page, '/en/products/pumps')).toBe('301 /en/goods/pumps');
  expect(await resolved(page, '/zh-cn/products/pumps/pump-a100')).toBe(
    '301 /zh-cn/goods/pumps/pump-a100',
  );
  // The address of two templates ago leads to the current one in a single step.
  expect(await resolved(page, '/en/products/pumps/item/pump-b200')).toBe(
    '301 /en/goods/pumps/pump-b200',
  );
  expect(await resolved(page, '/en/goods/pumps/pump-b200')).toBe('200 catalogItem');
  // The API goes by the key.
  expect((await fromApi(page, '/catalog/products/items')).status()).toBe(404);
  expect((await fromApi(page, '/catalog/goods/items')).status()).toBe(200);
  expect((await siteFromApi(page)).catalogTypes.map((t) => t.key)).toEqual(['goods']);
  // No page may take the key now.
  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Goods');
  await page.locator('input[name=slug]').fill('goods');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page.getByRole('alert').first()).toBeVisible();
  await expect(page).toHaveURL(/\/pages\/new/);

  // The slug of a category moves the category and its items.
  await page.goto(`${pumpsUrl}?locale=en`);
  await page.locator('input[name=slug]').fill('water-pumps');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved.');
  expect(await resolved(page, '/en/goods/pumps')).toBe('301 /en/goods/water-pumps');
  expect(await resolved(page, '/en/goods/pumps/pump-b200')).toBe(
    '301 /en/goods/water-pumps/pump-b200',
  );
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe(
    '301 /en/goods/water-pumps/pump-b200',
  );
  // The other language keeps its own slug.
  expect(await resolved(page, '/zh-cn/goods/pumps/pump-a100')).toBe('200 catalogItem');

  // The slug of a live item moves when the change is published, not before.
  await page.goto(`${secondUrl}?locale=en`);
  await page.locator('input[name=slug]').fill('pump-b200-mk2');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200')).toBe('200 catalogItem');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200')).toBe(
    '301 /en/goods/water-pumps/pump-b200-mk2',
  );
  // Another category is another address too.
  await page.locator('#item-category').selectOption({ label: 'Valves' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200-mk2')).toBe(
    '301 /en/goods/valves/pump-b200-mk2',
  );
  expect(await resolved(page, '/en/products/pumps/pump-b200')).toBe(
    '301 /en/goods/valves/pump-b200-mk2',
  );
  // Back among the pumps for the frontend below.
  await page.locator('#item-category').selectOption({ label: 'Pumps' });
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  expect(await resolved(page, '/en/goods/valves/pump-b200-mk2')).toBe(
    '301 /en/goods/water-pumps/pump-b200-mk2',
  );

  await page.goto('/users/audit');
  for (const action of ['catalog.type_key_change', 'seo.redirects_auto']) {
    await expect(page.getByText(action).first()).toBeVisible();
  }
});

test('an item that is offline and a type that is disabled keep their old addresses working', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);
  const saveSlug = async (slug: string) => {
    await page.goto(`${pumpsUrl}?locale=en`);
    await page.locator('input[name=slug]').fill(slug);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status').first()).toHaveText('Saved.');
  };

  // Offline while the category gets another slug: published again, the address from before
  // leads to the new one (docs/adr/0041).
  await page.goto(`${secondUrl}?locale=en`);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Take offline' }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and taken offline.');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200-mk2')).toBe('404');
  await saveSlug('sea-pumps');
  await page.goto(`${secondUrl}?locale=en`);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByRole('status').first()).toHaveText('Saved and published.');
  expect(await resolved(page, '/en/goods/sea-pumps/pump-b200-mk2')).toBe('200 catalogItem');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200-mk2')).toBe(
    '301 /en/goods/sea-pumps/pump-b200-mk2',
  );
  await saveSlug('water-pumps');
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200-mk2')).toBe('200 catalogItem');

  // Disabled and renamed in one save: the move is asked about, and works once it is enabled.
  await page.goto('/catalog/types');
  await page.getByRole('link', { name: 'Products', exact: true }).click();
  const key = page.locator('#key');
  const enabled = page.getByRole('checkbox', { name: 'Enable this catalog type' });
  const save = page.getByRole('button', { name: 'Save', exact: true });
  const confirm = page.getByRole('button', { name: 'Confirm the change' });
  await expect(key).toHaveValue('goods');
  await key.fill('wares');
  await enabled.uncheck();
  await save.click();
  await expect(page.getByRole('alert')).toContainText(
    'Changing the key moves 8 frontend addresses',
  );
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  await page.reload();
  await expect(key).toHaveValue('wares');
  await expect(enabled).not.toBeChecked();
  expect(await resolved(page, '/en/wares/water-pumps/pump-b200-mk2')).toBe('404');
  // Renamed back while it is disabled: asked about as well.
  await key.fill('goods');
  await save.click();
  await expect(page.getByRole('alert')).toContainText(
    'Changing the key moves 8 frontend addresses',
  );
  await confirm.click();
  await expect(confirm).toHaveCount(0);
  await page.reload();
  await expect(key).toHaveValue('goods');
  await enabled.check();
  await save.click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  expect(await resolved(page, '/en/wares/water-pumps/pump-b200-mk2')).toBe(
    '301 /en/goods/water-pumps/pump-b200-mk2',
  );
  expect(await resolved(page, '/en/goods/water-pumps/pump-b200-mk2')).toBe('200 catalogItem');
});

test('the example frontend shows the catalog: type page, filtered category, item, old addresses and preview', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);
  const site = await startSite();
  try {
    // The type page lists its categories.
    await page.goto(`${E2E.site}/en/goods`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Products');
    const pumps = page.locator('article', { hasText: 'Pumps' });
    await expect(pumps).toContainText('2 items');
    await pumps.getByRole('link', { name: 'Pumps' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pumps');
    const count = page.locator('main [role=status]');
    await expect(count).toHaveText('2 items');
    // Cards show the model, the brand and the specs marked for cards.
    const card = page.locator('article', { hasText: 'Pump A100 Pro' });
    await expect(card).toContainText('Acme · A100-PRO');
    await expect(card).toContainText('14 m³/h');
    await expect(card).not.toContainText('Steel');

    // The filter form is the API's own query: an option, then a range, then a model number.
    const filters = page.locator('form.catalog-filters');
    await filters.getByLabel('Brass').check();
    await filters.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/[?&]spec\.material=brass(&|$)/);
    await expect(count).toHaveText('1 item');
    await expect(page.locator('article', { hasText: 'Pump B200' })).toBeVisible();
    await expect(page.locator('article', { hasText: 'Pump A100 Pro' })).toHaveCount(0);
    // The form shows what is chosen, and all options stay offered.
    await expect(filters.getByLabel('Brass')).toBeChecked();
    await expect(filters.getByLabel('Steel')).not.toBeChecked();
    await filters.getByLabel('Brass').uncheck();
    await filters.locator('input[name="spec.flow.max"]').fill('20');
    await filters.getByRole('button', { name: 'Apply' }).click();
    await expect(page).toHaveURL(/[?&]spec\.flow\.max=20(&|$)/);
    await expect(count).toHaveText('1 item');
    await expect(page.locator('article', { hasText: 'Pump A100 Pro' })).toBeVisible();
    await expect(filters.locator('input[name="spec.flow.max"]')).toHaveValue('20');
    await filters.getByRole('link', { name: 'Clear' }).click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps`);
    await expect(count).toHaveText('2 items');
    await filters.getByLabel('Acme').check();
    await filters.getByRole('button', { name: 'Apply' }).click();
    await expect(count).toHaveText('1 item');
    await filters.getByLabel('Acme').uncheck();
    await filters.getByLabel('Model or name').fill('b200');
    await filters.getByRole('button', { name: 'Apply' }).click();
    await expect(count).toHaveText('1 item');
    await expect(page.locator('article', { hasText: 'Pump B200' })).toBeVisible();
    await filters.getByLabel('Model or name').fill('nothing-like-it');
    await filters.getByRole('button', { name: 'Apply' }).click();
    await expect(count).toHaveText('0 items');
    await expect(page.getByText('No items match.')).toBeVisible();
    // The type's page: `page` and `sort` choose nothing, so it stays the list of categories.
    for (const query of ['', '?page=2', '?sort=name&page=2']) {
      await page.goto(`${E2E.site}/en/goods${query}`);
      await expect(page.locator('article h3', { hasText: 'Pumps' }), query).toBeVisible();
      await expect(page.getByText('No items match.'), query).toHaveCount(0);
    }
    await page.goto(`${E2E.site}/en/goods?q=b200`);
    await expect(page.locator('article', { hasText: 'Pump B200' })).toBeVisible();
    // An address with a filter the list does not have is a bad request.
    const bad = await page.request.get(`${E2E.site}/en/goods/water-pumps?spec.colour=red`);
    expect(bad.status()).toBe(400);

    // The item page: everything of the item, and its structured data.
    await page.goto(`${E2E.site}/en/goods/water-pumps`);
    await page.getByRole('link', { name: 'Pump A100 Pro' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps/pump-a100`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pump A100 Pro');
    const specs = page.locator('dl.specs').first();
    await expect(specs).toContainText('Flow');
    await expect(specs).toContainText('14 m³/h');
    await expect(specs).toContainText('Material');
    await expect(specs).toContainText('Steel');
    await expect(page.getByText('Water supply')).toBeVisible();
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
      'href',
      `${E2E.site}/en/goods/water-pumps/pump-a100`,
    );
    const jsonLd = JSON.parse(
      (await page.locator('script[type="application/ld+json"]').first().textContent()) ?? '{}',
    ) as { '@type'?: string; mainEntity?: { mpn?: string } };
    expect(jsonLd['@type']).toBe('ItemPage');
    expect(jsonLd.mainEntity?.mpn).toBe('A100-PRO');
    // Its other language, by the language switcher's address.
    await page.goto(`${E2E.site}/zh-cn/goods/pumps`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('水泵');
    await expect(page.locator('main [role=status]')).toHaveText('共 1 项');

    // Old addresses: one redirect to where the content is now.
    for (const [from, to] of [
      ['/en/products', '/en/goods'],
      ['/en/products/pumps', '/en/goods/water-pumps'],
      ['/en/products/pumps/pump-b200', '/en/goods/water-pumps/pump-b200-mk2'],
      ['/en/products/pumps/item/pump-b200', '/en/goods/water-pumps/pump-b200-mk2'],
    ]) {
      const old = await page.request.get(`${E2E.site}${from}`, { maxRedirects: 0 });
      expect(old.status(), from).toBe(301);
      expect(old.headers()['location'], from).toBe(to);
    }
    await page.goto(`${E2E.site}/en/products/pumps/pump-a100`);
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps/pump-a100`);

    // The sitemap and the site search know the catalog.
    const sitemap = await (await page.request.get(`${E2E.site}/sitemaps/catalogItem-1.xml`)).text();
    expect(sitemap).toContain(`${E2E.site}/en/goods/water-pumps/pump-b200-mk2`);
    expect(sitemap).not.toContain('/products/');
    const categoriesMap = await (
      await page.request.get(`${E2E.site}/sitemaps/catalogCategory-1.xml`)
    ).text();
    expect(categoriesMap).toContain(`${E2E.site}/en/goods/water-pumps`);
    expect(await (await page.request.get(`${E2E.site}/sitemap.xml`)).text()).toContain(
      '/sitemaps/catalogType-1.xml',
    );
    await page.goto(`${E2E.site}/search?q=pump&locale=en`);
    await expect(page.getByText('Catalog item').first()).toBeVisible();
    await expect(page.getByRole('link', { name: /Pump B200/ }).first()).toHaveAttribute(
      'href',
      '/en/goods/water-pumps/pump-b200-mk2',
    );

    // A preview shows the working copy: a change that is saved but not published.
    await page.goto(`${secondUrl}?locale=en`);
    await page.locator('input[name=name]').fill('Pump B200 Mark 2');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    const link = page.getByRole('link', { name: 'Open preview' });
    await expect(link).toHaveAttribute('href', /\/preview\?token=/);
    const previewPage = await page.request.get((await link.getAttribute('href'))!);
    expect(previewPage.status()).toBe(200);
    expect(previewPage.headers()['cache-control']).toContain('no-store');
    await page.goto((await link.getAttribute('href'))!);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pump B200 Mark 2');
    await page.goto(`${E2E.site}/en/goods/water-pumps/pump-b200-mk2`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pump B200');
    // The link made while the item was a draft still opens: it names the item, not a version.
    await page.goto(previewLink);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pump B200 Mark 2');

    // Module off: the catalog is gone from the API and the frontend; on again, it is back.
    await page.goto('/settings/modules');
    await moduleRow(page, 'catalog').getByRole('button', { name: 'Switch off Catalog' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is off. Its data is kept.');
    for (const path of [
      '/catalog/goods/categories',
      '/catalog/goods/items',
      '/catalog/goods/items/pump-a100',
    ]) {
      expect((await fromApi(page, path)).status(), path).toBe(404);
    }
    expect((await siteFromApi(page)).catalogTypes).toEqual([]);
    expect(await resolved(page, '/en/goods/water-pumps/pump-a100')).toBe('404');
    expect((await page.request.get(`${E2E.site}/en/goods/water-pumps`)).status()).toBe(404);
    // The sitemap has no catalog segments, and the segment itself is empty.
    const index = (await (await fromApi(page, '/seo/sitemap')).json()) as {
      segments: { type: string }[];
    };
    expect(index.segments.filter((segment) => segment.type.startsWith('catalog'))).toEqual([]);
    expect(await (await fromApi(page, '/seo/sitemap/catalogItem')).json()).toMatchObject({
      entries: [],
    });
    await page.goto('/settings/modules');
    await moduleRow(page, 'catalog').getByRole('button', { name: 'Switch on Catalog' }).click();
    await expect(page.getByRole('status')).toHaveText('The module is on.');
    expect(await resolved(page, '/en/goods/water-pumps/pump-a100')).toBe('200 catalogItem');
    expect((await page.request.get(`${E2E.site}/en/goods/water-pumps`)).status()).toBe(200);
  } finally {
    site.stop();
  }
});

// ---------------------------------------------------------------------------------------------
// The catalog in pages, posts and menus (chapter 8, "目录"; chapter 28, "区块 7、8";
// docs/adr/0040)

/** Opens a picker's search, finds an item by what is typed and takes it. */
async function pickItem(scope: Locator, button: string, query: string, name: RegExp) {
  const search = scope.getByRole('searchbox', { name: 'Search name, slug or model' });
  if (!(await search.isVisible())) await scope.getByRole('button', { name: button }).click();
  await search.fill(query);
  const result = scope.getByRole('button', { name });
  await expect(result).toHaveCount(1);
  await result.click();
}

const chosen = (scope: Locator) => scope.locator('ol[data-list] > li');

let catalogPageUrl = '';

test('an editor puts the catalog on a page: selector bar, category entry, catalog lists and a card', async ({
  page,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  await logIn(page, E2E.editor);
  const delivered = async () =>
    pageSchema.parse(await (await fromApi(page, '/pages/catalog-home')).json());

  await page.goto('/pages/new');
  await page.locator('input[name=title]').fill('Catalog home');
  await page.locator('input[name=slug]').fill('catalog-home');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/pages\/[0-9a-f-]{36}/);
  catalogPageUrl = new URL(page.url()).pathname;
  const blocks = page.getByRole('region', { name: 'Blocks' });
  const block = (n: number) => blocks.locator('> article').nth(n);
  const add = async (type: string) => {
    await page.getByLabel('Block type').selectOption(type);
    await page.getByRole('button', { name: 'Add block' }).click();
  };

  // 1 Hero with the selector bar of a catalog type.
  await add('hero');
  await block(0).getByLabel('Title', { exact: true }).fill('Find a pump');
  await block(0).getByLabel('Spec selector bar').selectOption({ label: 'Products' });
  // 7 Category entry.
  await add('category-entry');
  await block(1).getByLabel('Catalog type').selectOption({ label: 'Products' });
  // 8 Catalog list, hand-picked: add two, reorder them, remove one and add it again.
  await add('catalog-list');
  const picked = block(2);
  await expect(picked.getByLabel('Selection')).toHaveValue('manual');
  await pickItem(picked, 'Add item', 'b200', /Pump B200/);
  await pickItem(picked, 'Add item', 'a100', /Pump A100 Pro/);
  await expect(chosen(picked)).toHaveText([/Pump B200/, /Pump A100 Pro/]);
  // An item that is chosen cannot be chosen twice.
  await expect(picked.getByRole('button', { name: /Pump A100 Pro.*Published/ })).toBeDisabled();
  await chosen(picked).nth(1).getByRole('button', { name: 'Move up' }).click();
  await expect(chosen(picked)).toHaveText([/Pump A100 Pro/, /Pump B200/]);
  await chosen(picked).nth(0).getByRole('button', { name: 'Move down' }).click();
  await expect(chosen(picked)).toHaveText([/Pump B200/, /Pump A100 Pro/]);
  await chosen(picked)
    .nth(0)
    .getByRole('button', { name: /^Remove Pump B200/ })
    .click();
  await expect(chosen(picked)).toHaveText([/Pump A100 Pro/]);
  await pickItem(picked, 'Add item', 'b200', /Pump B200/);
  await expect(chosen(picked)).toHaveText([/Pump A100 Pro/, /Pump B200/]);
  // 8 Catalog list, the first of a category.
  await add('catalog-list');
  const first = block(3);
  await first.getByLabel('Selection').selectOption('category');
  await expect(first.getByLabel('Number')).toHaveValue('6');
  await first.getByLabel('Number').fill('1');
  await first.getByLabel(/^Category/).selectOption({ label: 'Pumps' });
  // The picker of the other mode is not shown.
  await expect(first.getByRole('button', { name: 'Add item' })).toHaveCount(0);
  // 13 Rich text with a card between two paragraphs.
  await add('rich-text');
  const text = block(4);
  await text.locator('.ProseMirror').click();
  await page.keyboard.type('Our best seller:');
  await pickItem(text, 'Catalog item card', 'a100', /Pump A100 Pro/);
  const card = text.locator('.ProseMirror [data-catalog-item]');
  await expect(card).toHaveText('Catalog item card: Pump A100 Pro · A100-PRO');
  // The search closes after a card; the card stands after the paragraph, as a block of its own.
  await expect(text.getByRole('searchbox')).toHaveCount(0);
  await expect(text.locator('.ProseMirror > *').first()).toHaveText('Our best seller:');

  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();

  let live = await delivered();
  expect(live.blocks.map((b) => b.type)).toEqual([
    'hero',
    'category-entry',
    'catalog-list',
    'catalog-list',
    'rich-text',
  ]);
  expect(live.blocks[0]!.selector).toMatchObject({
    type: { key: 'goods', name: 'Products', path: '/en/goods' },
    specs: [
      {
        key: 'material',
        name: 'Material',
        options: [
          { key: 'steel', label: 'Steel' },
          { key: 'brass', label: 'Brass' },
        ],
      },
    ],
  });
  expect(live.blocks[0]!.selector!.categories.map((c) => c.slug)).toEqual([
    'water-pumps',
    'valves',
  ]);
  expect(live.blocks[1]!.catalogType).toMatchObject({ key: 'goods', path: '/en/goods' });
  expect(live.blocks[1]!.categories!.map((c) => [c.name, c.itemCount, c.path])).toEqual([
    ['Pumps', 2, '/en/goods/water-pumps'],
    ['Valves', 0, '/en/goods/valves'],
  ]);
  expect(live.blocks[2]!.items!.map((i) => i.slug)).toEqual(['pump-a100', 'pump-b200-mk2']);
  expect(live.blocks[3]!.items).toHaveLength(1);
  const [cardId] = Object.keys(live.catalogItems);
  expect(live.catalogItems[cardId!]).toMatchObject({ slug: 'pump-a100', model: 'A100-PRO' });
  expect(live.blocks[4]!.html.body).toContain(`data-catalog-item="${cardId}"`);
  expect(live.blocks[4]!.html.body).toContain('href="/en/goods/water-pumps/pump-a100"');

  // The editor shows what is stored, and every control saves a second time.
  await page.reload();
  await expect(block(0).getByLabel('Spec selector bar').locator('option:checked')).toHaveText(
    'Products',
  );
  await expect(block(1).getByLabel('Catalog type').locator('option:checked')).toHaveText(
    'Products',
  );
  await expect(chosen(block(2))).toHaveText([/Pump A100 Pro/, /Pump B200/]);
  await expect(block(3).getByLabel('Selection')).toHaveValue('category');
  await expect(block(3).getByLabel('Number')).toHaveValue('1');
  await expect(
    block(3)
      .getByLabel(/^Category/)
      .locator('option:checked'),
  ).toHaveText('Pumps');
  await expect(block(4).locator('.ProseMirror [data-catalog-item]')).toHaveText(
    'Catalog item card: Pump A100 Pro · A100-PRO',
  );
  // A number out of range does not leave the browser (the server refuses it too, see the
  // tests of @bluepax/cms-blocks), and nothing changes.
  await block(3).getByLabel('Number').fill('25');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  expect(
    await block(3)
      .getByLabel('Number')
      .evaluate((input: HTMLInputElement) => input.validity.rangeOverflow),
  ).toBe(true);
  await expect(page.getByText('Saved and published.')).toHaveCount(0);
  expect((await delivered()).blocks[3]!.items).toHaveLength(1);
  await block(3).getByLabel('Number').fill('2');
  await chosen(block(2)).nth(1).getByRole('button', { name: 'Move up' }).click();
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  live = await delivered();
  expect(live.blocks[2]!.items!.map((i) => i.slug)).toEqual(['pump-b200-mk2', 'pump-a100']);
  expect(live.blocks[3]!.items!.map((i) => i.slug).sort()).toEqual(['pump-a100', 'pump-b200-mk2']);
  // The other mode keeps what it had: back to "hand-picked" on the second list shows no items,
  // and its category is still there when the mode comes back.
  await page.reload();
  await block(3).getByLabel('Selection').selectOption('manual');
  await expect(block(3).getByText('No items chosen yet.')).toBeVisible();
  await block(3).getByLabel('Selection').selectOption('category');
  await expect(
    block(3)
      .getByLabel(/^Category/)
      .locator('option:checked'),
  ).toHaveText('Pumps');
  await expect(block(3).getByLabel('Number')).toHaveValue('2');

  const site = await startSite();
  try {
    await page.goto(`${E2E.site}/en/catalog-home`);
    // Block 7: the type's categories with their counts.
    const entry = page.locator('section.category-entry');
    await expect(entry.getByRole('heading', { level: 2 }).getByRole('link')).toHaveAttribute(
      'href',
      '/en/goods',
    );
    await expect(entry.locator('article', { hasText: 'Pumps' })).toContainText('2 items');
    await expect(entry.locator('article', { hasText: 'Valves' })).toContainText('0 items');
    // Block 8: the picked order, then the first two of the category.
    const lists = page.locator('section.catalog-list');
    await expect(lists).toHaveCount(2);
    await expect(lists.nth(0).locator('article h3')).toHaveText(['Pump B200', 'Pump A100 Pro']);
    await expect(lists.nth(1).locator('article')).toHaveCount(2);
    await expect(lists.nth(0).locator('article', { hasText: 'Pump A100 Pro' })).toContainText(
      '14 m³/h',
    );
    // The card in the text links to the item.
    const shown = page.locator('aside.catalog-item-card');
    await expect(shown).toContainText('Pump A100 Pro');
    await expect(shown).toContainText('A100-PRO');
    await expect(shown.getByRole('link')).toHaveAttribute(
      'href',
      '/en/goods/water-pumps/pump-a100',
    );
    // The selector bar: a category and an option open that category's list with the filter.
    const bar = page.locator('form.selector-bar');
    await bar.getByLabel('Products').selectOption({ label: 'Pumps' });
    await bar.getByLabel('Material').selectOption({ label: 'Brass' });
    await bar.getByRole('button', { name: 'Show' }).click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps?spec.material=brass`);
    await expect(page.locator('main [role=status]')).toHaveText('1 item');
    await expect(page.locator('article', { hasText: 'Pump B200' })).toBeVisible();
    // An option alone lists the matching items of the whole type.
    await page.goto(`${E2E.site}/en/catalog-home`);
    await bar.getByLabel('Material').selectOption({ label: 'Steel' });
    await bar.getByRole('button', { name: 'Show' }).click();
    await expect(page).toHaveURL(/\/en\/goods\?.*spec\.material=steel/);
    await expect(page.getByRole('heading', { name: 'Matching items' })).toBeVisible();
    await expect(page.locator('main [role=status]')).toContainText('1 item');
    await expect(page.locator('article', { hasText: 'Pump A100 Pro' })).toBeVisible();
    await expect(page.locator('article', { hasText: 'Pump B200' })).toHaveCount(0);
    await page.getByRole('link', { name: 'All categories' }).click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods`);
    // Nothing chosen: the type page as it is.
    await page.goto(`${E2E.site}/en/catalog-home`);
    await bar.getByRole('button', { name: 'Show' }).click();
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Products');
    await expect(page.getByRole('heading', { name: 'Matching items' })).toHaveCount(0);
  } finally {
    site.stop();
  }
});

test('an editor relates catalog items to a post and puts cards into a post and an item', async ({
  page,
}) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  await logIn(page, E2E.editor);
  const delivered = async () =>
    postSchema.parse(await (await fromApi(page, '/posts/pump-news')).json());

  await page.goto('/posts/new');
  await page.locator('input[name=title]').fill('Pump news');
  await page.locator('input[name=slug]').fill('pump-news');
  await page.getByRole('button', { name: 'Create' }).click();
  await expect(page).toHaveURL(/\/posts\/[0-9a-f-]{36}/);
  const body = page.locator('.ProseMirror').first();
  await body.click();
  await page.keyboard.type('New this month:');
  const main = page.locator('main');
  await pickItem(main, 'Catalog item card', 'b200', /Pump B200/);
  await expect(body.locator('[data-catalog-item]')).toHaveText(/^Catalog item card: Pump B200/);

  // Related items: two, reordered.
  const related = page.getByRole('group', { name: 'Related catalog items' });
  await pickItem(related, 'Add item', 'a100', /Pump A100 Pro/);
  await pickItem(related, 'Add item', 'b200', /Pump B200/);
  await chosen(related).nth(1).getByRole('button', { name: 'Move up' }).click();
  await expect(chosen(related)).toHaveText([/Pump B200/, /Pump A100 Pro/]);
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  let live = await delivered();
  expect(live.relatedItems.map((i) => i.slug)).toEqual(['pump-b200-mk2', 'pump-a100']);
  expect(Object.values(live.catalogItems).map((i) => i.slug)).toEqual(['pump-b200-mk2']);
  expect(live.bodyHtml).toContain('class="catalog-item-card"');

  // The list is kept, and a second save changes it: the live post follows on publication.
  await page.reload();
  await expect(chosen(related)).toHaveText([/Pump B200/, /Pump A100 Pro/]);
  await chosen(related)
    .nth(0)
    .getByRole('button', { name: /^Remove Pump B200/ })
    .click();
  await expect(chosen(related)).toHaveText([/Pump A100 Pro/]);
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('status').first()).toContainText('Saved as unpublished changes');
  expect((await delivered()).relatedItems).toHaveLength(2);
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  live = await delivered();
  expect(live.relatedItems.map((i) => i.slug)).toEqual(['pump-a100']);

  // A card in the description of a catalog item.
  await page.goto(`${secondUrl}?locale=en`);
  const description = page.locator('.ProseMirror').first();
  await description.click();
  await pickItem(main, 'Catalog item card', 'a100', /Pump A100 Pro/);
  await expect(description.locator('[data-catalog-item]')).toHaveText(
    'Catalog item card: Pump A100 Pro · A100-PRO',
  );
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  const item = catalogItemSchema.parse(
    await (await fromApi(page, '/catalog/goods/items/pump-b200-mk2')).json(),
  );
  expect(Object.values(item.catalogItems).map((i) => i.slug)).toEqual(['pump-a100']);

  const site = await startSite();
  try {
    await page.goto(`${E2E.site}${live.path}`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pump news');
    const inText = page.locator('aside.catalog-item-card');
    await expect(inText).toHaveCount(1);
    await expect(inText.getByRole('link')).toHaveAttribute(
      'href',
      '/en/goods/water-pumps/pump-b200-mk2',
    );
    const relatedItems = page.locator('section.related-items');
    await expect(relatedItems.getByRole('heading', { name: 'Related' })).toBeVisible();
    await expect(relatedItems.locator('article h3')).toHaveText(['Pump A100 Pro']);
    await page.goto(`${E2E.site}/en/goods/water-pumps/pump-b200-mk2`);
    await expect(page.locator('aside.catalog-item-card')).toContainText('Pump A100 Pro');
  } finally {
    site.stop();
  }
});

test('menus link to the catalog, and what is in use cannot be deleted', async ({ page }) => {
  test.setTimeout(180_000);
  page.setDefaultTimeout(15_000);
  await logIn(page, E2E.admin);
  const header = async (locale: string) => {
    const response = await fromApi(page, `/site?locale=${locale}`);
    return siteSchema
      .parse(await response.json())
      .navigation.header.map((entry) => [entry.label, entry.href, entry.target?.type]);
  };
  const before = await header('en');

  // Three menu items: a catalog type, a category and an item.
  await page.goto('/settings/navigation');
  const addItem = async (label: string, group: string, option: RegExp) => {
    const form = page.locator('form[action="?/create"]').first();
    await page.locator('summary', { hasText: 'Add menu item' }).first().click();
    await form.locator('#label-new-header-en').fill(label);
    const value = await form
      .locator(`optgroup[label="${group}"] option`, { hasText: option })
      .getAttribute('value');
    await form.locator('select[name=link]').selectOption(value!);
    await form.getByRole('button', { name: 'Add menu item' }).click();
    // Not the notice alone: that of the item before is still there, and the form is emptied
    // when the answer arrives, which would take what the next item has filled in by then.
    await expect(
      page.locator('summary', { has: page.getByText(label, { exact: true }) }),
    ).toHaveCount(1);
    await expect(page.getByRole('status')).toHaveText('Menu item added.');
  };
  await addItem('Shop', 'Catalog types', /^\s*Products/);
  await addItem('Valve shop', 'Catalog categories', /^\s*Valves/);
  await addItem('Top pump', 'Catalog items', /^\s*Pump A100 Pro/);
  await expect(page.locator('summary', { hasText: 'Shop' }).first()).toContainText(
    '→ catalog type: Products',
  );
  await expect(page.locator('summary', { hasText: 'Valve shop' })).toContainText(
    '→ catalog category: Valves',
  );
  await expect(page.locator('summary', { hasText: 'Top pump' })).toContainText(
    '→ catalog item: Pump A100 Pro',
  );
  expect(await header('en')).toEqual([
    ...before,
    ['Shop', '/en/goods', 'catalogType'],
    ['Valve shop', '/en/goods/valves', 'catalogCategory'],
    ['Top pump', '/en/goods/water-pumps/pump-a100', 'catalogItem'],
  ]);
  // In Chinese the valves have no page, so their menu item is left out there.
  const chinese = await header('zh-CN');
  expect(chinese.map((entry) => entry[2]).filter(Boolean)).not.toContain('catalogCategory');
  expect(chinese.some((entry) => entry[1] === '/zh-cn/goods')).toBe(true);

  // The item: used by a page (twice in it), a post, a description and the menu.
  await page.goto(`${itemUrl}?locale=en`);
  const uses = page.locator('section[data-uses]');
  await expect(uses.getByRole('heading')).toHaveText('Used in 4 place(s)');
  await expect(uses.getByRole('listitem')).toHaveText([
    'Page (en): Catalog home',
    'Post (en): Pump news',
    /^Description of a catalog item \(en\): Pump B200/,
    'Header menu: Top pump',
  ]);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete item' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'It is still used in 4 place(s) and cannot be deleted.',
  );
  expect((await page.goto(`${itemUrl}?locale=en`))?.status()).toBe(200);

  // Taking it offline is not held back: it leaves the page, the post and the menu, and
  // publishing brings it back.
  const listed = async () =>
    pageSchema
      .parse(await (await fromApi(page, '/pages/catalog-home')).json())
      .blocks[2]!.items!.map((i) => i.slug);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Take offline' }).click();
  await expect(page.getByText('Saved and taken offline.')).toBeVisible();
  expect(await listed()).toEqual(['pump-b200-mk2']);
  expect(
    postSchema.parse(await (await fromApi(page, '/posts/pump-news')).json()).relatedItems,
  ).toEqual([]);
  expect((await header('en')).map((entry) => entry[0])).not.toContain('Top pump');
  await page.getByRole('button', { name: 'Publish', exact: true }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  expect(await listed()).toEqual(['pump-b200-mk2', 'pump-a100']);
  expect((await header('en')).map((entry) => entry[0])).toContain('Top pump');

  // A category in a menu.
  await page.goto('/catalog/categories');
  await page.getByRole('link', { name: 'Valves', exact: true }).click();
  await expect(uses.getByRole('listitem')).toHaveText(['Header menu: Valve shop']);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete category' }).click();
  await expect(page.getByRole('alert')).toContainText(
    'It is still used in 1 place(s) and cannot be deleted.',
  );
  // Without the menu item it goes.
  await page.goto('/settings/navigation');
  const valveShop = page.locator('details', {
    has: page.locator('summary', { hasText: 'Valve shop' }),
  });
  await valveShop.locator('> summary').click();
  page.once('dialog', (dialog) => dialog.accept());
  await valveShop.getByRole('button', { name: 'Remove' }).click();
  await expect(page.locator('summary', { hasText: 'Valve shop' })).toHaveCount(0);
  await page.goto('/catalog/categories');
  await page.getByRole('link', { name: 'Valves', exact: true }).click();
  await expect(uses).toHaveCount(0);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete category' }).click();
  await expect(page.getByRole('status')).toHaveText('The category was deleted.');

  // The type: a selector bar and a category entry of the page, and the menu.
  await page.goto('/catalog/types');
  await page.getByRole('link', { name: 'Products', exact: true }).click();
  await expect(page).toHaveURL(/\/catalog\/types\/[0-9a-f-]{36}$/);
  const typeUrl = new URL(page.url()).pathname;
  await expect(uses.getByRole('listitem')).toHaveText([
    'Page (en): Catalog home',
    'Header menu: Shop',
  ]);

  // A new key goes into the blocks that name the type: the page keeps its bar and its entry.
  await page.locator('#key').fill('shop');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm the change' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');
  const moved = pageSchema.parse(await (await fromApi(page, '/pages/catalog-home')).json());
  expect(moved.blocks[0]!.selector!.type).toMatchObject({ key: 'shop', path: '/en/shop' });
  expect(moved.blocks[1]!.catalogType).toMatchObject({ key: 'shop', path: '/en/shop' });
  expect(moved.blocks[1]!.categories!.map((c) => c.path)).toEqual(['/en/shop/water-pumps']);
  expect((await header('en')).find((entry) => entry[0] === 'Shop')![1]).toBe('/en/shop');
  await page.goto(catalogPageUrl);
  const blocks = page.getByRole('region', { name: 'Blocks' });
  await expect(
    blocks.locator('> article').nth(0).getByLabel('Spec selector bar').locator('option:checked'),
  ).toHaveText('Products');
  await expect(
    blocks.locator('> article').nth(1).getByLabel('Catalog type').locator('option:checked'),
  ).toHaveText('Products');
  // And it still saves: the stored key is one the catalog knows.
  await blocks.locator('> article').nth(0).getByLabel('Title', { exact: true }).fill('Find it');
  await page.getByRole('button', { name: 'Publish changes' }).click();
  await expect(page.getByText('Saved and published.')).toBeVisible();
  await page.goto(typeUrl);
  await page.locator('#key').fill('goods');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm the change' }).click();
  await expect(page.getByRole('status')).toHaveText('Saved.');

  const site = await startSite();
  try {
    await page.goto(`${E2E.site}/en`);
    const nav = page.locator('header nav').first();
    await expect(nav.getByRole('link', { name: 'Shop', exact: true })).toHaveAttribute(
      'href',
      '/en/goods',
    );
    await nav.getByRole('link', { name: 'Top pump' }).click();
    await expect(page).toHaveURL(`${E2E.site}/en/goods/water-pumps/pump-a100`);
    await expect(page.getByRole('link', { name: 'Valve shop' })).toHaveCount(0);
  } finally {
    site.stop();
  }
});

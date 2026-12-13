// End-to-end tests of the M4 items (chapter 12, docs/adr/0034 and later), against the same
// instance as the earlier spec files: the blog preset, so `tracking` is on and `catalog`,
// `inquiries` and `regions` are off; the regions and catalog tests switch theirs on.
import { spawn } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { pageSchema, regionListSchema, siteSchema } from '../packages/cms-client/src/contract.ts';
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
  await expect(row('inquiries').getByText('Not available yet')).toBeVisible();
  await expect(row('inquiries').getByRole('button')).toHaveCount(0);
  const refused = await post(page, '/settings/modules?/switch', {
    id: 'inquiries',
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

// ---------------------------------------------------------------------------------------------
// Available blocks (chapter 2, "区块"; docs/adr/0037)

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
  // Blocks of modules this version has no code for are listed, and ticking them does nothing yet.
  await expect(page.locator('li[data-block="catalog-list"]')).toContainText('Not available yet');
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
// Catalog: data and admin (chapter 4, "目录"; docs/adr/0037). Its delivery (routes, endpoints,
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
  for (const [key, label] of [
    ['steel', 'Steel'],
    ['brass', 'Brass'],
  ]) {
    await page.locator('#key-new').fill(key!);
    await page.locator('#label-new-en').fill(label!);
    await page.getByRole('button', { name: 'Add', exact: true }).click();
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

// Chapter 3, "工作副本与版本", for catalog items: the same mechanism as pages and posts.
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

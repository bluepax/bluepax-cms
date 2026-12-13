// End-to-end tests of the M4 items (chapter 12, docs/adr/0034 and later), against the same
// instance as the earlier spec files: the blog preset, so `tracking` is on and `catalog`,
// `inquiries` and `regions` are off.
import { spawn } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { siteSchema } from '../packages/cms-client/src/contract.ts';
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

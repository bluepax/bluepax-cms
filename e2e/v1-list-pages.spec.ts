// End-to-end test of the pages of all posts and of all post categories (chapter 16;
// docs/adr/0069), against the same instance as the earlier spec files, whose posts and
// categories they list: the admin's settings, the menu and the example frontend. And of what
// search engines are told (docs/adr/0086): the addresses of page N of a list, and which of the
// CMS's own addresses they may fetch and index.
import { spawn } from 'node:child_process';
import { expect, test, type Page } from '@playwright/test';
import { createPool } from '../packages/db/src/index.ts';
import { acceptConfirms } from './confirm.ts';
import { E2E } from './config.ts';
import { logIn } from './login.ts';
import { png } from './png.ts';
import { expectToast } from './toast.ts';

test('the pages of all posts and all categories: a menu item, a title, on the frontend and off again', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);
  await acceptConfirms(page);
  await page.goto('/integration');
  // The specs before this one issued the Delivery Tokens an instance allows: theirs are done.
  const done = page.getByRole('row').filter({ hasText: 'e2e crawlers' });
  if ((await done.count()) > 0) {
    await done.getByRole('button', { name: 'Revoke' }).click();
    await expectToast(page, 'Token revoked.');
  }
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e list pages');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxd_/);

  // Two menu items that need no content of their own.
  await page.goto('/settings/navigation');
  const create = page.locator('form[action="?/create"]').first();
  for (const [label, option] of [
    ['Every post', 'All posts'],
    ['Every topic', 'All post categories'],
  ] as const) {
    await page.locator('summary', { hasText: 'Add menu item' }).first().click();
    await create.locator('#label-new-header-en').fill(label);
    await create.locator('select[name=link]').selectOption({ label: option });
    await create.getByRole('button', { name: 'Add menu item' }).click();
    await expect(page.locator('summary', { hasText: label })).toContainText(
      `→ list page: ${option}`,
    );
    await expectToast(page, 'Menu item added.');
  }

  // The built-in title shows until one is entered.
  await page.goto('/seo/defaults');
  const title = page.locator('#postList-title-en');
  await expect(title).toHaveAttribute('placeholder', 'All posts');
  await title.fill('The journal');
  await page.locator('#postList-description-en').fill('Everything written here.');
  const lists = page.locator('form[action="?/lists"]');
  await lists.getByRole('button', { name: 'Save', exact: true }).click();
  await expectToast(page, 'Saved.');
  await page.reload();
  await expect(title).toHaveValue('The journal');
  await expect(page.locator('#postCategoryList-title-en')).toHaveValue('');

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
  const status = (path: string) =>
    fetch(`${E2E.site}${path}`, { redirect: 'manual' }).then(
      (r) => r.status,
      () => 0,
    );
  try {
    await expect.poll(() => status('/en'), { timeout: 20_000 }).toBe(200);
    await page.goto(`${E2E.site}/en`);
    await page.getByRole('link', { name: 'Every post' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('The journal');
    await expect(page).toHaveTitle('The journal');
    await expect(page.locator('meta[name=description]')).toHaveAttribute(
      'content',
      'Everything written here.',
    );
    await expect(page.locator('link[rel=canonical]')).toHaveAttribute(
      'href',
      `${E2E.site}/en/blog`,
    );
    expect(await page.locator('main a[href^="/en/blog/"]').count()).toBeGreaterThan(0);

    await page.getByRole('link', { name: 'Every topic' }).first().click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog/category`);
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('All categories');
    await page.locator('main a[href^="/en/blog/category/"]').first().click();
    await expect(page).toHaveURL(/\/en\/blog\/category\/[^/]+$/);
    expect(await status('/en/blog/category')).toBe(200);

    // Without its template the page is gone, from the menu too; the posts stay.
    await page.goto(`${E2E.cms}/settings/frontend`);
    const routes = page.locator('main form[action="?/routes"]');
    await page.locator('#route-postList').fill('');
    await expect(routes.getByText('Switched off: not in the sitemap')).toBeVisible();
    await routes.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToast(page, 'Route templates saved.');
    await expect.poll(() => status('/en/blog')).toBe(404);
    expect(await status('/en/blog/category')).toBe(200);
    await page.goto(`${E2E.site}/en`);
    await expect(page.getByRole('link', { name: 'Every topic' }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Every post' })).toHaveCount(0);

    await page.goto(`${E2E.cms}/settings/frontend`);
    await page.locator('#route-postList').fill('/{locale}/blog');
    await routes.getByRole('button', { name: 'Save', exact: true }).click();
    await expectToast(page, 'Route templates saved.');
    await expect.poll(() => status('/en/blog')).toBe(200);
  } finally {
    site.kill();
  }
});

/** Published posts straight in the instance's database: enough for a second page of ten. */
async function addPosts(n: number, locales: string[]) {
  const url = new URL(process.env.TEST_DATABASE_URL!);
  url.pathname = `${url.pathname}_e2e`;
  const pool = createPool(url.toString(), 1);
  try {
    await pool.query(
      `with p as (insert into posts (id) select gen_random_uuid() from generate_series(1, $1) returning id),
            k as (select id, row_number() over () as n from p)
       insert into posts_translations
         (entity_id, locale, slug, title, body, status, published_at, modified_at, seo)
       select k.id, l, 'paged-' || k.n, 'Paged post ' || k.n,
              '{"type":"doc","content":[{"type":"paragraph"}]}', 'published',
              timestamptz '2026-01-01' + k.n * interval '1 hour', now(),
              (select seo from posts_translations limit 1)
       from k cross join unnest($2::text[]) as l`,
      [n, locales],
    );
  } finally {
    await pool.end();
  }
}

/** What the page's `<head>` says its address is, in every place that says it. */
async function addresses(page: Page) {
  return page.evaluate(() => {
    const jsonLd = [...document.querySelectorAll('script[type="application/ld+json"]')].flatMap(
      (s) => {
        const data = JSON.parse(s.textContent!) as unknown;
        return (Array.isArray(data) ? data : [data]) as Record<string, unknown>[];
      },
    );
    const nodes = jsonLd.flatMap((d) => (d['@graph'] as Record<string, unknown>[]) ?? [d]);
    return {
      canonical: [...document.querySelectorAll('link[rel=canonical]')].map((l) =>
        l.getAttribute('href'),
      ),
      hreflang: Object.fromEntries(
        [...document.querySelectorAll('link[rel=alternate][hreflang]')].map((l) => [
          l.getAttribute('hreflang'),
          l.getAttribute('href'),
        ]),
      ),
      ogUrl: document.querySelector('meta[property="og:url"]')?.getAttribute('content'),
      collection: nodes.find((n) => n['@type'] === 'CollectionPage')?.url,
    };
  });
}

test('page 2 of a list names itself; only the media of the CMS can be found by search engines', async ({
  page,
}) => {
  test.setTimeout(120_000);
  await logIn(page, E2E.admin);
  await acceptConfirms(page);
  await addPosts(12, ['en', 'zh-CN']);
  await page.goto('/integration');
  await page
    .getByRole('row')
    .filter({ hasText: 'e2e list pages' })
    .getByRole('button', { name: 'Revoke' })
    .click();
  await expectToast(page, 'Token revoked.');
  const issue = page.locator('main form[action="?/issue"]');
  await issue.locator('input[name=name]').fill('e2e paging');
  await issue.getByRole('button', { name: 'Issue token' }).click();
  const token = ((await page.getByTestId('issued-token').textContent()) ?? '').trim();
  expect(token).toMatch(/^bpxd_/);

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
  const status = (path: string) =>
    fetch(`${E2E.site}${path}`, { redirect: 'manual' }).then(
      (r) => r.status,
      () => 0,
    );
  /** The addresses of a page of `/blog`, in both languages. */
  const blog = (query: string) => ({
    canonical: [`${E2E.site}/en/blog${query}`],
    hreflang: {
      en: `${E2E.site}/en/blog${query}`,
      'zh-CN': `${E2E.site}/zh-cn/blog${query}`,
      'x-default': `${E2E.site}/en/blog${query}`,
    },
    ogUrl: `${E2E.site}/en/blog${query}`,
    collection: `${E2E.site}/en/blog${query}`,
  });
  try {
    await expect.poll(() => status('/en'), { timeout: 20_000 }).toBe(200);
    // Opened at its address, with a campaign's parameter: page 2 is itself, without it.
    await page.goto(`${E2E.site}/en/blog?page=2&utm_source=test`);
    expect(await addresses(page)).toEqual(blog('?page=2'));
    // The links between the pages are plain ones, and the head follows a click.
    await expect(page.locator('a[rel=prev]')).toHaveAttribute('href', '/en/blog');
    await page.locator('a[rel=prev]').click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog`);
    await expect.poll(() => addresses(page)).toEqual(blog(''));
    await expect(page.locator('a[rel=next]')).toHaveAttribute('href', '/en/blog?page=2');
    await page.locator('a[rel=next]').click();
    await expect(page).toHaveURL(`${E2E.site}/en/blog?page=2`);
    await expect.poll(() => addresses(page)).toEqual(blog('?page=2'));
    // A page after the last one does not exist.
    expect(await status('/en/blog?page=999')).toBe(404);
  } finally {
    site.kill();
  }

  // The CMS itself. A media file to look at, as search engines would: without a session.
  await page.goto(`${E2E.cms}/media`);
  await page.getByLabel('Choose files').setInputFiles({
    name: 'e2e-indexed.png',
    mimeType: 'image/png',
    buffer: png(48, 32, [40, 90, 200]),
  });
  await page.getByRole('button', { name: 'Upload' }).click();
  await page.getByRole('link', { name: 'Uploaded' }).click();
  await expect(page.getByRole('heading', { name: 'e2e-indexed.png' })).toBeVisible();
  const src = (await page.locator('main img').first().getAttribute('src'))!;
  const media = new URL(src, E2E.cms).pathname;
  expect(media).toMatch(/^\/uploads\//);

  const robotsTag = async (path: string) => {
    // Without a session the admin's addresses lead to the login page: what a crawler ends up with.
    const response = await fetch(`${E2E.cms}${path}`);
    await response.arrayBuffer();
    return response.headers.get('x-robots-tag');
  };
  const robotsTxt = async () => {
    const response = await fetch(`${E2E.cms}/robots.txt`, { redirect: 'manual' });
    expect(response.status).toBe(200);
    return response.text();
  };
  const everythingElse = async () => {
    for (const path of ['/', '/login', '/media', '/api/delivery/v1/site', '/api/health', '/nope']) {
      expect(await robotsTag(path), path).toBe('noindex, nofollow');
    }
  };
  const setIndexing = async (on: boolean) => {
    await page.goto('/seo/robots');
    await page.locator('input[name=index]').setChecked(on);
    await page.getByRole('button', { name: 'Save' }).click();
    await expectToast(page, 'Saved.');
  };

  expect(await robotsTag(media)).toBe('all');
  expect(await robotsTxt()).toMatch(/^User-agent: \*\nAllow: \/uploads\/\nDisallow: \/\n/);
  // The crawlers turned away on the site (m2) are turned away here too.
  expect(await robotsTxt()).toContain('User-agent: GPTBot\nDisallow: /\n');
  await everythingElse();

  await setIndexing(false);
  expect(await robotsTag(media)).toBe('noindex');
  expect(await robotsTxt()).toBe('User-agent: *\nDisallow: /\n');
  await everythingElse();

  // Switching off and on again forgets none of the crawlers turned away.
  await setIndexing(true);
  expect(await robotsTag(media)).toBe('all');
  await expect(page.locator('input[name=blockedAiCrawlers][value=GPTBot]')).toBeChecked();
  expect(await robotsTxt()).toContain('User-agent: GPTBot\nDisallow: /\n');
});

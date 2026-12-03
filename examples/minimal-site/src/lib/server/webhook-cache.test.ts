import { memoryCache } from '@bluepax/cms-client';
import { describe, expect, it } from 'vitest';
import { pathTracker } from './webhook-cache.ts';

const CMS = 'http://cms.example.test/api/delivery/v1';
const ok = async () => new Response('{}');

describe('pathTracker', () => {
  it('drops the responses the named paths used, and everything for allPaths', async () => {
    const cache = memoryCache();
    const tracker = pathTracker(cache);
    const entry = { etag: '"1"', body: '{}', storedAt: 0 };
    for (const key of ['site', 'resolve-hello', 'post-hello', 'resolve-about', 'page-about']) {
      cache.set(`${CMS}/${key}`, entry);
    }
    const hello = tracker.fetchFor('/en/blog/hello', ok);
    await hello(`${CMS}/site`);
    await hello(`${CMS}/resolve-hello`);
    await hello(new URL(`${CMS}/post-hello`));
    const about = tracker.fetchFor('/en/about', ok);
    await about(`${CMS}/site`);
    await about(new Request(`${CMS}/resolve-about`));
    await about(`${CMS}/page-about`);
    expect(tracker.paths).toBe(2);

    expect(tracker.forget({ paths: ['/en/blog/hello', '/en/unknown'], allPaths: false })).toBe(3);
    expect(cache.keys()).toEqual([`${CMS}/resolve-about`, `${CMS}/page-about`]);
    expect(tracker.paths).toBe(1);

    expect(tracker.forget({ paths: [], allPaths: true })).toBe(2);
    expect(cache.size).toBe(0);
    expect(tracker.paths).toBe(0);
  });

  it('keeps the most recently rendered paths only', async () => {
    const tracker = pathTracker(memoryCache(), { maxPaths: 2 });
    for (const path of ['/a', '/b', '/c']) await tracker.fetchFor(path, ok)(`${CMS}${path}`);
    expect(tracker.paths).toBe(2);
  });
});

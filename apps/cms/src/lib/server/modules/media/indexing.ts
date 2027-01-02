// Whether search engines may index media files (docs/spec/README.md chapter 10, "缓存与收录";
// docs/adr/0086): media follow "SEO → Robots 规则 → 允许搜索引擎索引", the switch of the whole
// site. The local source says so in `X-Robots-Tag`; the CMS's own robots.txt lets crawlers reach
// `/uploads/` and nothing else. The admin and the APIs stay out of search engines either way.
import type { Database, Executor } from '@bluepax/db';
import { MEDIA_PREFIX } from '../../http.ts';
import { readRobots, readSeoData } from '../seo/settings.ts';

export async function mediaIndexable(db: Executor): Promise<boolean> {
  return (await readSeoData(db, 'seo.robots')).index;
}

/**
 * `X-Robots-Tag` of a media file. `all` is the default of search engines; it is sent, instead of
 * no header, so that a 304 replaces the `noindex` a cache stored with the file before.
 */
export function mediaRobotsTag(indexable: boolean): string {
  return indexable ? 'all' : 'noindex';
}

/** Whether an `X-Robots-Tag` keeps a file out of search engines. */
export function blocksIndexing(header: string): boolean {
  return /(^|[\s,:])(noindex|none)($|[\s,])/i.test(header);
}

/**
 * The robots.txt of the CMS's own domain. The crawlers the admin turned away may not fetch media
 * either: a crawler follows only the group that names it.
 */
export function cmsRobotsText(robots: {
  index: boolean;
  blockedAiCrawlers: readonly string[];
}): string {
  if (!robots.index) return 'User-agent: *\nDisallow: /\n';
  const groups = [
    `User-agent: *\nAllow: ${MEDIA_PREFIX}\nDisallow: /`,
    ...robots.blockedAiCrawlers.map((agent) => `User-agent: ${agent}\nDisallow: /`),
  ];
  return `${groups.join('\n\n')}\n`;
}

export async function cmsRobots(db: Database): Promise<string> {
  return cmsRobotsText(await readRobots(db));
}

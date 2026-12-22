// Limits of the SEO data and the Event API (docs/spec/README.md chapter 17, "SEO 数据与事件";
// docs/adr/0023), without Zod, so the runtime entry and the contract share them.

/** Content types of the sitemap segments, in the order of the index; the catalog's are empty while its module is off. */
export const SITEMAP_TYPES = [
  'page',
  'post',
  'postCategory',
  'tag',
  'author',
  'catalogType',
  'catalogCategory',
  'catalogItem',
] as const;
export type SitemapType = (typeof SITEMAP_TYPES)[number];

/** Entries of one sitemap segment (the sitemap protocol allows 50 000). */
export const SITEMAP_PAGE_SIZE = 5000;

/** Posts of the RSS feed per language. */
export const FEED_SIZE = 20;

/** Posts per language that llms.txt lists. */
export const LLMS_POSTS = 50;
/** Catalog items per language that llms.txt lists. */
export const LLMS_CATALOG_ITEMS = 50;

/** Entries of the redirect table per page of `GET /seo/redirects`. */
export const REDIRECTS_PAGE_SIZE = { default: 1000, max: 5000 } as const;

/** Events of one Event API request. */
export const MAX_EVENTS_PER_REQUEST = 100;
/** Event API requests per Delivery Token and minute. */
export const EVENTS_RATE_LIMIT = 120;
/** Largest Event API body, in bytes. */
export const MAX_EVENTS_BODY_BYTES = 256 * 1024;

/** Event types v1 records; others are accepted and ignored. */
export const EVENT_TYPES = ['not_found'] as const;
export type EventType = (typeof EVENT_TYPES)[number];

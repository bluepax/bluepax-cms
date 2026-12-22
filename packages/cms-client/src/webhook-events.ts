// Webhook event names and content types (docs/spec/README.md chapter 18, "Webhook 事件";
// docs/adr/0022), without Zod, so the runtime entry and the contract share them.

/**
 * Events the CMS sends to the frontend, `<object>.<event>`. `media.origin_changed` comes with
 * `allPaths`: media URLs moved between the CMS and R2, so everything is refreshed. Receivers should
 * ignore events they do not know, since v1 may add more.
 */
export const WEBHOOK_EVENTS = [
  'content.published',
  'content.unpublished',
  'content.deleted',
  'content.slug_changed',
  'site.updated',
  'media.origin_changed',
  'media.replaced',
  'media.processed',
  'redirects.updated',
  'regions.updated',
  'catalog.updated',
  'webhook.test',
] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** What a webhook is about: routable content (as `/routes/resolve` names it) or a media item. */
export const WEBHOOK_CONTENT_TYPES = [
  'page',
  'post',
  'postCategory',
  'tag',
  'author',
  'catalogItem',
  'media',
] as const;
export type WebhookContentType = (typeof WEBHOOK_CONTENT_TYPES)[number];

/** Request headers of a delivery. */
export const WEBHOOK_HEADERS = {
  event: 'x-bluepax-event',
  deliveryId: 'x-bluepax-delivery-id',
  timestamp: 'x-bluepax-timestamp',
  signature: 'x-bluepax-signature',
} as const;

/** `X-BluePax-Signature` is `sha256=` and the lowercase hex HMAC-SHA256. */
export const WEBHOOK_SIGNATURE_PREFIX = 'sha256=';

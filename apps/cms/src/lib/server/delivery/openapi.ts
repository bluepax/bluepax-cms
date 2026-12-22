// The OpenAPI 3.1 document of the Delivery API (docs/spec/README.md chapter 15, docs/adr/0012, 0023),
// generated from the operations table and the Zod contract: `GET /api/delivery/v1/openapi.json`.
// Its `webhooks` describe the requests the CMS sends to the frontend (docs/adr/0022). Its title
// is "BluePax CMS" (chapter 1).
import { z } from 'zod';
import { errorSchema, webhookPayloadSchema } from '@bluepax/cms-client/contract';
import { OPERATIONS } from './operations.ts';

/** The events this version sends, as the webhooks of the document. */
const WEBHOOKS: Record<string, string> = {
  'content.published':
    'A language of a page, post or catalog item was published (by hand or at its scheduled ' +
    'time), or a category, tag or author was created or changed; also the home page switch',
  'content.unpublished':
    'A language of a page, post or catalog item went offline, or an author page closed',
  'content.deleted': 'Content, or one of its languages, was deleted',
  'content.slug_changed':
    'A live address moved with its slug, or a catalog item with its category; `pathChange` ' +
    'holds the old and the new path',
  'site.updated': 'What `GET /site` returns changed; `allPaths` is true',
  'media.replaced': 'The file of a media item was replaced; the paths of the pages using it',
  'media.processed':
    'New derived files (variants, OG image, site icons) of a media item in use are ready; the ' +
    'paths of the pages using it',
  'redirects.updated':
    'Entries of the redirect table changed (301 or 410); `paths` are their source paths',
  'regions.updated':
    'Regions, offices or relation types changed; `paths` are the pages with the service ' +
    'network block',
  'catalog.updated':
    'Catalog types, categories, specs, options or brands changed; `paths` are the catalog ' +
    'addresses that show them, and `allPaths` is true when there are too many',
  'webhook.test': 'Sent from "接入与 API" to check the setup; `paths` is empty',
};

const WEBHOOK_HEADERS = [
  ['X-BluePax-Event', 'The event, the same as `event` in the body'],
  ['X-BluePax-Delivery-Id', 'Unique per delivery, the same on every retry: handle it once'],
  ['X-BluePax-Timestamp', 'Unix seconds of this attempt; refuse it beyond 5 minutes'],
  [
    'X-BluePax-Signature',
    '`sha256=` and the lowercase hex HMAC-SHA256 of `{timestamp}.{raw body}` with the webhook secret',
  ],
] as const;

const ERRORS: Record<string, string> = {
  '400': 'Invalid query, e.g. an unknown locale, or a body that is not JSON',
  '401': 'Missing, unknown, revoked or expired Delivery Token',
  '403': 'Origin not allowed, scope missing, or an invalid or expired preview link',
  '404': 'Unknown endpoint, a switched-off module, or nothing published here',
  '429': 'Rate limit reached; see Retry-After',
};

let cached: Record<string, unknown> | undefined;

function idOf(schema: z.ZodType): string {
  const id = z.globalRegistry.get(schema)?.id;
  if (!id) throw new Error('every response schema needs an id');
  return id;
}

export function openApiDocument(): Record<string, unknown> {
  if (cached) return cached;
  // Every contract schema carries `.meta({ id })`, so it becomes a named component.
  void errorSchema;
  void webhookPayloadSchema;
  const { schemas } = z.toJSONSchema(z.globalRegistry, {
    target: 'draft-2020-12',
    io: 'output',
    unrepresentable: 'any',
    uri: (id) => `#/components/schemas/${id}`,
  });
  const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of OPERATIONS) {
    paths[op.path] ??= {};
    paths[op.path]![op.method.toLowerCase()] = {
      operationId: op.operationId,
      summary: op.summary,
      tags: [op.module],
      parameters: op.params.map((p) => ({
        name: p.name,
        in: p.in,
        required: p.required,
        description: p.description,
        schema: p.schema,
      })),
      ...(op.requestBody && {
        requestBody: {
          required: true,
          content: { 'application/json': { schema: ref(idOf(op.requestBody)) } },
        },
      }),
      ...(op.scope &&
        op.scope !== 'delivery:read' && { security: [{ deliveryToken: [op.scope] }] }),
      responses: {
        [String(op.status ?? 200)]: {
          description: op.status === 202 ? 'Accepted' : 'OK',
          content: { 'application/json': { schema: ref(idOf(op.response)) } },
        },
        ...(op.requestBody && {
          '413': { description: 'The body is larger than 256 KB' },
          '422': {
            description: 'The body does not fit the schema',
            content: { 'application/json': { schema: ref('Error') } },
          },
        }),
        ...(op.cache === 'revalidate' && {
          '304': { description: 'Not modified (If-None-Match)' },
        }),
        ...Object.fromEntries(
          Object.entries(ERRORS).map(([status, description]) => [
            status,
            { description, content: { 'application/json': { schema: ref('Error') } } },
          ]),
        ),
      },
    };
  }
  const webhooks = Object.fromEntries(
    Object.entries(WEBHOOKS).map(([event, summary]) => [
      event,
      {
        post: {
          operationId: `webhook.${event}`,
          summary,
          tags: ['webhooks'],
          security: [],
          parameters: WEBHOOK_HEADERS.map(([name, description]) => ({
            name,
            in: 'header',
            required: true,
            description,
            schema: { type: 'string' },
          })),
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('WebhookPayload') } },
          },
          responses: {
            '2XX': { description: 'Received; also for a repeated delivery ID' },
            '410': { description: 'Stop: the delivery fails without further retries' },
            default: { description: 'Anything else is retried, up to 8 times with backoff' },
          },
        },
      },
    ]),
  );
  cached = {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'BluePax CMS',
      version: 'v1',
      description:
        'Delivery API: published content and site settings for the one frontend of this instance. ' +
        'Server-side calls only, with a Delivery Token (`Authorization: Bearer …`). The webhooks ' +
        "are what the CMS posts to the frontend's webhook URL, signed with the webhook secret.",
    },
    servers: [{ url: '/api/delivery/v1' }],
    security: [{ deliveryToken: [] }],
    paths,
    webhooks,
    components: {
      securitySchemes: {
        deliveryToken: {
          type: 'http',
          scheme: 'bearer',
          description:
            'Delivery Token from the "接入与 API" page: scope delivery:read, and events:write for the Event API',
        },
      },
      schemas,
    },
  };
  return cached;
}

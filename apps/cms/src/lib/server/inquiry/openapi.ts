// The OpenAPI 3.1 document of the Inquiry API (docs/spec/README.md chapter 15; docs/adr/0044):
// `GET /api/inquiry/v1/openapi.json`, from the schemas of `@bluepax/cms-client/contract`.
import { CLIENT_IP_HEADER, CLIENT_UA_HEADER, INQUIRY_API_PREFIX } from '@bluepax/cms-client';
import {
  errorSchema,
  inquiryReceiptSchema,
  inquiryRequestSchema,
} from '@bluepax/cms-client/contract';
import { z } from 'zod';

const registry = z.registry<{ id: string }>();
registry.add(inquiryReceiptSchema, { id: 'InquiryReceipt' });
registry.add(errorSchema, { id: 'Error' });
/** Apart: the request is described as it is sent, before texts are cut. */
const requests = z.registry<{ id: string }>();
requests.add(inquiryRequestSchema, { id: 'InquiryRequest' });

const ERRORS: Record<string, string> = {
  '400':
    '`client_ip_required`: no valid visitor address; `invalid_body`; `invalid_locale`: not a content language',
  '401': 'Missing form key, or not the current one',
  '403': 'A request from a browser of another origin',
  '404': 'The inquiries module is off',
  '405': 'Method not allowed; see Allow',
  '413': 'The body is larger than 256 KB',
  '422':
    '`invalid_values`: `details.errors` names each field with a code (`required`, `not_allowed`, `type`, `too_short`, `too_long`, `too_small`, `too_large`, `option`, `format`); `form_outdated`: the form has changed, read `GET /site` again; `turnstile_failed`',
  '429': 'Too many submissions of this visitor; see Retry-After',
  '503': 'The database cannot be reached',
};

let cached: Record<string, unknown> | undefined;

export function inquiryOpenApiDocument(): Record<string, unknown> {
  if (cached) return cached;
  const options = {
    target: 'draft-2020-12',
    unrepresentable: 'any',
    uri: (id: string) => `#/components/schemas/${id}`,
  } as const;
  const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });
  cached = {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'BluePax CMS',
      version: 'v1',
      description:
        'Inquiry API: the frontend’s server submits inquiry forms with the form key ' +
        '(`Authorization: Bearer …`) from the "接入与 API" page. The form itself is ' +
        '`inquiryForm` of `GET /api/delivery/v1/site`. There is no CORS.',
    },
    servers: [{ url: INQUIRY_API_PREFIX }],
    security: [{ formKey: [] }],
    paths: {
      '/inquiries': {
        post: {
          operationId: 'submitInquiry',
          summary: 'Submit an inquiry',
          description:
            'Limited per visitor address (5 in 10 minutes unless an admin changes it); ' +
            'submissions refused with 422 for their values do not count.',
          tags: ['inquiries'],
          security: [{ formKey: [] }],
          parameters: [
            {
              name: CLIENT_IP_HEADER,
              in: 'header',
              required: true,
              description:
                "The visitor's IP address: `CF-Connecting-IP` for a request that reached the frontend from Cloudflare's address ranges (`GET /network` of the Delivery API), otherwise what the gateway reports",
              schema: { type: 'string' },
            },
            {
              name: CLIENT_UA_HEADER,
              in: 'header',
              required: false,
              description: "The visitor's `User-Agent`",
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: ref('InquiryRequest') } },
          },
          responses: {
            '201': {
              description: 'Received',
              headers: { 'Cache-Control': { schema: { type: 'string', const: 'no-store' } } },
              content: { 'application/json': { schema: ref('InquiryReceipt') } },
            },
            ...Object.fromEntries(
              Object.entries(ERRORS).map(([status, description]) => [
                status,
                { description, content: { 'application/json': { schema: ref('Error') } } },
              ]),
            ),
          },
        },
      },
    },
    components: {
      securitySchemes: {
        formKey: {
          type: 'http',
          scheme: 'bearer',
          description: 'The form key from the "接入与 API" page',
        },
      },
      schemas: {
        ...z.toJSONSchema(registry, { ...options, io: 'output' }).schemas,
        ...z.toJSONSchema(requests, { ...options, io: 'input' }).schemas,
      },
    },
  };
  return cached;
}

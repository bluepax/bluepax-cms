// The OpenAPI 3.1 document of the Management API (docs/spec/README.md chapter 19, docs/adr/0025),
// generated from its operations table and the schemas of `@bluepax/cms-client/manage`:
// `GET /api/manage/v1/openapi.json`. Apart from the Delivery document, which frontend developers
// read. Its title is "BluePax CMS" (chapter 1).
import { managementRegistry } from '@bluepax/cms-client/manage';
import { MANAGEMENT_SCOPES } from '@bluepax/db';
import { z } from 'zod';
import { MANAGE_OPERATIONS } from './operations.ts';

const ERRORS: Record<string, string> = {
  '401': 'Missing, unknown, revoked or expired Management Token (a Delivery Token is unknown here)',
  '403': 'Scope missing, or a request from a browser of another origin',
  '404': 'Unknown endpoint',
  '405': 'Method not allowed; see Allow',
  '429': 'Rate limit reached (120 requests a minute per token); see Retry-After',
  '503': 'The database cannot be reached',
};

let cached: Record<string, unknown> | undefined;

function idOf(schema: z.ZodType): string {
  const id = managementRegistry.get(schema)?.id;
  if (!id) throw new Error('every response schema needs an id');
  return id;
}

export function manageOpenApiDocument(): Record<string, unknown> {
  if (cached) return cached;
  const { schemas } = z.toJSONSchema(managementRegistry, {
    target: 'draft-2020-12',
    io: 'output',
    unrepresentable: 'any',
    uri: (id) => `#/components/schemas/${id}`,
  });
  const ref = (id: string) => ({ $ref: `#/components/schemas/${id}` });
  const paths: Record<string, Record<string, unknown>> = {};
  for (const op of MANAGE_OPERATIONS) {
    paths[op.path] ??= {};
    paths[op.path]![op.method.toLowerCase()] = {
      operationId: op.operationId,
      summary: op.summary,
      description: op.description,
      tags: [op.tag],
      security: [{ managementToken: [op.scope] }],
      ...((op.parameters || op.query) && {
        parameters: [
          ...(op.parameters ?? []).map((p) => ({
            name: p.name,
            in: 'path',
            required: true,
            description: p.description,
            schema: { type: 'string' },
          })),
          ...(op.query ?? []).map((p) => ({
            name: p.name,
            in: 'query',
            required: p.required ?? false,
            description: p.description,
            schema: p.schema ?? { type: 'string' },
          })),
        ],
      }),
      ...(op.requestBody && {
        requestBody: {
          required: false,
          content: { 'application/json': { schema: ref(idOf(op.requestBody)) } },
        },
      }),
      responses: {
        [String(op.status)]: {
          description: op.status === 202 ? 'Accepted: queued' : 'OK',
          headers: {
            'Cache-Control': { schema: { type: 'string', const: 'no-store' } },
            ...(op.etag && {
              ETag: {
                description: 'Send it as If-None-Match for a 304',
                schema: { type: 'string' },
              },
            }),
            ...(op.status === 202 && {
              Location: { description: 'Where to read the result', schema: { type: 'string' } },
            }),
          },
          content: { 'application/json': { schema: ref(idOf(op.response)) } },
        },
        ...(op.etag && { '304': { description: 'Not modified (If-None-Match)' } }),
        ...Object.fromEntries(
          Object.entries({ ...ERRORS, ...op.errors }).map(([status, description]) => [
            status,
            { description, content: { 'application/json': { schema: ref('Error') } } },
          ]),
        ),
      },
    };
  }
  cached = {
    openapi: '3.1.0',
    jsonSchemaDialect: 'https://json-schema.org/draft/2020-12/schema',
    info: {
      title: 'BluePax CMS',
      version: 'v1',
      description:
        'Management API: for operations and internal systems, server-side calls only, with a ' +
        'Management Token (`Authorization: Bearer …`) issued by an admin on the "接入与 API" ' +
        'page. Requests from a browser of another origin are refused; there is no CORS.',
    },
    servers: [{ url: '/api/manage/v1' }],
    security: [{ managementToken: [] }],
    paths,
    components: {
      securitySchemes: {
        managementToken: {
          type: 'http',
          scheme: 'bearer',
          description: `Management Token from the "接入与 API" page; scopes: ${MANAGEMENT_SCOPES.join(', ')}`,
        },
      },
      schemas,
    },
  };
  return cached;
}

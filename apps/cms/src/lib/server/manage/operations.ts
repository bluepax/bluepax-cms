// The operations of the Management API v1 (docs/spec/README.md chapter 6, "Management API";
// docs/adr/0025). One table drives routing and the OpenAPI document. M2 serves the system status;
// reading content and inquiries follow with M4, the origin check with M3. There is no endpoint
// that changes site settings, robots or the verification tags (chapter 12, item 5).
import { systemStatusSchema, type SystemStatus } from '@bluepax/cms-client/manage';
import type { ManagementScope } from '@bluepax/db';
import type { z } from 'zod';

/** What an operation's handler can use. */
export interface ManageContext {
  systemStatus: () => Promise<SystemStatus>;
}

export interface ManageOperation {
  operationId: string;
  method: 'GET';
  path: string;
  summary: string;
  description: string;
  scope: ManagementScope;
  response: z.ZodType;
  handler: (ctx: ManageContext) => Promise<unknown>;
}

export const MANAGE_OPERATIONS: readonly ManageOperation[] = [
  {
    operationId: 'getSystemStatus',
    method: 'GET',
    path: '/system/status',
    summary: 'System status: database, worker, queues, backups, disk, webhooks and modules',
    description:
      'Every check with its status (`ok`, `warn`, `fail`), the reasons for it and its values; ' +
      '`status` is the worst of them. Always 200 with the result, also when a check fails; 503 ' +
      'only when the database cannot be reached. Worked out afresh on every call, never cached.',
    scope: 'system:read',
    response: systemStatusSchema,
    handler: (ctx) => ctx.systemStatus(),
  },
];

/** The operation for a request, the methods the path allows, or null for an unknown path. */
export function matchManageOperation(
  method: string,
  path: string,
): { operation: ManageOperation } | { methods: string[] } | null {
  const onPath = MANAGE_OPERATIONS.filter((op) => op.path === path);
  if (onPath.length === 0) return null;
  const wanted = method === 'HEAD' ? 'GET' : method;
  const operation = onPath.find((op) => op.method === wanted);
  return operation ? { operation } : { methods: onPath.map((op) => op.method) };
}

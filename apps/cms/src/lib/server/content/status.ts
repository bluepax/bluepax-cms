// Status of routable content per language (docs/spec/README.md chapter 3, "状态"), shared by
// pages and posts: draft → in review → published; in review → draft; published → offline; a
// draft, a version in review and an offline version can be published directly. A language with
// a working copy (docs/adr/0020) is reviewed and published through the copy: submitting and
// withdrawing change the copy's review state, publishing publishes the copy, taking offline
// only changes the language's status. Who may make a change is checked by the caller.
import type { ContentStatus, DraftStatus } from '@bluepax/db';
import { z } from 'zod';

export const STATUS_ACTIONS = ['submit', 'withdraw', 'publish', 'unpublish'] as const;
export type StatusAction = (typeof STATUS_ACTIONS)[number];

export const TRANSITIONS: Readonly<
  Record<StatusAction, { from: readonly ContentStatus[]; to: ContentStatus }>
> = {
  submit: { from: ['draft', 'unpublished'], to: 'in_review' },
  withdraw: { from: ['in_review'], to: 'draft' },
  publish: { from: ['draft', 'in_review', 'unpublished'], to: 'published' },
  unpublish: { from: ['published'], to: 'unpublished' },
};

export function canTransition(status: ContentStatus, action: StatusAction): boolean {
  return TRANSITIONS[action].from.includes(status);
}

/**
 * Review state of a language's working copy, made of one or more parts (a post's language and
 * its shared fields): in review only when every part is; null without a working copy.
 */
export function copyState(parts: readonly { status: DraftStatus }[]): DraftStatus | null {
  if (parts.length === 0) return null;
  return parts.every((p) => p.status === 'in_review') ? 'in_review' : 'draft';
}

/**
 * Whether an action is possible for a language in `status` whose working copy is in `copy`
 * (null without one). Publishing a published language needs a working copy: without one there
 * is nothing to publish.
 */
export function canAct(
  status: ContentStatus,
  copy: DraftStatus | null,
  action: StatusAction,
): boolean {
  if (copy === null) return canTransition(status, action);
  switch (action) {
    case 'submit':
      return copy === 'draft';
    case 'withdraw':
      return copy === 'in_review';
    case 'publish':
      return true;
    case 'unpublish':
      return status === 'published';
  }
}

/** The Postgres error behind a Drizzle error, if any. */
export function pgError(error: unknown): { code?: string; constraint?: string } {
  let current: unknown = error;
  for (let i = 0; i < 5 && current; i++) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (typeof e.code === 'string') {
      return {
        code: e.code,
        ...(typeof e.constraint === 'string' && { constraint: e.constraint }),
      };
    }
    current = e.cause;
  }
  return {};
}

export const isUuid = (value: string) => z.uuid().safeParse(value).success;

/** Escapes `%`, `_` and `\` for a LIKE pattern. */
export const escapeLike = (value: string) => value.replace(/[\\%_]/g, (c) => `\\${c}`);

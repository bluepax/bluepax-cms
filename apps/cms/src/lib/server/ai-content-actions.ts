// What the editors of posts, pages and catalog items share of AI text (docs/spec/README.md
// chapter 14, "翻译", "审核", "译文的核实提示", "图片说明建议", "可能已过时"; docs/adr/0078):
// the data their pages load and the form actions behind "用 AI 翻译", "已审核", "已核对",
// "采用" and "仍然有效". Each action checks its own permissions before it looks at the
// request, since actions skip the load functions.
import type { AiTranslationType } from '@bluepax/db';
import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { m } from '#lib/paraglide/messages.js';
import { field, requirePermission } from './guard.ts';
import { clientIp } from './http.ts';
import {
  AiCheckError,
  aiCheckOf,
  openContentClaims,
  setContentClaimVerified,
  type DraftCheck,
} from './modules/ai/grounding.ts';
import { readAiDefaults } from './modules/ai/providers.ts';
import { AI_MANAGE, AI_USE } from './modules/ai/settings.ts';
import {
  adoptAltSuggestion,
  AiTranslationProblem,
  altSuggestionsFor,
  cancelTranslation,
  requestTranslations,
  retryTranslation,
  translationsOf,
  translationTarget,
  type AltSuggestion,
  type TranslationRecord,
} from './modules/ai/translation.ts';
import { CatalogError } from './modules/catalog/errors.ts';
import { getItemTranslation, keepItemTranslation, reviewItem } from './modules/catalog/items.ts';
import { CATALOG_EDIT, CATALOG_PUBLISH } from './modules/catalog/manifest.ts';
import { MEDIA_PERMISSION } from './modules/media/manifest.ts';
import { PageError } from './modules/pages/errors.ts';
import { PAGES_EDIT, PAGES_PUBLISH } from './modules/pages/manifest.ts';
import { getTranslation, keepPageTranslation, reviewPage } from './modules/pages/pages.ts';
import { PostError } from './modules/posts/errors.ts';
import { POSTS_EDIT, POSTS_PUBLISH } from './modules/posts/manifest.ts';
import { keepPostTranslation } from './modules/posts/posts.ts';
import type { Actor } from './modules/site/settings.ts';
import { can, type AuthUser } from './modules/users/auth.ts';
import { getDatabase, getJobs } from './runtime.ts';

type Db = ReturnType<typeof getDatabase>;

interface Kind {
  edit: string;
  publish: string;
  keep: (db: Db, id: string, locale: string, actor: Actor) => Promise<void>;
  /** Pages and catalog items; a post is reviewed by its own action, which saves the form too. */
  review?: (
    db: Db,
    id: string,
    locale: string,
    actor: Actor,
    open?: number,
    version?: string,
  ) => Promise<unknown>;
  /** The saved content of a language as its editor shows it, for the count of open claims. */
  content?: (db: Db, id: string, locale: string) => Promise<unknown>;
}

const KINDS: Record<AiTranslationType, Kind> = {
  post: { edit: POSTS_EDIT, publish: POSTS_PUBLISH, keep: keepPostTranslation },
  page: {
    edit: PAGES_EDIT,
    publish: PAGES_PUBLISH,
    keep: keepPageTranslation,
    review: reviewPage,
    content: getTranslation,
  },
  catalog_item: {
    edit: CATALOG_EDIT,
    publish: CATALOG_PUBLISH,
    keep: keepItemTranslation,
    review: reviewItem,
    content: getItemTranslation,
  },
};

const contentError = (err: unknown): string | null =>
  err instanceof PostError || err instanceof PageError || err instanceof CatalogError
    ? err.code
    : null;

const aiOff = (user: AuthUser) => user.inactiveModules?.has('ai') === true;

export interface AiContentData {
  /** The ai module is on: its own data (translations, the check, suggestions) is shown. */
  on: boolean;
  /** The account may ask for translations of this content. */
  translate: boolean;
  /** No model is chosen for translation yet; admins are shown where to choose it. */
  modelMissing: boolean;
  manage: boolean;
  /** The latest translation of each target language of this content. */
  records: TranslationRecord[];
  /** Image descriptions the translation of the language shown suggests. */
  alts: AltSuggestion[];
  adopt: boolean;
  /** What the AI text of the language shown is checked against, until it is reviewed. */
  check: DraftCheck | null;
}

/**
 * What an editor page loads of AI text for the language it shows. `translation` is that
 * language, or null when the content does not have it.
 */
export async function aiContentData(
  user: AuthUser,
  type: AiTranslationType,
  entityId: string,
  locale: string,
  translation: { source: string; aiReview: unknown } | null,
): Promise<AiContentData> {
  const db = getDatabase();
  const on = !aiOff(user);
  const translate = on && can(user, AI_USE);
  const draft = translation?.source === 'ai' && translation.aiReview === null;
  const [records, alts, check, defaults] = await Promise.all([
    translate ? translationsOf(db, type, entityId) : [],
    on && translation ? altSuggestionsFor(db, type, entityId, locale) : [],
    on && draft ? aiCheckOf(db, type, entityId, locale) : null,
    translate ? readAiDefaults(db) : null,
  ]);
  return {
    on,
    translate,
    modelMissing: defaults !== null && defaults.translation === null,
    manage: can(user, AI_MANAGE),
    records,
    alts,
    adopt: can(user, MEDIA_PERMISSION),
    check,
  };
}

const problem = (err: AiTranslationProblem) =>
  fail(err.code === 'not_found' ? 404 : err.code === 'invalid' ? 400 : 409, {
    aiError: err.code,
    aiLocales: err.locales,
  });

/**
 * The form actions of AI text for one kind of content; the page's address names the content
 * (`params.id`).
 */
export function aiContentActions(type: AiTranslationType) {
  const kind = KINDS[type];
  const id = (event: RequestEvent) => event.params.id ?? '';
  const actor = (event: RequestEvent, user: AuthUser): Actor => ({
    id: user.id,
    ip: clientIp(event),
  });
  /** Whoever may edit this content and use AI, while the module is on. */
  const translator = (event: RequestEvent) => {
    requirePermission(event.locals, kind.edit);
    return requirePermission(event.locals, AI_USE);
  };
  /** A record named by a form belongs to this content, or it is not found. */
  const ownRecord = async (recordId: string, entityId: string) => {
    const target = await translationTarget(getDatabase(), recordId);
    if (target.type !== type || target.entityId !== entityId) {
      throw new AiTranslationProblem('not_found');
    }
  };

  return {
    // "用 AI 翻译": one translation per target language, each a job of its own.
    translate: async (event: RequestEvent) => {
      const user = translator(event);
      const form = await event.request.formData();
      try {
        const queued = await requestTranslations(
          getDatabase(),
          getJobs(),
          {
            type,
            entityId: id(event),
            from: field(form, 'from'),
            to: form.getAll('to').filter((value): value is string => typeof value === 'string'),
            overwrite: field(form, 'overwrite') === '1',
          },
          actor(event, user),
        );
        return { ai: 'translate-queued', count: queued.length };
      } catch (err) {
        if (!(err instanceof AiTranslationProblem)) throw err;
        return problem(err);
      }
    },
    retryTranslation: async (event: RequestEvent) => {
      const user = translator(event);
      const form = await event.request.formData();
      try {
        await ownRecord(field(form, 'id'), id(event));
        await retryTranslation(
          getDatabase(),
          getJobs(),
          field(form, 'id'),
          field(form, 'overwrite') === '1',
          actor(event, user),
        );
        return { ai: 'translate-queued', count: 1 };
      } catch (err) {
        if (!(err instanceof AiTranslationProblem)) throw err;
        return problem(err);
      }
    },
    cancelTranslation: async (event: RequestEvent) => {
      const user = translator(event);
      const form = await event.request.formData();
      try {
        await ownRecord(field(form, 'id'), id(event));
        await cancelTranslation(getDatabase(), field(form, 'id'), actor(event, user));
        return { ai: 'translate-cancelled' };
      } catch (err) {
        if (!(err instanceof AiTranslationProblem)) throw err;
        return problem(err);
      }
    },
    // "仍然有效": the mark of a translation that may be out of date goes. The mark belongs to
    // the content, so this works with the ai module off too.
    keepTranslation: async (event: RequestEvent) => {
      const user = requirePermission(event.locals, kind.edit);
      const form = await event.request.formData();
      try {
        await kind.keep(getDatabase(), id(event), field(form, 'locale'), actor(event, user));
        return { ai: 'translation-kept' };
      } catch (err) {
        if (contentError(err) !== 'not_found') throw err;
        return fail(409, { aiError: 'not_stale', aiLocales: [] as string[] });
      }
    },
    // "采用": a suggested image description goes into the media library.
    adoptAlt: async (event: RequestEvent) => {
      requirePermission(event.locals, kind.edit);
      const user = requirePermission(event.locals, MEDIA_PERMISSION);
      if (aiOff(user)) error(404, m.error_not_found());
      const form = await event.request.formData();
      try {
        const adopted = await adoptAltSuggestion(
          getDatabase(),
          { type, entityId: id(event), locale: field(form, 'locale') },
          field(form, 'mediaId'),
          actor(event, user),
        );
        return { ai: adopted ? 'alt-adopted' : 'alt-skipped' };
      } catch (err) {
        if (!(err instanceof AiTranslationProblem)) throw err;
        return problem(err);
      }
    },
  };
}

/**
 * "已审核" and "已核对" for pages and catalog items (a post has its own two actions, which
 * were there before translation). The review confirms what is saved: the form of the editor is
 * not sent with it, only the version of the language the page showed — text saved or written
 * by AI since is not what the reviewer read, and is refused (docs/adr/0081, B1).
 */
export function aiReviewActions(type: 'page' | 'catalog_item') {
  const kind = KINDS[type];
  return {
    review: async (event: RequestEvent) => {
      requirePermission(event.locals, kind.edit);
      const user = requirePermission(event.locals, kind.publish);
      const form = await event.request.formData();
      const db = getDatabase();
      const entityId = event.params.id ?? '';
      const locale = field(form, 'locale');
      try {
        // How many figures and standard numbers were still marked goes into the audit entry;
        // with the module off nothing was shown, so nothing is counted.
        let open: number | undefined;
        if (!aiOff(user)) {
          const check = await aiCheckOf(db, type, entityId, locale);
          if (check) {
            open = openContentClaims(type, await kind.content!(db, entityId, locale), check);
          }
        }
        await kind.review!(
          db,
          entityId,
          locale,
          { id: user.id, ip: clientIp(event) },
          open,
          field(form, 'version') || undefined,
        );
        return { ai: 'reviewed' };
      } catch (err) {
        const code = contentError(err);
        if (code === 'not_found') error(404, m.error_not_found());
        if (code !== 'ai_not_draft' && code !== 'edit_conflict') throw err;
        return fail(409, { aiError: code, aiLocales: [] as string[] });
      }
    },
    verify: (event: RequestEvent) => verifyClaim(event, type, kind.edit),
  };
}

/** Notes a figure or standard number of AI text as checked by hand, or takes the note back. */
export async function verifyClaim(event: RequestEvent, type: AiTranslationType, edit: string) {
  const user = requirePermission(event.locals, edit);
  if (aiOff(user)) error(404, m.error_not_found());
  const form = await event.request.formData();
  try {
    const verified = await setContentClaimVerified(
      getDatabase(),
      type,
      event.params.id ?? '',
      field(form, 'locale'),
      { key: field(form, 'claim'), verified: field(form, 'verified') !== 'false' },
      { id: user.id, ip: clientIp(event) },
    );
    return { verified };
  } catch (err) {
    if (!(err instanceof AiCheckError)) throw err;
    if (err.code === 'not_found') error(404, m.error_not_found());
    return fail(err.code === 'limit' ? 409 : 400, { failed: 'verify', error: err.code });
  }
}

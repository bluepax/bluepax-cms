// Errors of the catalog module. The code is shown to the user as the message
// `catalog_error_<code>`.

export const CATALOG_ERROR_CODES = [
  /** Fields failed validation; `fields` names them. */
  'invalid',
  'not_found',
  /** The language version exists already. */
  'translation_exists',
  /** Another item (or category) uses the slug in this language (409). */
  'slug_taken',
  /** Another type, spec, option or brand has the key (409). */
  'key_taken',
  /**
   * The key of a catalog type is a reserved slug of the frontend or a fixed segment of a route
   * template (docs/adr/0039).
   */
  'key_reserved',
  /** The key of a catalog type is the slug of pages or posts; `count` and the first `title`. */
  'key_in_use',
  /**
   * Changing the key of a catalog type moves addresses; `count` says how many and `moves`
   * shows the first, and the change must confirm the number (409).
   */
  'confirm_required',
  /** Someone else saved this since it was opened (409). */
  'edit_conflict',
  /** The status change is not possible from the current status. */
  'invalid_status',
  /** The only language version; delete the whole record instead. */
  'last_translation',
  /** The spec, option or brand is still used by items; `count` says how many. */
  'in_use',
  /**
   * Pages, posts, other items or menus use the item, category or type, so it cannot be
   * deleted; `uses` names them and `count` says how many (docs/adr/0040).
   */
  'referenced',
  /** The catalog type still has categories; `count` says how many. */
  'has_categories',
  /** A routing rule of inquiries names the catalog type (docs/adr/0045). */
  'in_routing',
  /** The category still has items; `count` says how many. */
  'has_items',
  /**
   * The language version of the category still has published items in that language, whose
   * addresses need it; `count` says how many (docs/adr/0038).
   */
  'has_live_items',
  /**
   * The item's category does not exist in a language the publication would put live, so the
   * item would have no address there; `locales` names the languages (docs/adr/0038).
   */
  'category_language',
  /** The instance has as many of these as it may have. */
  'too_many',
  /** A media item does not fit its field; `reason` is the media error code. */
  'media',
  /** There are no unpublished changes to publish or discard (docs/adr/0020). */
  'no_changes',
  /** The version snapshot does not exist (any more). */
  'revision_not_found',
  /**
   * Publishing would put the shared fields' changes live in other published languages too;
   * `locales` names them, and the publication must confirm them (409).
   */
  'shared_confirm',
  /** A scheduled publication must be at least a minute ahead (docs/adr/0021). */
  'schedule_past',
  /** The language has no scheduled publication to cancel. */
  'not_scheduled',
  /**
   * An AI draft nobody confirmed having reviewed: it can be neither published nor scheduled
   * (chapter 14, "审核"; docs/adr/0078).
   */
  'ai_unreviewed',
  /** There is nothing to confirm: the language is not an AI draft waiting for its review. */
  'ai_not_draft',
] as const;

export type CatalogErrorCode = (typeof CATALOG_ERROR_CODES)[number];

export interface CatalogErrorDetails {
  /** Form fields that failed, e.g. `slug` or `specs.<id>`. */
  fields?: string[];
  /** `media`: the media error code, e.g. `not_image`. */
  reason?: string;
  /** `slug_taken`: name of the record that has it. `key_in_use`: title of the first page or post. */
  title?: string;
  /**
   * `in_use`, `referenced`, `has_categories`, `has_items`, `has_live_items`, `key_in_use`: how
   * many.
   * `confirm_required`: how many addresses move.
   */
  count?: number;
  /** `referenced`: the places that use the record (the first 20). */
  uses?: { kind: 'page' | 'post' | 'item' | 'menu'; where: string; title: string }[];
  /** `confirm_required`: the first moved addresses. */
  moves?: { from: string; to: string }[];
  /**
   * `shared_confirm`: the other published languages the shared changes reach.
   * `category_language`: the languages the category has no version in.
   */
  locales?: string[];
}

/** HTTP status of each code: conflicts are 409 (chapter 15), a missing record 404, others 400. */
export function catalogErrorStatus(code: CatalogErrorCode): 400 | 404 | 409 {
  if (code === 'not_found') return 404;
  if (
    code === 'slug_taken' ||
    code === 'key_taken' ||
    code === 'key_in_use' ||
    code === 'referenced' ||
    code === 'confirm_required' ||
    code === 'edit_conflict' ||
    code === 'shared_confirm' ||
    code === 'ai_unreviewed'
  ) {
    return 409;
  }
  return 400;
}

export class CatalogError extends Error {
  override name = 'CatalogError';
  readonly code: CatalogErrorCode;
  readonly details: CatalogErrorDetails;

  constructor(code: CatalogErrorCode, details: CatalogErrorDetails = {}) {
    super(`catalog: ${code}${details.fields ? ` (${details.fields.join(', ')})` : ''}`);
    this.code = code;
    this.details = details;
  }
}

/** Uses named in a `referenced` error; the count says how many there are in all. */
export const SHOWN_USES = 20;

/** The error of a record that is used elsewhere. */
export function referenced(uses: NonNullable<CatalogErrorDetails['uses']>): CatalogError {
  return new CatalogError('referenced', {
    count: Math.max(uses.length, 1),
    uses: uses.slice(0, SHOWN_USES),
  });
}

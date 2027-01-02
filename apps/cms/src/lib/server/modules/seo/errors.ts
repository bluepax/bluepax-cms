// Errors of the seo module. The code is shown to the user as the message `seo_error_<code>`.

export const SEO_ERROR_CODES = [
  /** Fields failed validation; `fields` names them. */
  'invalid',
  'not_found',
  /** Another entry starts at this path (409). */
  'from_taken',
  /** The path is the address of published content, which comes first (409). */
  'from_live',
  /** The entry would lead back to itself, directly or through another entry. */
  'loop',
  /** The target is an entry marked 410. */
  'target_gone',
  /** A CSV import was refused; `rows` lists every row's problem. */
  'csv',
  /** A media item does not fit its field; `reason` is the media error code. */
  'media',
  /** The list has a crawler of this name already (409). */
  'crawler_exists',
  /** The admins' own crawlers have reached their limit (409). */
  'too_many_crawlers',
] as const;

export type SeoErrorCode = (typeof SEO_ERROR_CODES)[number];

/** A problem of one CSV row (1-based line number, the header is line 1). */
export interface CsvRowIssue {
  line: number;
  code:
    | 'quotes'
    | 'columns'
    | 'from'
    | 'to'
    | 'status'
    | 'to_not_allowed'
    | 'duplicate'
    | 'loop'
    | 'target_gone'
    | 'from_live';
}

export interface SeoErrorDetails {
  fields?: string[];
  reason?: string;
  /** `csv`: the problems, at most 200 of them. */
  rows?: CsvRowIssue[];
  /** `csv`: the file is not a table of `from,to,status`. */
  file?: 'encoding' | 'header' | 'empty' | 'too_large' | 'too_many_rows';
}

/** HTTP status of each code: conflicts are 409 (chapter 15), a missing entry 404, others 400. */
export function seoErrorStatus(code: SeoErrorCode): 400 | 404 | 409 {
  if (code === 'not_found') return 404;
  if (code === 'from_taken' || code === 'from_live') return 409;
  if (code === 'crawler_exists' || code === 'too_many_crawlers') return 409;
  return 400;
}

export class SeoError extends Error {
  override name = 'SeoError';
  readonly code: SeoErrorCode;
  readonly details: SeoErrorDetails;

  constructor(code: SeoErrorCode, details: SeoErrorDetails = {}) {
    super(`seo: ${code}${details.fields ? ` (${details.fields.join(', ')})` : ''}`);
    this.code = code;
    this.details = details;
  }
}

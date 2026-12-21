// Errors of the media module. The code is shown to the user as the message `media_error_<code>`.

export const MEDIA_ERROR_CODES = [
  'empty_file',
  'executable',
  'unsupported_type',
  'too_large',
  'invalid_file',
  'duplicate',
  'same_file',
  'kind_mismatch',
  'in_use',
  'not_found',
  'folder_not_found',
  'folder_exists',
  'folder_not_empty',
  'folder_too_deep',
  'folder_cycle',
  'invalid_name',
  'not_image',
  'not_image_or_video',
  'not_square_png',
  /** R2 settings: the bucket cannot change, nor the settings go, while mirroring is on. */
  'mirror_enabled',
  /** The media bucket cannot be the off-site backups' bucket (docs/adr/0032). */
  'r2_offsite_bucket',
  /** Mirroring needs R2 settings whose current values passed a test. */
  'mirror_untested',
  /** R2 as the origin (docs/adr/0030): needs the mirror switched on, */
  'origin_mirror_off',
  /** not paused by untested settings, */
  'origin_paused',
  /** and the backfill done. */
  'origin_backfilling',
  /** While R2 is the origin, its public domain cannot change (switch back to local first). */
  'origin_r2',
  /** Full verification needs the mirror switched on and not paused. */
  'verify_unavailable',
  /** A full verification is already waiting or running. */
  'verify_running',
  /** An origin check of the frontend is already waiting or running (docs/adr/0031). */
  'check_running',
  /** Pages to check that are not addresses, not on the frontend, or too many. */
  'check_urls',
] as const;

export type MediaErrorCode = (typeof MEDIA_ERROR_CODES)[number];

export interface MediaErrorDetails {
  /** `too_large`: the limit of the file's kind. */
  limitMb?: number;
  /** `duplicate`: the media item that already has this file. */
  existingId?: string;
  /** `not_square_png`: the minimum edge length. */
  minSize?: number;
  /** `check_running`: the check that is waiting or running. */
  id?: string;
  /** `check_urls`: the lines that are not http(s) addresses or paths. */
  invalid?: string[];
  /** `check_urls`: the addresses on another origin than the frontend's base URL. */
  foreign?: string[];
  /** `check_urls`: more lines than this limit. */
  tooMany?: number;
}

export class MediaError extends Error {
  override name = 'MediaError';
  readonly code: MediaErrorCode;
  readonly details: MediaErrorDetails;

  constructor(code: MediaErrorCode, details: MediaErrorDetails = {}) {
    super(`media: ${code}`);
    this.code = code;
    this.details = details;
  }
}

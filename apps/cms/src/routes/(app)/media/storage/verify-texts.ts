// Texts of full verifications (docs/adr/0030), shared by the origin card and the storage status.
import { m } from '#lib/paraglide/messages.js';
import type { VerificationView } from '#lib/server/modules/media/verification.ts';
import { r2ErrorText } from './r2-errors.ts';

const errors: Record<string, () => string> = {
  interrupted: m.media_verify_error_interrupted,
  timeout: m.media_verify_error_timeout,
  unavailable: m.media_verify_error_unavailable,
};

/** Why a run failed. */
export function verifyErrorText(code: string | null): string {
  const known = code ? errors[code] : undefined;
  return m.media_verify_failed({ reason: known ? known() : r2ErrorText(code ?? 'error') });
}

/** One sentence on what a finished run found. */
export function verifySummary(run: VerificationView): string {
  const result = run.result;
  if (run.status !== 'done' || !result) return m.media_verify_summary_failed();
  if (result.unrecoverable.length > 0) {
    return m.media_verify_summary_unrecoverable({ count: String(result.unrecoverable.length) });
  }
  const repaired = result.reuploaded.length + result.fetched.length;
  if (repaired > 0) return m.media_verify_summary_repaired({ count: String(repaired) });
  return m.media_verify_summary_clean();
}

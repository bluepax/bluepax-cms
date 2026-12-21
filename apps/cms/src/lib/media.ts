// Client-side helpers of the media pages.
import { m } from '#lib/paraglide/messages.js';
import { getLocale } from '#lib/paraglide/runtime.js';

const messages = m as unknown as Record<
  string,
  ((inputs?: Record<string, unknown>) => string) | undefined
>;

/** Message for a media error code (`media_error_<code>`), with its details filled in. */
export function mediaErrorText(
  code: string,
  details: { limitMb?: number; minSize?: number } = {},
): string {
  const message = messages[`media_error_${code}`];
  return message ? message({ limit: details.limitMb ?? '', size: details.minSize ?? '' }) : code;
}

export function formatBytes(bytes: number): string {
  const format = (value: number, unit: string) =>
    `${value.toLocaleString(getLocale() === 'zh' ? 'zh-CN' : 'en', { maximumFractionDigits: 1 })} ${unit}`;
  if (bytes < 1024) return format(bytes, 'B');
  if (bytes < 1024 * 1024) return format(bytes / 1024, 'KB');
  if (bytes < 1024 * 1024 * 1024) return format(bytes / 1024 / 1024, 'MB');
  return format(bytes / 1024 / 1024 / 1024, 'GB');
}

/** How often a page waiting for derived files asks whether they are done. */
const PROCESSING_POLL_MS = 3_000;

/**
 * While derived files of these items are pending (docs/adr/0028), asks every few seconds how
 * they stand and calls `changed` once one of them is done or failed. Returns the stop function,
 * so it fits an `$effect`.
 */
export function watchProcessing(ids: readonly string[], changed: () => void): () => void {
  if (ids.length === 0) return () => {};
  let stopped = false;
  const timer = setInterval(async () => {
    try {
      const response = await fetch(`/media/processing?ids=${ids.join(',')}`);
      if (stopped || !response.ok) return;
      const { items } = (await response.json()) as { items: Record<string, { status: string }> };
      if (ids.some((id) => items[id]?.status !== 'pending')) {
        stop();
        changed();
      }
    } catch {
      // Offline for a moment: try again at the next tick.
    }
  }, PROCESSING_POLL_MS);
  function stop() {
    stopped = true;
    clearInterval(timer);
  }
  return stop;
}

/** Message for the reason the worker gave up on derived files. */
export function processingErrorText(code: string | null): string {
  const message = messages[`media_processing_error_${code ?? 'error'}`];
  return message ? message() : (code ?? '');
}

// Stored redirect paths written out again (docs/adr/0090). The table holds paths decoded, and
// whatever reads one — a form, the CSV import — decodes it: a percent sign has to go out as
// `%25`, or `/sku-%41` comes back as `/sku-a` and `/sale-50%` not at all. Other characters are
// safe as they are, so the paths stay readable. Used on the server and in the browser.

/** Whether a stored target is an absolute URL (another site) rather than a frontend path. */
export function isExternalTarget(target: string): boolean {
  return /^https?:\/\//i.test(target);
}

/** A stored path so that reading it gives the same path. */
export function writtenPath(path: string): string {
  return path.replaceAll('%', '%25');
}

/**
 * A stored target so that reading it gives the same target. Its query and fragment, and the URL
 * of another site, are stored as they were written.
 */
export function writtenTarget(target: string): string {
  if (isExternalTarget(target)) return target;
  const cut = target.search(/[?#]/);
  return cut === -1 ? writtenPath(target) : writtenPath(target.slice(0, cut)) + target.slice(cut);
}

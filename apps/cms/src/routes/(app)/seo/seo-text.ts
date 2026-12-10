// Texts of the SEO pages shared by several of them.
import { m } from '#lib/paraglide/messages.js';

const messages = m as unknown as Record<string, ((values?: object) => string) | undefined>;

/** The name of a sitemap content type. */
export function sitemapTypeLabel(type: string): string {
  return messages[`seo_type_${type}`]?.() ?? type;
}

/** Who wrote a redirect entry: automatic, by hand or imported. */
export function sourceLabel(source: string): string {
  return messages[`seo_source_${source}`]?.() ?? source;
}

/** An error code of a SEO form (`seo_error_<code>`), with the CSV file problem if any. */
export function seoErrorText(code: string | undefined, details?: { file?: string }): string {
  if (code === 'csv' && details?.file) {
    return messages[`seo_csv_file_${details.file}`]?.() ?? m.seo_error_csv();
  }
  return (code && messages[`seo_error_${code}`]?.()) || m.settings_invalid();
}

/** One problem of a CSV row (`seo_csv_row_<code>`). */
export function csvRowText(code: string): string {
  return messages[`seo_csv_row_${code}`]?.() ?? code;
}

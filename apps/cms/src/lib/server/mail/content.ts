// What a mail says (docs/adr/0043): a subject and a few blocks, from which both the plain text and
// the HTML are made. Whatever goes into a block is text: it is escaped here, in one place, so a
// kind of mail cannot forget to. No pictures, no styles from outside, no tracking.
import { headerText } from './address.ts';

export type MailBlock =
  | { type: 'paragraph'; text: string }
  /** A link shown as a button; http(s) only. The text version and the line below spell it out. */
  | { type: 'button'; label: string; url: string }
  /** Labelled values, e.g. the fields of a form; values may have several lines. */
  | { type: 'fields'; rows: readonly { label: string; value: string }[] }
  /** Smaller, less prominent text. */
  | { type: 'note'; text: string };

export interface MailContent {
  subject: string;
  blocks: readonly MailBlock[];
  /** One address that answers go to; anything that is not a plain address is left out. */
  replyTo?: string;
  /** Parts of the text that must never reach the log, should a mail server repeat them. */
  secrets?: readonly string[];
}

export interface RenderedMail {
  subject: string;
  text: string;
  html: string;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Body text: line breaks as `\n`, other control characters dropped. */
const clean = (value: string) => value.replace(/\r\n?/g, '\n').replace(/[^\P{Cc}\n\t]/gu, '');

const lines = (value: string) => escapeHtml(clean(value)).replace(/\n/g, '<br>');

function webUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Error('a mail links to http(s) addresses only');
  }
  return url.href;
}

const FONT =
  "font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',Roboto,Arial,sans-serif";

function blockHtml(block: MailBlock): string {
  switch (block.type) {
    case 'paragraph':
      return `<p style="margin:0 0 16px">${lines(block.text)}</p>`;
    case 'note':
      return `<p style="margin:0 0 16px;font-size:13px;color:#52525b">${lines(block.text)}</p>`;
    case 'button': {
      const url = escapeHtml(webUrl(block.url));
      return (
        `<p style="margin:0 0 16px"><a href="${url}" style="display:inline-block;padding:10px 18px;` +
        `background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px">` +
        `${escapeHtml(headerText(block.label))}</a></p>` +
        `<p style="margin:0 0 16px;font-size:13px;color:#52525b;word-break:break-all">${url}</p>`
      );
    }
    case 'fields':
      return (
        `<table role="presentation" style="margin:0 0 16px;border-collapse:collapse">` +
        block.rows
          .map(
            (row) =>
              `<tr><td style="padding:4px 16px 4px 0;vertical-align:top;color:#52525b">` +
              `${escapeHtml(headerText(row.label))}</td>` +
              `<td style="padding:4px 0;vertical-align:top">${lines(row.value)}</td></tr>`,
          )
          .join('') +
        `</table>`
      );
  }
}

function blockText(block: MailBlock): string {
  switch (block.type) {
    case 'paragraph':
    case 'note':
      return clean(block.text);
    case 'button':
      return `${headerText(block.label)}:\n${webUrl(block.url)}`;
    case 'fields':
      // Further lines of a value are indented, so none can pass for another field.
      return block.rows
        .map((row) => `${headerText(row.label)}: ${clean(row.value).replace(/\n/g, '\n    ')}`)
        .join('\n');
  }
}

/** Makes the plain text and the HTML of a mail; `footer` closes both. */
export function renderMail(
  content: MailContent,
  options: { locale: 'zh' | 'en'; footer: string },
): RenderedMail {
  const subject = headerText(content.subject);
  const body = content.blocks.map(blockHtml).join('\n');
  return {
    subject,
    text: `${[...content.blocks.map(blockText), `--\n${clean(options.footer)}`].join('\n\n')}\n`,
    html: `<!doctype html>
<html lang="${options.locale === 'zh' ? 'zh-CN' : 'en'}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f4f4f5;${FONT};font-size:15px;line-height:1.6;color:#18181b">
<div style="max-width:560px;margin:0 auto;padding:24px;background:#ffffff;border-radius:8px">
${body}
<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a">${lines(options.footer)}</p>
</div>
</body>
</html>
`,
  };
}

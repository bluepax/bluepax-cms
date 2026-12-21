// Addresses and header values of the mails the CMS sends (docs/adr/0043). Checked here before
// anything reaches the mail library, so nothing a user typed is ever parsed as a list of
// recipients or ends a header line.
import { domainToASCII } from 'node:url';

/** Longest address SMTP allows (RFC 5321). */
const MAX_ADDRESS = 254;
const LOCAL = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;
const LABEL = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

/**
 * One plain address, `name@domain`, with the domain in ASCII — or null. No display names,
 * quotes, comments, lists or control characters; a local part outside ASCII would need an
 * extension that many servers lack and is refused as well.
 */
export function mailAddress(value: string): string | null {
  const text = value.trim();
  const at = text.lastIndexOf('@');
  if (at < 1) return null;
  const local = text.slice(0, at);
  if (!LOCAL.test(local) || local.startsWith('.') || local.endsWith('.') || local.includes('..')) {
    return null;
  }
  const domain = domainToASCII(text.slice(at + 1));
  const labels = domain.split('.');
  if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return null;
  const address = `${local}@${domain}`;
  return address.length <= MAX_ADDRESS ? address : null;
}

/** Text for a header such as the subject: one line, no control characters, at most 200 characters. */
export function headerText(value: string): string {
  const line = value
    // Control and format characters, line and paragraph separators.
    .replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const characters = [...line];
  return characters.length > 200 ? `${characters.slice(0, 199).join('')}…` : line;
}

// The text of a push (docs/spec/README.md chapter 11, "推送"; docs/adr/0048): what the mail says of
// an inquiry, as plain text for a chat. Visitors write most of it, so nothing they wrote may become
// markup, a mention, a forged line or a broken character, and a message that is too long for the
// platform is cut between characters with a note that the admin has the rest.

export interface PushText {
  title: string;
  rows: { label: string; value: string }[];
  /** Notes after the rows, such as "not verified". */
  notes: string[];
  link: { label: string; url: string } | null;
}

/**
 * Text as it may be sent: no NUL or other control characters but line breaks and tabs, line
 * breaks as `\n`, and a lone half of a surrogate pair replaced with U+FFFD.
 */
export function cleanText(value: string): string {
  return (
    value
      .toWellFormed()
      .replace(/\r\n?/g, '\n')
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/g, '')
  );
}

/**
 * The text cleaned before anything else reads it: what the cleaning removes cannot hide a mention
 * from the defusing that follows. Title and labels are one line each; values keep their lines.
 */
export function cleanPushText(text: PushText): PushText {
  const line = (value: string) => cleanText(value).replace(/\s*\n\s*/g, ' ');
  return {
    title: line(text.title),
    rows: text.rows.map((row) => ({ label: line(row.label), value: cleanText(row.value) })),
    notes: text.notes.map(cleanText),
    link: text.link,
  };
}

/** Continuation lines of a value start with this, so no line a visitor wrote looks like ours. */
export const CONTINUATION = '    ';

/** `Label: value` lines; a value of several lines goes on indented. */
export function rowLines(rows: PushText['rows'], separator: string): string[] {
  return rows.flatMap(({ label, value }) => {
    const [first = '', ...rest] = cleanText(value).trim().split('\n');
    return [
      `${cleanText(label).replace(/\n/g, ' ')}${separator}${first}`,
      ...rest.map((line) => `${CONTINUATION}${line}`),
    ];
  });
}

export interface Fit {
  /**
   * Text with what the platform must not read as markup made harmless, character by character
   * (so a cut never splits an escape); patterns longer than a character are defused before.
   */
  escape: (text: string) => string;
  /** The size of escaped text as the platform counts it. */
  measure: (escaped: string) => number;
  budget: number;
}

/**
 * The escaped body: `text` whole when it fits, otherwise as much of it as fits, cut between
 * characters (code points, measured after escaping), then `marker` and `tail`, which always fit.
 */
export function fitText(text: string, tail: string, marker: string, fit: Fit): string {
  const whole = fit.escape(text) + fit.escape(tail);
  if (fit.measure(whole) <= fit.budget) return whole;
  const end = fit.escape(marker) + fit.escape(tail);
  const room = fit.budget - fit.measure(end);
  let kept = '';
  let size = 0;
  for (const char of text) {
    const piece = fit.escape(char);
    const next = fit.measure(piece);
    if (size + next > room) break;
    kept += piece;
    size += next;
  }
  return kept.trimEnd() + end;
}

/** UTF-8 bytes. */
export const bytes = (text: string): number => Buffer.byteLength(text, 'utf8');
/** UTF-8 bytes of the text as a JSON string, quotes left out. */
export const jsonBytes = (text: string): number => bytes(JSON.stringify(text)) - 2;
/** Characters (code points). */
export const characters = (text: string): number => [...text].length;

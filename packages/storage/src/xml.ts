// The few XML answers of the S3 API the r2 driver reads (ListObjectsV2, errors) have a fixed,
// flat shape, so they are read with string searches instead of an XML library. No regular
// expressions run over the response, so a large or hostile answer cannot make them backtrack.

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** Replaces the five named entities and numeric character references (`&#34;`, `&#x22;`). */
export function decodeXmlText(value: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const amp = value.indexOf('&', at);
    if (amp === -1) return out + value.slice(at);
    out += value.slice(at, amp);
    // Look for the `;` only within the longest entity (`&#x10FFFF;`), so a long run of `&`
    // without one stays linear.
    const near = value.slice(amp, amp + 11).indexOf(';');
    const semi = near === -1 ? -1 : amp + near;
    const name = semi === -1 ? null : value.slice(amp + 1, semi);
    const decoded = name === null ? null : entity(name);
    if (decoded === null) {
      out += '&';
      at = amp + 1;
    } else {
      out += decoded;
      at = semi + 1;
    }
  }
}

function entity(name: string): string | null {
  if (name in NAMED) return NAMED[name]!;
  if (name.startsWith('#')) {
    const hex = name[1] === 'x' || name[1] === 'X';
    const digits = name.slice(hex ? 2 : 1);
    // At most 8 characters (the entity name is at most 9), so these checks stay cheap.
    if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return null;
    const code = Number.parseInt(digits, hex ? 16 : 10);
    if (code > 0x10ffff) return null;
    return String.fromCodePoint(code);
  }
  return null;
}

/** Raw contents of every `<tag>…</tag>` element in `xml`, in order (no attributes, no nesting). */
export function xmlElements(xml: string, tag: string): string[] {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const found: string[] = [];
  let at = 0;
  for (;;) {
    const start = xml.indexOf(open, at);
    if (start === -1) return found;
    const end = xml.indexOf(close, start + open.length);
    if (end === -1) return found;
    found.push(xml.slice(start + open.length, end));
    at = end + close.length;
  }
}

/** Decoded text of the first `<tag>…</tag>` element, or null when there is none. */
export function xmlText(xml: string, tag: string): string | null {
  const [raw] = xmlElements(xml, tag);
  return raw === undefined ? null : decodeXmlText(raw);
}

// A small CSV reader (RFC 4180): fields separated by commas, optionally in double quotes with
// `""` for a quote, records ending in CRLF, LF or CR. Enough for the redirect import, so no
// dependency is needed. A record whose quotes are not in order — a cell that never closes, or that
// goes on after its closing quote — is marked: what it was meant to say is a guess (docs/adr/0090).

export interface CsvRecord {
  /** 1-based line of the record's first character. */
  line: number;
  cells: string[];
  /** A quoted cell is not closed, or something other than spaces follows its closing quote. */
  malformed?: true;
}

export function parseCsv(text: string): CsvRecord[] {
  const records: CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  /** The current cell was quoted and its closing quote has been read. */
  let closed = false;
  let malformed = false;
  let line = 1;
  let start = 1;
  let i = 0;
  const endRecord = () => {
    cells.push(cell);
    records.push({ line: start, cells, ...(malformed && { malformed: true }) });
    cells = [];
    cell = '';
    closed = false;
    malformed = false;
  };
  while (i < text.length) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 2;
          continue;
        }
        quoted = false;
        closed = true;
        i++;
        continue;
      }
      if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++;
      cell += c;
      i++;
      continue;
    }
    if (c === '"' && cell === '' && !closed) {
      quoted = true;
      i++;
    } else if (c === ',') {
      cells.push(cell);
      cell = '';
      closed = false;
      i++;
    } else if (c === '\r' || c === '\n') {
      endRecord();
      i += c === '\r' && text[i + 1] === '\n' ? 2 : 1;
      line++;
      start = line;
    } else {
      if (closed && c !== ' ' && c !== '\t') malformed = true;
      cell += c;
      i++;
    }
  }
  if (quoted) malformed = true;
  if (cell !== '' || cells.length > 0 || quoted || closed) endRecord();
  return records;
}

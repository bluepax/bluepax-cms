// The redirect table's rules without a database (docs/spec/README.md chapter 16,
// docs/adr/0023): the normal form of paths and targets, chains collapsed to one hop, loops and
// 410 targets refused, followers, content first, and the CSV reader of the import.
import { describe, expect, it } from 'vitest';
import { parseCsv } from './csv.ts';
import {
  chainKey,
  locationOf,
  MAX_REDIRECT_PATH,
  normalizeSource,
  normalizeTarget,
} from './paths.ts';
import { RedirectPlan, type RedirectRule } from './plan.ts';

describe('redirect paths', () => {
  it('writes sources in one normal form', () => {
    expect(normalizeSource('/Old/')).toBe('/old');
    expect(normalizeSource('  /%6Fld//  ')).toBe('/old');
    expect(normalizeSource('/%E4%B8%AD%E6%96%87')).toBe('/中文');
    expect(normalizeSource('/Blog/Über')).toBe('/blog/über');
  });

  it('refuses sources that are not one frontend path', () => {
    for (const value of [
      '',
      '/',
      '///',
      'old',
      '//evil.example/x',
      '/\\evil.example',
      '/%5Cevil',
      '/a?b=1',
      '/a#top',
      '/a%3Fb',
      '/a b',
      '/a%0Ab',
      '/%ZZ',
      '/%ED%A0%80',
      `/${'a'.repeat(MAX_REDIRECT_PATH)}`,
    ]) {
      expect(normalizeSource(value), value).toBeNull();
    }
  });

  it('keeps the query and fragment of targets, encoded for a header', () => {
    expect(normalizeTarget('/New/')).toBe('/new');
    expect(normalizeTarget('/')).toBe('/');
    expect(normalizeTarget('/Shop/?Size=M#Top')).toBe('/shop?Size=M#Top');
    expect(normalizeTarget('/suche?q=Bücher')).toBe('/suche?q=B%C3%BCcher');
    expect(normalizeTarget('https://Example.com/Path?a=1')).toBe('https://example.com/Path?a=1');
    expect(normalizeTarget('HTTP://example.com')).toBe('http://example.com/');
  });

  it('refuses targets that are not a path or an http(s) URL', () => {
    for (const value of [
      '',
      'new',
      'javascript:alert(1)',
      'ftp://example.com/file',
      'https://user:secret@example.com/',
      'https://',
      '//evil.example',
      '/a?b c',
      '/a\\b',
    ]) {
      expect(normalizeTarget(value), value).toBeNull();
    }
  });

  it('chains only on frontend paths without a query or fragment', () => {
    expect(chainKey('/new')).toBe('/new');
    expect(chainKey('/new?x=1')).toBeNull();
    expect(chainKey('/new#top')).toBeNull();
    expect(chainKey('https://example.com/new')).toBeNull();
    expect(chainKey('/')).toBeNull();
  });

  it('encodes paths again for the Location header', () => {
    expect(locationOf('/中文')).toBe('/%E4%B8%AD%E6%96%87');
    expect(locationOf('/suche?q=B%C3%BCcher#a')).toBe('/suche?q=B%C3%BCcher#a');
    expect(locationOf('https://example.com/a%20b')).toBe('https://example.com/a%20b');
  });
});

const r301 = (from: string, to: string): RedirectRule => ({ from, to, status: 301 });
const r410 = (from: string): RedirectRule => ({ from, to: null, status: 410 });
const none = () => false;

/** The table after a plan, sorted by source. */
function table(plan: RedirectPlan<string>, sources: string[]): RedirectRule[] {
  return sources.flatMap((s) => (plan.get(s) ? [plan.get(s)!] : []));
}

describe('redirect plan', () => {
  it('collapses a new entry onto the target of the entry it leads to', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b')]);
    expect(plan.set(r301('/x', '/a'), 'manual', none)).toBeNull();
    expect(plan.get('/x')).toEqual(r301('/x', '/b'));
    expect(plan.changes()).toEqual({
      removed: [],
      written: [{ rule: r301('/x', '/b'), meta: 'manual' }],
      followed: [],
    });
  });

  it('lets entries that led to a new source follow it', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b'), r301('/c', '/b')]);
    expect(plan.set(r301('/b', '/d'), 'manual', none)).toBeNull();
    expect(table(plan, ['/a', '/b', '/c'])).toEqual([
      r301('/a', '/d'),
      r301('/b', '/d'),
      r301('/c', '/d'),
    ]);
    const changes = plan.changes();
    expect(changes.written.map((w) => w.rule.from)).toEqual(['/b']);
    expect(changes.followed).toEqual([r301('/a', '/d'), r301('/c', '/d')]);
  });

  it('refuses loops and targets that are gone', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b'), r410('/gone')]);
    expect(plan.set(r301('/a', '/a'), 'manual', none)).toBe('loop');
    expect(plan.set(r301('/b', '/a'), 'manual', none)).toBe('loop');
    expect(plan.set(r301('/x', '/gone'), 'manual', none)).toBe('target_gone');
    // Targets with a query or on another site never chain, so they are no loop.
    expect(plan.set(r301('/b', '/a?from=b'), 'manual', none)).toBeNull();
    expect(plan.set(r301('/gone', 'https://example.com/gone'), 'manual', none)).toBeNull();
  });

  it('changes the target of an entry in place, and lets an entry point at its own old target', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b')]);
    expect(plan.set(r301('/a', '/c'), 'manual', none)).toBeNull();
    expect(plan.get('/a')).toEqual(r301('/a', '/c'));
    expect(plan.changes().written).toEqual([{ rule: r301('/a', '/c'), meta: 'manual' }]);
  });

  it('refuses entries at published addresses (content first)', () => {
    const plan = new RedirectPlan<string>([]);
    const live = (path: string) => path === '/about';
    expect(plan.set(r301('/about', '/team'), 'manual', live)).toBe('from_live');
    expect(plan.set(r410('/about'), 'manual', live)).toBe('from_live');
    expect(plan.changes()).toEqual({ removed: [], written: [], followed: [] });
  });

  it('makes the followers of a 410 gone too', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b'), r301('/c', '/b?x=1')]);
    expect(plan.set({ from: '/b', to: '/ignored', status: 410 }, 'manual', none)).toBeNull();
    expect(table(plan, ['/a', '/b', '/c'])).toEqual([
      r410('/a'),
      r410('/b'),
      // A target with a query is not the path `/b`.
      r301('/c', '/b?x=1'),
    ]);
  });

  it('moves an address: a 301 from the old one, followers, and the new one claimed', () => {
    const plan = new RedirectPlan<string>([r301('/older', '/old'), r410('/new')]);
    expect(plan.move('/old', '/new', 'slug', false)).toBe(true);
    expect(table(plan, ['/older', '/old', '/new'])).toEqual([
      r301('/older', '/new'),
      r301('/old', '/new'),
    ]);
    expect(plan.changes()).toEqual({
      removed: ['/new'],
      written: [{ rule: r301('/old', '/new'), meta: 'slug' }],
      followed: [r301('/older', '/new')],
    });
  });

  it('moves back and forth without a loop', () => {
    const plan = new RedirectPlan<string>([]);
    plan.move('/a', '/b', 'slug', false);
    plan.move('/b', '/a', 'slug', false);
    expect(table(plan, ['/a', '/b'])).toEqual([r301('/b', '/a')]);
    expect(plan.changes()).toEqual({
      removed: [],
      written: [{ rule: r301('/b', '/a'), meta: 'slug' }],
      followed: [],
    });
  });

  it('writes no 301 from an address another item took in the same change', () => {
    const plan = new RedirectPlan<string>([r301('/b', '/x')]);
    expect(plan.move('/a', '/b', 'routes', true)).toBe(true);
    expect(plan.get('/a')).toBeUndefined();
    expect(plan.changes()).toEqual({ removed: ['/b'], written: [], followed: [] });
  });

  it('marks deleted addresses gone, keeping entries and live addresses', () => {
    const plan = new RedirectPlan<string>([r301('/old', '/post'), r301('/kept', '/elsewhere')]);
    plan.gone('/post', 'delete', false);
    plan.gone('/kept', 'delete', false);
    plan.gone('/taken', 'delete', true);
    expect(table(plan, ['/old', '/post', '/kept', '/taken'])).toEqual([
      r410('/old'),
      r410('/post'),
      r301('/kept', '/elsewhere'),
    ]);
    expect(plan.changes()).toEqual({
      removed: [],
      written: [{ rule: r410('/post'), meta: 'delete' }],
      followed: [r410('/old')],
    });
  });

  it('reports only real changes', () => {
    const plan = new RedirectPlan<string>([r301('/a', '/b'), r301('/b2', '/c')]);
    expect(plan.remove('/missing')).toBe(false);
    expect(plan.remove('/a')).toBe(true);
    // Saving an entry unchanged still writes it (its source and content may change); a removed
    // entry added again is a write, not a removal.
    plan.set(r301('/b2', '/c'), 'manual', none);
    plan.set(r301('/a', '/b'), 'manual', none);
    plan.remove('/a');
    plan.set(r301('/a', '/b'), 'import', none);
    expect(plan.changes()).toEqual({
      removed: [],
      written: [
        { rule: r301('/a', '/b'), meta: 'import' },
        { rule: r301('/b2', '/c'), meta: 'manual' },
      ],
      followed: [],
    });
  });
});

describe('CSV reader', () => {
  it('reads fields, quotes and line ends', () => {
    expect(parseCsv('from,to,status\r\n/a,/b,301\n"/c,d","say ""hi""",410\r/e,,410\n')).toEqual([
      { line: 1, cells: ['from', 'to', 'status'] },
      { line: 2, cells: ['/a', '/b', '301'] },
      { line: 3, cells: ['/c,d', 'say "hi"', '410'] },
      { line: 4, cells: ['/e', '', '410'] },
    ]);
  });

  it('counts lines inside quoted fields', () => {
    expect(parseCsv('"a\nb",c\nd,e')).toEqual([
      { line: 1, cells: ['a\nb', 'c'] },
      { line: 3, cells: ['d', 'e'] },
    ]);
  });

  it('keeps empty lines as one empty cell and ends without a trailing record', () => {
    expect(parseCsv('a\n\nb\n')).toEqual([
      { line: 1, cells: ['a'] },
      { line: 2, cells: [''] },
      { line: 3, cells: ['b'] },
    ]);
    expect(parseCsv('')).toEqual([]);
    expect(parseCsv('a,')).toEqual([{ line: 1, cells: ['a', ''] }]);
  });

  it('marks records whose quotes are not in order, and reads on after them', () => {
    expect(parseCsv('/a,"/b"c,301\n/d,/e,301')).toEqual([
      { line: 1, cells: ['/a', '/bc', '301'], malformed: true },
      { line: 2, cells: ['/d', '/e', '301'] },
    ]);
    expect(parseCsv('a\n"b\nc')).toEqual([
      { line: 1, cells: ['a'] },
      { line: 2, cells: ['b\nc'], malformed: true },
    ]);
    expect(parseCsv('"')).toEqual([{ line: 1, cells: [''], malformed: true }]);
    expect(parseCsv('"a""')).toEqual([{ line: 1, cells: ['a"'], malformed: true }]);
    // Empty quotes and spaces after the closing quote are fine.
    expect(parseCsv('"","b" \t,c')).toEqual([{ line: 1, cells: ['', 'b \t', 'c'] }]);
    expect(parseCsv('"" x')).toEqual([{ line: 1, cells: [' x'], malformed: true }]);
    expect(parseCsv('"a""b"')).toEqual([{ line: 1, cells: ['a"b'] }]);
  });
});

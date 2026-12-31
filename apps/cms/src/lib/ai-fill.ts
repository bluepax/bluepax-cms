// AI translation of names and short descriptions that take effect when saved (docs/spec/README.md
// chapter 14, "名称的翻译"; docs/adr/0080): what the browser and the server share. The model's
// translations are put into the inputs of a form and nothing is saved; a person checks them and
// saves. Pure, so the planning of a run can be tested without a page.
import { hasWords } from './ai-translation.ts';

/** The forms that can be filled; each stands for the permission that saves it. */
export const AI_FILL_KINDS = [
  'post_term',
  'author',
  'catalog_category',
  'catalog_dictionary',
  'catalog_item',
  'regions',
  'site',
  'inquiries',
  'seo',
  'media',
] as const;
export type AiFillKind = (typeof AI_FILL_KINDS)[number];

export const isFillKind = (value: unknown): value is AiFillKind =>
  AI_FILL_KINDS.includes(value as AiFillKind);

export const AI_FILL_LIMITS = {
  /** Fields one call of the model carries. */
  fields: 60,
  /** Characters of source text one call carries. */
  chars: 6_000,
  /** Characters a single field may have, whatever the input says. */
  fieldLength: 5_000,
  /** How long one call may take, in milliseconds. */
  callTimeoutMs: 60_000,
} as const;

/** One text to translate, with what its input takes. */
export interface FillField {
  text: string;
  /** Characters the input takes; 0 for no limit of its own. */
  max: number;
  /** A textarea: line breaks are kept. */
  lines: boolean;
}

export interface FillRequest {
  kind: AiFillKind;
  from: string;
  to: string;
  fields: FillField[];
}

/** An input to fill, as the page found it. */
export interface FillTarget<E> {
  element: E;
  /** The language the input is written in. */
  to: string;
  source: string;
  max: number;
  lines: boolean;
}

export interface FillPlan<E> {
  /** Copied as they are: nothing in them to translate ("24/7"). */
  copies: FillTarget<E>[];
  /** Per target language, the calls to make; each within the limits of one call. */
  calls: { to: string; batches: FillTarget<E>[][] }[];
}

/**
 * What a click does with the inputs found: sources without words are copied, the rest is sent
 * language by language, in batches that fit one call. A source longer than a call carries is
 * left out — no name or short description is.
 */
export function planFill<E>(targets: readonly FillTarget<E>[]): FillPlan<E> {
  const copies: FillTarget<E>[] = [];
  const byLanguage = new Map<string, FillTarget<E>[]>();
  for (const target of targets) {
    const source = target.source.trim();
    if (source === '' || source.length > AI_FILL_LIMITS.fieldLength) continue;
    if (!hasWords(source)) {
      copies.push(target);
      continue;
    }
    const list = byLanguage.get(target.to) ?? [];
    list.push(target);
    byLanguage.set(target.to, list);
  }
  const calls = [...byLanguage].map(([to, list]) => {
    const batches: FillTarget<E>[][] = [];
    let current: FillTarget<E>[] = [];
    let size = 0;
    for (const target of list) {
      const length = target.source.trim().length;
      if (
        current.length > 0 &&
        (current.length >= AI_FILL_LIMITS.fields || size + length > AI_FILL_LIMITS.chars)
      ) {
        batches.push(current);
        current = [];
        size = 0;
      }
      current.push(target);
      size += length;
    }
    if (current.length > 0) batches.push(current);
    return { to, batches };
  });
  return { copies, calls };
}

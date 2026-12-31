// "Translate with AI" of names (chapter 14, "名称的翻译"; docs/adr/0080): what a click sends.
import { describe, expect, it } from 'vitest';
import { AI_FILL_KINDS, AI_FILL_LIMITS, isFillKind, planFill, type FillTarget } from './ai-fill.ts';

const target = (to: string, source: string, element = `${to}:${source}`): FillTarget<string> => ({
  element,
  to,
  source,
  max: 200,
  lines: false,
});

describe('planFill', () => {
  it('sends the texts language by language and leaves out empty sources', () => {
    const plan = planFill([
      target('de', 'Pumps'),
      target('fr', 'Pumps'),
      target('de', 'Valves'),
      target('fr', '   '),
      target('de', ''),
    ]);
    expect(plan.copies).toEqual([]);
    expect(plan.calls.map((c) => [c.to, c.batches.map((b) => b.map((t) => t.source))])).toEqual([
      ['de', [['Pumps', 'Valves']]],
      ['fr', [['Pumps']]],
    ]);
  });

  it('copies what has no words instead of sending it', () => {
    const plan = planFill([target('de', '24/7'), target('de', ' 50 '), target('de', 'Open 24/7')]);
    expect(plan.copies.map((t) => t.source)).toEqual(['24/7', ' 50 ']);
    expect(plan.calls).toHaveLength(1);
    expect(plan.calls[0]!.batches).toEqual([[target('de', 'Open 24/7')]]);
  });

  it('splits a language into calls by the number of fields', () => {
    const many = Array.from({ length: AI_FILL_LIMITS.fields + 5 }, (_, i) =>
      target('de', `Name ${i}`),
    );
    const { calls } = planFill(many);
    expect(calls[0]!.batches.map((b) => b.length)).toEqual([AI_FILL_LIMITS.fields, 5]);
  });

  it('splits a language into calls by the amount of text, and never sends a text too long', () => {
    const long = 'word '.repeat(500).trim();
    const { calls } = planFill([
      target('de', long, 'a'),
      target('de', long, 'b'),
      target('de', long, 'c'),
      target('de', 'x'.repeat(AI_FILL_LIMITS.fieldLength + 1), 'd'),
    ]);
    expect(calls[0]!.batches.map((b) => b.map((t) => t.element))).toEqual([['a', 'b'], ['c']]);
    for (const batch of calls[0]!.batches) {
      const size = batch.reduce((sum, t) => sum + t.source.trim().length, 0);
      expect(size).toBeLessThanOrEqual(AI_FILL_LIMITS.chars);
    }
  });

  it('has nothing to do without targets', () => {
    expect(planFill([])).toEqual({ copies: [], calls: [] });
  });
});

describe('isFillKind', () => {
  it('knows the forms and nothing else', () => {
    for (const kind of AI_FILL_KINDS) expect(isFillKind(kind)).toBe(true);
    expect(isFillKind('post')).toBe(false);
    expect(isFillKind(undefined)).toBe(false);
  });
});

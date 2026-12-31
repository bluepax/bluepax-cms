// Topics handed over by the dashboards (chapter 14, "看板联动"; docs/adr/0079): how a keyword
// or question is cleaned on its way through an address, what two of them are compared by, and
// which questions count as not mentioned.
import { describe, expect, it } from 'vitest';
import en from '../../messages/en.json' with { type: 'json' };
import zh from '../../messages/zh.json' with { type: 'json' };
import { AI_BRIEF_LIMITS, handedTopic, topicHandoverLink, topicKey } from './ai.ts';
import { isUnmentioned } from './insights.ts';

describe('a handed-over topic', () => {
  it('is one line without control characters, no longer than a topic', () => {
    expect(handedTopic('  pump   sizing\r\n guide\t ')).toBe('pump sizing guide');
    expect(handedTopic('a\u0000b\u0007c\u2028d\u009fe')).toBe('a b c d e');
    expect(handedTopic('')).toBe('');
    expect(handedTopic('\u0000\n')).toBe('');
    expect(handedTopic('x'.repeat(400))).toHaveLength(AI_BRIEF_LIMITS.topicLength);
    // Cut at the limit, never ending in a space.
    expect(handedTopic(`${'x'.repeat(299)} tail`)).toBe('x'.repeat(299));
    // Markup stays text: it is shown escaped and never read as HTML.
    expect(handedTopic('<script>alert(1)</script>')).toBe('<script>alert(1)</script>');
    expect(handedTopic('离心泵 怎么选型？')).toBe('离心泵 怎么选型？');
  });

  it('is the same topic in any case and spacing', () => {
    expect(topicKey(' Pump  Sizing ')).toBe(topicKey('pump sizing'));
    expect(topicKey('Which pump is best?')).not.toBe(topicKey('Which pump is best'));
  });

  it('leads to the new-topic form with the text and its source, safely encoded', () => {
    const link = topicHandoverLink('opportunity', 'pump & valve #1 "sizing"?');
    expect(link.startsWith('/ai/writing?')).toBe(true);
    expect(link.endsWith('#new')).toBe(true);
    const url = new URL(link, 'http://cms.test');
    expect(url.pathname).toBe('/ai/writing');
    expect(url.searchParams.get('from')).toBe('opportunity');
    expect(url.searchParams.get('topic')).toBe('pump & valve #1 "sizing"?');
    expect([...url.searchParams.keys()]).toEqual(['from', 'topic']);
    const question = new URL(topicHandoverLink('question', '谁家的泵好？'), 'http://cms.test');
    expect(question.searchParams.get('from')).toBe('question');
    expect(question.searchParams.get('topic')).toBe('谁家的泵好？');
  });

  it('has its words in both languages', () => {
    for (const key of [
      'ai_writing_from_keywords',
      'insights_topic_column',
      'insights_topic_turn',
      'insights_topic_turn_named',
      'insights_topic_existing',
      'insights_topic_unmentioned',
    ]) {
      expect((en as Record<string, string>)[key], key).toBeTruthy();
      expect((zh as Record<string, string>)[key], key).toBeTruthy();
    }
  });
});

describe('a question that is not mentioned', () => {
  const answer = (mentioned: boolean, cited: boolean, error: string | null = null) => ({
    error,
    mentioned,
    cited,
  });

  it('has at least one answer that neither names the brand nor cites the site', () => {
    expect(isUnmentioned([answer(false, false)])).toBe(true);
    expect(isUnmentioned([answer(true, true), answer(false, false)])).toBe(true);
  });

  it('is not one that every answer mentions or cites, that failed, or that was never asked', () => {
    expect(isUnmentioned([])).toBe(false);
    expect(isUnmentioned([answer(true, false), answer(false, true), answer(true, true)])).toBe(
      false,
    );
    expect(isUnmentioned([answer(false, false, 'rate_limited')])).toBe(false);
    expect(isUnmentioned([answer(true, false), answer(false, false, 'unavailable')])).toBe(false);
  });
});

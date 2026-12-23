// The panels of the dashboards (chapter 14, "看板"; docs/adr/0055): the ten of the table, in
// its order, each with its texts in both languages — and which of them are still placeholders.
// 1.1 is done when the last list below is empty (docs/acceptance/1.1.md).
import { describe, expect, it } from 'vitest';
import en from '../../messages/en.json' with { type: 'json' };
import zh from '../../messages/zh.json' with { type: 'json' };
import {
  CONTENT_AUDIT_CATEGORIES,
  CONTENT_CATEGORIES,
  CONTENT_READINESS_CATEGORIES,
  INSIGHTS_PANELS,
  panelsOf,
} from './insights.ts';

describe('insights panels', () => {
  it('are the ten of the specification, six for SEO and four for GEO', () => {
    expect(panelsOf('seo').map((panel) => panel.key)).toEqual([
      'search-performance',
      'opportunities',
      'indexing',
      'traffic',
      'content-audit',
      'technical-health',
    ]);
    expect(panelsOf('geo').map((panel) => panel.key)).toEqual([
      'ai-crawlers',
      'ai-referrals',
      'citations',
      'content-readiness',
    ]);
    expect(new Set(INSIGHTS_PANELS.map((panel) => panel.key)).size).toBe(10);
  });

  it('have a name, a description and a source in both languages', () => {
    for (const panel of INSIGHTS_PANELS) {
      for (const kind of ['title', 'about', 'source']) {
        const key = `insights_panel_${panel.key.replaceAll('-', '_')}_${kind}`;
        expect((zh as Record<string, string>)[key], `zh ${key}`).toBeTruthy();
        expect((en as Record<string, string>)[key], `en ${key}`).toBeTruthy();
      }
    }
  });

  // Each later 1.1 feature takes its panels off this list when it builds them.
  it('still wait for their feature, all but the local ones', () => {
    expect(INSIGHTS_PANELS.filter((panel) => !panel.ready).map((panel) => panel.key)).toEqual([
      'search-performance',
      'opportunities',
      'indexing',
      'traffic',
      'ai-crawlers',
      'ai-referrals',
      'citations',
    ]);
  });

  it('name every kind of content problem in both languages', () => {
    expect(CONTENT_AUDIT_CATEGORIES).toHaveLength(9);
    expect(CONTENT_READINESS_CATEGORIES).toHaveLength(4);
    expect(new Set(CONTENT_CATEGORIES).size).toBe(13);
    for (const category of CONTENT_CATEGORIES) {
      for (const kind of ['title', 'about']) {
        const key = `insights_issue_${category.replaceAll('-', '_')}_${kind}`;
        expect((zh as Record<string, string>)[key], `zh ${key}`).toBeTruthy();
        expect((en as Record<string, string>)[key], `en ${key}`).toBeTruthy();
      }
    }
  });
});

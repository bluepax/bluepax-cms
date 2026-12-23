// The panels of the insights dashboards (docs/spec/README.md chapter 14, the table under
// "看板"; docs/adr/0055): which exist, on which tab, in the table's order. 1.1 is built in
// steps; a panel whose step has not landed shows "in the making" in its place, so the layout
// is complete from the first step on. Set `ready` when the panel is built; the 1.1 acceptance
// checks that none is left (insights.test.ts lists the ones still waiting).
export const INSIGHTS_GROUPS = ['seo', 'geo'] as const;
export type InsightsGroup = (typeof INSIGHTS_GROUPS)[number];

export interface InsightsPanel {
  key: string;
  group: InsightsGroup;
  /** Whether this version shows it; the others are placeholders. */
  ready: boolean;
}

export const INSIGHTS_PANELS = [
  { key: 'search-performance', group: 'seo', ready: false },
  { key: 'opportunities', group: 'seo', ready: false },
  { key: 'indexing', group: 'seo', ready: false },
  { key: 'traffic', group: 'seo', ready: false },
  { key: 'content-audit', group: 'seo', ready: true },
  { key: 'technical-health', group: 'seo', ready: true },
  { key: 'ai-crawlers', group: 'geo', ready: false },
  { key: 'ai-referrals', group: 'geo', ready: false },
  { key: 'citations', group: 'geo', ready: false },
  { key: 'content-readiness', group: 'geo', ready: true },
] as const satisfies readonly InsightsPanel[];

export type InsightsPanelKey = (typeof INSIGHTS_PANELS)[number]['key'];

export function panelsOf(group: InsightsGroup): InsightsPanel[] {
  return INSIGHTS_PANELS.filter((panel) => panel.group === group);
}

/**
 * What the content scan looks for (chapter 14, "内容体检" and "内容就绪度"; docs/adr/0056), in
 * the order the panels list them. Every problem belongs to one language version of a page, a
 * post or a catalog item that is live.
 */
export const CONTENT_AUDIT_CATEGORIES = [
  'missing-translation',
  'missing-meta',
  'long-title',
  'duplicate-title',
  'missing-alt',
  'thin-content',
  'no-internal-links',
  'broken-links',
  'redirected-links',
] as const;
export const CONTENT_READINESS_CATEGORIES = [
  'no-summary',
  'incomplete-schema',
  'stale',
  'no-specs',
] as const;
export const CONTENT_CATEGORIES = [
  ...CONTENT_AUDIT_CATEGORIES,
  ...CONTENT_READINESS_CATEGORIES,
] as const;
export type ContentCategory = (typeof CONTENT_CATEGORIES)[number];

/** Categories that only exist while the catalog module is on. */
export const CATALOG_ONLY_CATEGORIES: readonly ContentCategory[] = ['no-specs'];

/** The limits the scan judges by; the pages name them in their explanations. */
export const CONTENT_LIMITS = {
  /** Width of a search title: a CJK or full-width character counts 2. */
  titleWidth: 60,
  /** A post's body: words, or characters of scripts written without spaces. */
  postWords: 300,
  postCharacters: 500,
  /** A catalog item's description. */
  itemWords: 50,
  itemCharacters: 100,
  /** Days without a change after which content counts as not updated. */
  staleDays: 365,
  /** Problems of a category a page lists. */
  listed: 50,
  /** Links or images named in one problem. */
  named: 10,
  /** Days the scans are kept. */
  keepDays: 90,
} as const;

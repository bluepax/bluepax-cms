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
  { key: 'content-audit', group: 'seo', ready: false },
  { key: 'technical-health', group: 'seo', ready: true },
  { key: 'ai-crawlers', group: 'geo', ready: false },
  { key: 'ai-referrals', group: 'geo', ready: false },
  { key: 'citations', group: 'geo', ready: false },
  { key: 'content-readiness', group: 'geo', ready: false },
] as const satisfies readonly InsightsPanel[];

export type InsightsPanelKey = (typeof INSIGHTS_PANELS)[number]['key'];

export function panelsOf(group: InsightsGroup): InsightsPanel[] {
  return INSIGHTS_PANELS.filter((panel) => panel.group === group);
}

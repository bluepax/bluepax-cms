// The three cards the dashboards put on the admin home (docs/spec/README.md chapter 5,
// "仪表盘"; chapter 14, "仪表盘上的看板卡片"; docs/adr/0061): a summary of the search
// performance, of the conversions, and the popular posts. They read the local tables only, for
// the range the dashboards open with, through the functions next to the panels' own — so a
// card's numbers are its panel's. A fixed number of statements, whatever the data.
import type { Database } from '@bluepax/db';
import { DEFAULT_INSIGHTS_RANGE, type InsightsRange } from '@bluepax/presets';
import { ga4Summary, type Ga4Standing, type PopularPost } from './ga4-report.ts';
import { searchSummary, type GscStanding, type SearchMetrics } from './gsc-report.ts';

/** The range of the cards: the one the dashboards open with, so a card's link shows its numbers. */
export const CARD_DAYS: InsightsRange = DEFAULT_INSIGHTS_RANGE;
/** Key events listed on the conversion card. */
export const CARD_EVENTS = 3;
/** Posts listed on the popular posts card. */
export const CARD_POSTS = 5;

/** Where each card's panel is. */
export const CARD_PANELS = {
  search: '/insights#panel-search-performance',
  traffic: '/insights#panel-traffic',
} as const;

export interface SearchCard {
  standing: GscStanding;
  /** Some day of the range has data; without it the card explains instead of showing zeros. */
  hasData: boolean;
  /** The dashboards' default country the numbers are for, or empty for all countries. */
  country: string;
  totals: SearchMetrics;
  href: string;
}

export interface ConversionCard {
  standing: Ga4Standing;
  hasData: boolean;
  keyEvents: number;
  sessions: number;
  events: { event: string; keyEvents: number }[];
  href: string;
}

export interface PopularCard {
  standing: Ga4Standing;
  hasData: boolean;
  posts: PopularPost[];
  href: string;
}

export interface InsightsCards {
  /** Days counted, today included. */
  days: number;
  /** The dashboards' settings, for those who may open them. */
  settings: string | null;
  search: SearchCard;
  conversions: ConversionCard;
  popular: PopularCard;
}

export interface InsightsCardsInput {
  /** The dashboards' default country (`insights.defaultCountry`); empty: all countries. */
  country: string;
  /** The account may manage the dashboards' settings (`insights.manage`). */
  manage: boolean;
  now?: Date;
}

export async function insightsCards(
  db: Database,
  input: InsightsCardsInput,
): Promise<InsightsCards> {
  const [search, ga4] = await Promise.all([
    searchSummary(db, { days: CARD_DAYS, country: input.country, now: input.now }),
    ga4Summary(db, { days: CARD_DAYS, events: CARD_EVENTS, posts: CARD_POSTS, now: input.now }),
  ]);
  return {
    days: CARD_DAYS,
    settings: input.manage ? '/insights/settings' : null,
    search: { ...search, href: CARD_PANELS.search },
    conversions: {
      standing: ga4.standing,
      hasData: ga4.hasData,
      keyEvents: ga4.keyEvents,
      sessions: ga4.sessions,
      events: ga4.events,
      href: CARD_PANELS.traffic,
    },
    popular: {
      standing: ga4.standing,
      hasData: ga4.hasData,
      posts: ga4.posts,
      href: CARD_PANELS.traffic,
    },
  };
}

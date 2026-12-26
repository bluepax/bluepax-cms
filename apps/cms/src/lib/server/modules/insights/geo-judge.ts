// What citation monitoring records of an answer (docs/spec/README.md chapter 14; docs/adr/0060):
// whether it mentions the brand, which competitors it mentions, and whether one of the links
// it cites belongs to the site. Pure functions; the verdicts are stored when the answer
// arrives and are not judged again later.
import type { schema } from '@bluepax/db';
import { GEO_LIMITS } from '#lib/insights.ts';
import type { GeoLink } from './geo-engines.ts';

type GeoCitation = schema.GeoCitation;

const normal = (value: string) => value.normalize('NFKC').toLowerCase();

/**
 * A letter or digit of a script that puts spaces between words. Chinese, Japanese, Korean and
 * the like do not, so a term in them, or next to them, is found by inclusion.
 */
const SPACED =
  '(?:(?![\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}])[\\p{L}\\p{N}])';
const spaced = new RegExp(`^${SPACED}$`, 'u');

function pattern(term: string): RegExp | null {
  const wanted = normal(term).trim();
  if (wanted === '') return null;
  const characters = [...wanted];
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // A whole word at each end that is a letter or digit of a spaced script: "Acme" is not
  // found in "Acmeology", but it is in "Acme的产品".
  const before = spaced.test(characters[0]!) ? `(?<!${SPACED})` : '';
  const after = spaced.test(characters.at(-1)!) ? `(?!${SPACED})` : '';
  return new RegExp(`${before}${escaped}${after}`, 'u');
}

/** The terms the text mentions, as they are written in the list, each once. */
export function mentionedTerms(text: string, terms: readonly string[]): string[] {
  const body = normal(text);
  return terms.filter((term) => pattern(term)?.test(body) ?? false);
}

/** The host name of an address without a leading `www.`, in lower case; null if it has none. */
export function bareHost(address: string): string | null {
  try {
    const host = new URL(address).hostname.toLowerCase().replace(/\.$/, '');
    return host === '' ? null : host.replace(/^www\./, '');
  } catch {
    return null;
  }
}

const GROUNDING_REDIRECT_HOST = 'vertexaisearch.cloud.google.com';
const GROUNDING_REDIRECT_PATH = '/grounding-api-redirect/';
const HOST_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * The host a cited link stands for. Gemini names its sources by redirect links of Google's
 * (`vertexaisearch.cloud.google.com/grounding-api-redirect/…`) and puts the source's host name
 * in the title: for those the title is the host, otherwise every Gemini citation would count
 * for Google and none for the site. A redirect link whose title is not a host name keeps
 * Google's host.
 */
export function sourceHost(link: GeoLink): string | null {
  const host = bareHost(link.url);
  if (host !== GROUNDING_REDIRECT_HOST) return host;
  try {
    if (!new URL(link.url).pathname.startsWith(GROUNDING_REDIRECT_PATH)) return host;
  } catch {
    return host;
  }
  const named = link.title.trim().toLowerCase().replace(/\.$/, '');
  return HOST_NAME.test(named) ? named.replace(/^www\./, '') : host;
}

/** Whether a host is the site's own or a subdomain of it. */
export const underSite = (host: string, site: string) => host === site || host.endsWith(`.${site}`);

/** The links as they are stored: with their host, at most 50. */
export function storedCitations(links: readonly GeoLink[]): GeoCitation[] {
  const seen = new Set<string>();
  return links
    .flatMap((one) => {
      // Only web addresses, each once: the pages link them.
      if (!/^https?:\/\//i.test(one.url) || seen.has(one.url)) return [];
      seen.add(one.url);
      const host = sourceHost(one);
      return host === null ? [] : [{ url: one.url, title: one.title, host }];
    })
    .slice(0, GEO_LIMITS.citations);
}

export interface Verdict {
  mentioned: boolean;
  cited: boolean;
  competitors: string[];
  citations: GeoCitation[];
}

export interface JudgeInput {
  brandTerms: readonly string[];
  competitors: readonly string[];
  /** The frontend base URL; without one no link counts as the site's. */
  siteUrl: string | null | undefined;
}

export function judgeAnswer(text: string, links: readonly GeoLink[], input: JudgeInput): Verdict {
  const citations = storedCitations(links);
  const site = input.siteUrl ? bareHost(input.siteUrl) : null;
  return {
    mentioned: mentionedTerms(text, input.brandTerms).length > 0,
    cited: site !== null && citations.some((citation) => underSite(citation.host, site)),
    competitors: mentionedTerms(text, input.competitors),
    citations,
  };
}

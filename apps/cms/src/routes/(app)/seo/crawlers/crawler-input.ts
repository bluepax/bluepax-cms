import { field } from '#lib/server/guard.ts';
import type { CrawlerInput } from '#lib/server/modules/seo/crawlers.ts';
import { checked, lines } from '#lib/server/modules/site/forms.ts';

/** The fields of the crawler form, as the service takes them. */
export function crawlerInput(form: FormData): CrawlerInput {
  return {
    token: field(form, 'token'),
    operator: field(form, 'operator'),
    uaMatch: field(form, 'uaMatch'),
    verifyMethod: field(form, 'verifyMethod') as CrawlerInput['verifyMethod'],
    verifySource: field(form, 'verifySource'),
    verifyDomains: lines(form, 'verifyDomains'),
    blocked: checked(form, 'blocked'),
    tracked: checked(form, 'tracked'),
  };
}

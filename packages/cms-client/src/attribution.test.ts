// What a frontend remembers of a visit for the inquiry form (chapter 11, "归因字段"; docs/adr/0045).
import { describe, expect, it } from 'vitest';
import { readAttribution, updateAttribution, writeAttribution } from './attribution.ts';
import { inquiryAttributionSchema } from './inquiry-contract.ts';

const SITE = 'https://www.example.com';
const first = (path: string, referrer?: string) =>
  updateAttribution(null, { url: `${SITE}${path}`, referrer })!;

describe('updateAttribution', () => {
  it('notes the landing page, campaign, clicks and the referrer’s host of a first view', () => {
    expect(
      first(
        '/en/pumps?utm_source=news&utm_campaign=spring&gclid=abc&x=1#top',
        'https://search.example/results?q=private',
      ),
    ).toEqual({
      landingUrl: `${SITE}/en/pumps?utm_source=news&utm_campaign=spring&gclid=abc&x=1`,
      referrerDomain: 'search.example',
      utm: { source: 'news', campaign: 'spring' },
      clickIds: { gclid: 'abc' },
    });
    expect(first('/en')).toEqual({ landingUrl: `${SITE}/en` });
    expect(first('/en', `${SITE}/zh`)).toEqual({ landingUrl: `${SITE}/en` });
    expect(first('/en', 'android-app://com.example')).toEqual({ landingUrl: `${SITE}/en` });
  });

  it('keeps the first campaign and takes the latest clicks', () => {
    const start = first('/en', 'https://a.example/');
    const next = (path: string, previous = start) =>
      updateAttribution(previous, { url: `${SITE}${path}`, referrer: 'https://b.example/' })!;
    // Nothing to store again.
    expect(next('/en/about')).toBe(start);

    const campaign = next('/en?utm_source=one&gclid=1');
    expect(campaign).toEqual({ ...start, utm: { source: 'one' }, clickIds: { gclid: '1' } });
    expect(next('/en?utm_source=two', campaign)).toBe(campaign);
    expect(next('/en?gclid=1', campaign)).toBe(campaign);
    expect(next('/en?fbclid=2', campaign)).toEqual({ ...campaign, clickIds: { fbclid: '2' } });
  });

  it('leaves the state alone for addresses that are none', () => {
    expect(updateAttribution(null, { url: 'nonsense' })).toBeNull();
    const start = first('/en');
    expect(updateAttribution(start, { url: 'file:///x?gclid=1' })).toBe(start);
  });
});

describe('the cookie', () => {
  const cookieSafe = /^[A-Za-z0-9%!'()*\-._~]+$/;

  it('comes back as it was, decoded or not', () => {
    const value = first('/en?utm_source=春季&gclid=a%22;b', 'https://a.example');
    const text = writeAttribution(value);
    expect(text).toMatch(cookieSafe);
    expect(readAttribution(text)).toEqual(value);
    expect(readAttribution(decodeURIComponent(text))).toEqual(value);
    expect(inquiryAttributionSchema.parse(value).utm).toEqual({ source: '春季' });
  });

  it('always fits, whatever the address had', () => {
    const long = encodeURIComponent('长'.repeat(900));
    const names = ['source', 'medium', 'campaign', 'term', 'content'].map((n) => `utm_${n}`);
    const query = [...names, 'gclid', 'gbraid', 'wbraid', 'fbclid', 'ttclid', 'msclkid']
      .map((name) => `${name}=${long}`)
      .join('&');
    const value = first(`/en?${query}`, 'https://a.example');
    expect(value.landingUrl).toBe(`${SITE}/en`);
    const text = writeAttribution(value);
    expect(text.length).toBeLessThanOrEqual(3800);
    // Click IDs like these are made up and fill the cookie by themselves.
    expect(readAttribution(text)).toEqual({
      referrerDomain: 'a.example',
      utm: {
        source: '长'.repeat(20),
        medium: '长'.repeat(20),
        campaign: '长'.repeat(20),
      },
    });
  });

  it('keeps the click IDs and the referrer when long campaign texts do not fit', () => {
    const clickIds = { gclid: 'g'.repeat(100), fbclid: 'f'.repeat(200) };
    const utm = Object.fromEntries(
      ['source', 'medium', 'campaign', 'term', 'content'].map((name) => [name, '春'.repeat(100)]),
    );
    const value = { landingUrl: `${SITE}/en`, referrerDomain: 'a.example', utm, clickIds };
    const text = writeAttribution(value);
    expect(text.length).toBeLessThanOrEqual(3800);
    expect(readAttribution(text)).toEqual({
      referrerDomain: 'a.example',
      clickIds,
      utm: Object.fromEntries(Object.keys(utm).map((name) => [name, '春'.repeat(50)])),
    });
    // Nothing is lost when only the landing page is too much.
    const landing = { ...value, utm: { source: 'x' }, landingUrl: `${SITE}/${'%'.repeat(1200)}` };
    expect(readAttribution(writeAttribution(landing))).toEqual({
      referrerDomain: 'a.example',
      clickIds,
      utm: { source: 'x' },
    });
  });

  it('never cuts a character in two', () => {
    const value = first(`/en?utm_source=${encodeURIComponent(`${'x'.repeat(99)}😀`)}`);
    expect(value.utm!.source).toBe('x'.repeat(99));
    expect(
      inquiryAttributionSchema.parse({ utm: { source: `${'x'.repeat(299)}😀` } }).utm!.source,
    ).toBe('x'.repeat(299));
  });

  it('takes nothing but the known texts from a changed one', () => {
    for (const value of [null, '', 'x', '%', '[]', '1', 'null']) {
      expect(readAttribution(value)).toBeNull();
    }
    expect(
      readAttribution(
        JSON.stringify({
          landingUrl: 5,
          referrerDomain: ' a.example ',
          utm: { source: ['x'], medium: 'mail', other: 'y' },
          clickIds: 'no',
          __proto__: { a: 1 },
        }),
      ),
    ).toEqual({ referrerDomain: 'a.example', utm: { medium: 'mail' } });
  });
});

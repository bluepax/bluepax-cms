import { describe, expect, it, vi } from 'vitest';
import { formatDate, mailtoHref } from './ui.ts';

const pageData = vi.hoisted(() => ({ timeZone: undefined as string | undefined }));
vi.mock('$app/state', () => ({ page: { data: pageData } }));

describe('formatDate', () => {
  it("shows a time in the account's time zone from the admin layout's page data", () => {
    const midnight = '2026-01-01T00:00:00Z';
    pageData.timeZone = 'Asia/Tokyo';
    expect(formatDate(midnight)).toMatch(/1\/1\/2026, 9:00:00/);
    pageData.timeZone = 'America/New_York';
    expect(formatDate(midnight)).toMatch(/12\/31\/2025, 7:00:00/);
    // Outside the admin layout there is no zone in the page data: the runtime's own.
    pageData.timeZone = undefined;
    expect(formatDate(midnight)).toBe(new Date(midnight).toLocaleString('en'));
  });
});

describe('mailtoHref', () => {
  it('lets an address add no recipients or texts to the mail', () => {
    expect(mailtoHref('ada@example.com')).toBe('mailto:ada@example.com');
    const odd = mailtoHref('a?bcc=x&body=%41#y@example.com');
    expect(odd).toBe('mailto:a%3Fbcc%3Dx%26body%3D%2541%23y@example.com');
    const { pathname, search, hash } = new URL(odd);
    expect([decodeURIComponent(pathname), search, hash]).toEqual([
      'a?bcc=x&body=%41#y@example.com',
      '',
      '',
    ]);
  });
});

import { describe, expect, it } from 'vitest';
import { mailtoHref } from './ui.ts';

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

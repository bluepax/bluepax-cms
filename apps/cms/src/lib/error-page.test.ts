import { describe, expect, it } from 'vitest';
import { errorKind, errorText } from './error-page.ts';
import { m } from './paraglide/messages.js';

describe('admin error pages', () => {
  it('tells 403, 404 and server errors apart', () => {
    expect(errorKind(403)).toBe('forbidden');
    expect(errorKind(404)).toBe('not_found');
    expect(errorKind(410)).toBe('not_found');
    expect([500, 502, 503].map(errorKind)).toEqual(['server', 'server', 'server']);
    expect([400, 405, 413].map(errorKind)).toEqual(['other', 'other', 'other']);
  });

  it('never shows the message of a server error', () => {
    const secret = 'relation "users" does not exist at /app/build/server/chunks/x.js:12';
    for (const status of [500, 503]) {
      const text = errorText(status, secret);
      expect(text).toEqual({
        title: m.error_page_server_title(),
        description: m.error_page_server_text(),
      });
      expect(JSON.stringify(text)).not.toContain('relation');
    }
  });

  it('says what a 403 and a 404 mean, whatever the thrown message', () => {
    expect(errorText(403, m.forbidden())).toEqual({
      title: m.error_page_forbidden_title(),
      description: m.error_page_forbidden_text(),
    });
    expect(errorText(404, 'Not Found: /nothing')).toEqual({
      title: m.error_page_not_found_title(),
      description: m.error_page_not_found_text(),
    });
  });

  it('shows the message of other client errors, which is meant for the user', () => {
    expect(errorText(400, '  Enter a valid date. ').description).toBe('Enter a valid date.');
    expect(errorText(405, undefined).description).toBe(m.error_page_other_text());
  });

  it('has the texts in both admin languages', () => {
    for (const locale of ['en', 'zh'] as const) {
      expect(m.error_page_forbidden_title({}, { locale })).toBeTruthy();
      expect(m.error_page_status({ status: 404 }, { locale })).toContain('404');
    }
    expect(m.error_page_not_found_title({}, { locale: 'zh' })).toBe('页面不存在');
  });
});

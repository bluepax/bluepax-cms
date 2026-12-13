import { describe, expect, it } from 'vitest';
import {
  cspDomain,
  gtmContainerId,
  repeatsContainer,
  TRACKING_CODE_MAX_BYTES,
  trackingCodeIssue,
  trackingConfigSchema,
} from './tracking.ts';

describe('gtmContainerId', () => {
  it('accepts GTM- and 4 to 12 letters or digits, raising lowercase', () => {
    expect(gtmContainerId('GTM-ABC1234')).toBe('GTM-ABC1234');
    expect(gtmContainerId('  gtm-abcd ')).toBe('GTM-ABCD');
    expect(gtmContainerId('GTM-ABCDEFGH1234')).toBe('GTM-ABCDEFGH1234');
  });

  it('rejects other IDs', () => {
    for (const value of ['', 'GTM-ABC', 'GTM-ABCDEFGH12345', 'G-ABCD1234', 'GTM-AB_CD', 'UA-1-1']) {
      expect(gtmContainerId(value)).toBeNull();
    }
  });
});

describe('cspDomain', () => {
  it('writes hosts as https sources', () => {
    expect(cspDomain('www.google-analytics.com')).toBe('https://www.google-analytics.com');
    expect(cspDomain(' HTTPS://Example.COM ')).toBe('https://example.com');
    expect(cspDomain('*.clarity.ms')).toBe('https://*.clarity.ms');
    expect(cspDomain('https://*.example.com:8443')).toBe('https://*.example.com:8443');
    expect(cspDomain('xn--fiq228c.example')).toBe('https://xn--fiq228c.example');
  });

  it('rejects everything that is not an https host', () => {
    for (const value of [
      '',
      '*',
      'https://*',
      '*.com.',
      'http://example.com',
      'wss://example.com',
      'example.com/path',
      'https://example.com/',
      "'unsafe-inline'",
      "'unsafe-eval'",
      'data:',
      'https:',
      'localhost',
      '192.168.1.10',
      'example.com:0',
      'example.com:70000',
      'example.com:port',
      'a.*.example.com',
      '-bad.example.com',
      'exa mple.com',
      'example.com; script-src *',
      `${'a'.repeat(64)}.example.com`,
    ]) {
      expect(cspDomain(value), value).toBeNull();
    }
  });
});

describe('trackingCodeIssue', () => {
  it('counts bytes, not characters', () => {
    expect(trackingCodeIssue('a'.repeat(TRACKING_CODE_MAX_BYTES))).toBeNull();
    expect(trackingCodeIssue('a'.repeat(TRACKING_CODE_MAX_BYTES + 1))).toBe('too_long');
    // Three bytes each in UTF-8.
    expect(trackingCodeIssue('追'.repeat(Math.floor(TRACKING_CODE_MAX_BYTES / 3) + 1))).toBe(
      'too_long',
    );
  });

  it('allows tabs and line breaks but no other control characters', () => {
    expect(trackingCodeIssue('<script>\r\n\tx = 1;\n</script>')).toBeNull();
    expect(trackingCodeIssue('a\u0000b')).toBe('control_characters');
    expect(trackingCodeIssue('a\u001bb')).toBe('control_characters');
    expect(trackingCodeIssue('a\u007fb')).toBe('control_characters');
  });
});

describe('repeatsContainer', () => {
  it('finds the container ID in custom code, whatever its case', () => {
    expect(repeatsContainer("gtm.js?id='+i})(…,'gtm-abc1234');", 'GTM-ABC1234')).toBe(true);
    expect(
      repeatsContainer('<script src="https://example.com/a.js"></script>', 'GTM-ABC1234'),
    ).toBe(false);
    expect(repeatsContainer('GTM-ABC1234', '')).toBe(false);
  });
});

describe('trackingConfigSchema', () => {
  it('defaults to nothing set', () => {
    expect(trackingConfigSchema.parse(undefined)).toEqual({
      gtmContainerId: '',
      headCode: '',
      bodyCode: '',
      disabledEvents: [],
      cspDomains: [],
    });
  });

  it('normalises the ID, the events and the hosts and keeps the code as it is', () => {
    const code = '  <script>\n  window.x = "<b>";\n</script>\n';
    expect(
      trackingConfigSchema.parse({
        gtmContainerId: ' gtm-abc1234',
        headCode: code,
        bodyCode: ' \n ',
        disabledEvents: ['search', 'im_click', 'search'],
        cspDomains: ['WWW.Example.com', 'https://www.example.com', '*.example.org'],
      }),
    ).toEqual({
      gtmContainerId: 'GTM-ABC1234',
      headCode: code,
      bodyCode: '',
      disabledEvents: ['im_click', 'search'],
      cspDomains: ['https://www.example.com', 'https://*.example.org'],
    });
  });

  it('refuses a wrong ID, long code, a bad event key, a bad host and more than 50 hosts', () => {
    const issues = (input: unknown) =>
      trackingConfigSchema.safeParse(input).error?.issues.map((i) => i.path.join('.')) ?? [];
    expect(issues({ gtmContainerId: 'G-123' })).toEqual(['gtmContainerId']);
    expect(issues({ headCode: 'a'.repeat(TRACKING_CODE_MAX_BYTES + 1) })).toEqual(['headCode']);
    expect(issues({ bodyCode: 'a\u0000' })).toEqual(['bodyCode']);
    expect(issues({ disabledEvents: ['Im-Click'] })).toEqual(['disabledEvents.0']);
    expect(issues({ cspDomains: ['example.com', 'http://example.com'] })).toEqual(['cspDomains.1']);
    expect(
      issues({ cspDomains: Array.from({ length: 51 }, (_, i) => `h${i}.example.com`) }),
    ).toEqual(['cspDomains']);
    expect(issues({ other: 1 })).toEqual(['']);
  });
});

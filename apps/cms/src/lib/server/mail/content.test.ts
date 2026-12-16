// Addresses, header values and the two versions of a mail's text (docs/adr/0043): what visitors or
// users type never becomes HTML, a second recipient or a header of its own.
import { describe, expect, it } from 'vitest';
import { headerText, mailAddress } from './address.ts';
import { renderMail } from './content.ts';
import { safeDetail } from './transport.ts';

describe('mailAddress', () => {
  it('takes plain addresses and puts the domain in ASCII', () => {
    expect(mailAddress(' a.b+c@example.com ')).toBe('a.b+c@example.com');
    expect(mailAddress('info@例子.example')).toBe('info@xn--fsqu00a.example');
  });

  it.each([
    'a@example.com, b@example.com',
    'a@example.com;b@example.com',
    'Name <a@example.com>',
    '<a@example.com>',
    '"a b"@example.com',
    '"x@evil.example"@example.com',
    'a(comment)@example.com',
    'a@example.com\r\nBcc: b@example.com',
    'a\u0000@example.com',
    'a@@example.com',
    '.a@example.com',
    'a..b@example.com',
    'a@localhost',
    'a@-example.com',
    'a@exam ple.com',
    '张三@example.com',
    '@example.com',
    '',
    `${'a'.repeat(65)}@example.com`,
  ])('refuses %j', (value) => {
    expect(mailAddress(value)).toBeNull();
  });
});

describe('headerText', () => {
  it('is one line without control characters, cut at 200 characters', () => {
    expect(headerText('Hello\r\nBcc: b@example.com\u0000 x')).toBe('Hello Bcc: b@example.com x');
    expect([...headerText('界'.repeat(500))]).toHaveLength(200);
  });
});

describe('renderMail', () => {
  const evil = `<script>alert("x")</script> & 'q'`;
  const mail = renderMail(
    {
      subject: `New\r\nBcc: b@example.com ${evil}`,
      blocks: [
        { type: 'paragraph', text: `${evil}\nsecond line\u0007` },
        {
          type: 'fields',
          rows: [{ label: `La<b>bel`, value: `one\nEmail: forged@example.com` }],
        },
        { type: 'button', label: 'Open', url: 'https://cms.example.com/x?a=1&b="2"' },
        { type: 'note', text: '<img src=x onerror=alert(1)>' },
      ],
    },
    { locale: 'en', footer: 'Sent by <CMS>' },
  );

  it('escapes everything in the HTML version', () => {
    for (const raw of ['<script', '<img', 'La<b>', '<CMS>']) {
      expect(mail.html.toLowerCase()).not.toContain(raw.toLowerCase());
    }
    expect(mail.html).toContain(
      '&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;<br>second line',
    );
    expect(mail.html).toContain('href="https://cms.example.com/x?a=1&amp;b=%222%22"');
    expect(mail.html).not.toContain('\u0007');
  });

  it('keeps the text version readable and fields apart', () => {
    expect(mail.text).toContain(`${evil}\nsecond line`);
    expect(mail.text).toContain('La<b>bel: one\n    Email: forged');
    expect(mail.text).toContain('Open:\nhttps://cms.example.com/x?a=1&b=%222%22');
    expect(mail.text.trimEnd().endsWith('--\nSent by <CMS>')).toBe(true);
  });

  it('has a subject of one line', () => {
    expect(mail.subject).toBe(`New Bcc: b@example.com ${evil}`);
  });

  it('loads nothing from outside and links to http(s) only', () => {
    expect(mail.html).not.toMatch(/<(img|link|style|iframe)|url\(/);
    expect(() =>
      renderMail(
        { subject: 'x', blocks: [{ type: 'button', label: 'x', url: 'javascript:alert(1)' }] },
        { locale: 'en', footer: '' },
      ),
    ).toThrow(/http/);
  });
});

describe('safeDetail', () => {
  it('replaces secrets in every form they could come back in, then shortens', () => {
    const secret = 'p@ss word/1';
    const detail = safeDetail(
      `535 no\r\n${secret} ${encodeURIComponent(secret)} ${Buffer.from(secret).toString('base64')}`,
      [secret, null],
    );
    expect(detail).toBe('535 no … … …');
    expect([...safeDetail('x'.repeat(1000), [])!]).toHaveLength(300);
    expect(safeDetail('', [])).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { createNonce, trackingOutput, withNonce, type Tracking } from './tracking.ts';

const NONCE = 'bm9uY2U';
const none: Tracking = {
  gtmContainerId: null,
  headCode: '',
  bodyCode: '',
  events: ['im_click', 'phone_click', 'email_click', 'search'],
  cspDomains: [],
};

describe('tracking output', () => {
  it('makes a nonce that differs every time and fits a CSP source', () => {
    const nonces = new Set(Array.from({ length: 50 }, createNonce));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9+/]{24}$/);
  });

  it('outputs nothing while the module is off or nothing is set', () => {
    expect(trackingOutput(null, NONCE)).toBeNull();
    expect(trackingOutput(undefined, NONCE)).toBeNull();
    expect(trackingOutput(none, NONCE)).toBeNull();
  });

  it('lets listed hosts through without any code, and adds nothing to the page then', () => {
    expect(
      trackingOutput({ ...none, cspDomains: ['https://px.example.com', 'javascript:x'] }, NONCE),
    ).toEqual({ head: '', body: '', sources: ['https://px.example.com'] });
  });

  it('outputs the container snippet with the nonce, and the frame for browsers without scripts', () => {
    const output = trackingOutput(
      { ...none, gtmContainerId: 'GTM-ABC1234', cspDomains: ['https://www.googletagmanager.com'] },
      NONCE,
    )!;
    expect(output.head).toContain(`<script nonce="${NONCE}">(function(w,d,s,l,i)`);
    expect(output.head).toContain("'https://www.googletagmanager.com/gtm.js?id='+i+dl");
    expect(output.head).toContain("'dataLayer','GTM-ABC1234');</script>");
    expect(output.head).toContain(
      `<script nonce="${NONCE}" src="/tracking.js" data-events="im_click phone_click email_click search" defer></script>`,
    );
    expect(output.body).toBe(
      '<noscript><iframe src="https://www.googletagmanager.com/ns.html?id=GTM-ABC1234" height="0" width="0" style="display:none;visibility:hidden"></iframe></noscript>',
    );
    expect(output.sources).toEqual(['https://www.googletagmanager.com']);
  });

  it('outputs custom code as it is, with the nonce on its script tags', () => {
    const output = trackingOutput(
      {
        ...none,
        headCode: '<script>var a = "$& $1 <b>";</script>\n<meta name="x" content="y">',
        bodyCode: '<SCRIPT async src="https://px.example.com/p.js"></SCRIPT><script\n>1</script>',
        events: [],
      },
      NONCE,
    )!;
    expect(output.head).toBe(
      `<script nonce="${NONCE}">var a = "$& $1 <b>";</script>\n<meta name="x" content="y">`,
    );
    expect(output.body).toBe(
      `<script nonce="${NONCE}" async src="https://px.example.com/p.js"></SCRIPT><script nonce="${NONCE}"\n>1</script>`,
    );
  });

  it('leaves script tags that carry their own nonce, and tags that only start alike', () => {
    expect(withNonce('<script nonce="theirs">1</script>', NONCE)).toBe(
      '<script nonce="theirs">1</script>',
    );
    expect(withNonce('<scripted></scripted><noscript>x</noscript>', NONCE)).toBe(
      '<scripted></scripted><noscript>x</noscript>',
    );
    expect(withNonce('<script data-nonce="x">1</script>', NONCE)).toBe(
      `<script nonce="${NONCE}" data-nonce="x">1</script>`,
    );
  });

  it('lists only the events that are on, and loads no event script when none is', () => {
    const some = trackingOutput({ ...none, headCode: '<!-- x -->', events: ['search'] }, NONCE)!;
    expect(some.head).toContain('data-events="search"');
    const off = trackingOutput({ ...none, headCode: '<!-- x -->', events: [] }, NONCE)!;
    expect(off.head).toBe('<!-- x -->');
  });

  it('writes nothing into the page or the policy that is not what the CMS stores', () => {
    const output = trackingOutput(
      {
        gtmContainerId: "GTM-AB12');alert(1);//",
        headCode: '<!-- kept -->',
        bodyCode: '',
        events: ['search', '" onload="alert(1)'],
        cspDomains: [
          'https://px.example.com',
          'https://*.example.org:8443',
          'https://px.example.com',
          "'unsafe-inline'",
          '*',
          'http://px.example.com',
          'https://px.example.com; script-src *',
          'https://px.example.com\r\nSet-Cookie: a=b',
          'https://px.example.com/path',
        ],
      },
      NONCE,
    )!;
    expect(output.head).not.toContain('alert');
    expect(output.head).not.toContain('gtm.js');
    expect(output.body).toBe('');
    expect(output.sources).toEqual(['https://px.example.com', 'https://*.example.org:8443']);
  });
});

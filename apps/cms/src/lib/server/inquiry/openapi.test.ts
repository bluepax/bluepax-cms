// The Inquiry API's OpenAPI document (chapter 15; docs/adr/0044) and the visitor's address.
import { describe, expect, it } from 'vitest';
import { canonicalIp, limitKey } from './client-ip.ts';
import { inquiryOpenApiDocument } from './openapi.ts';

describe('Inquiry API document', () => {
  const document = inquiryOpenApiDocument() as {
    paths: Record<string, { post: { responses: object; parameters: { name: string }[] } }>;
    components: { schemas: Record<string, { required?: string[]; properties: object }> };
  };

  it('describes the one operation and all its answers', () => {
    expect(Object.keys(document.paths)).toEqual(['/inquiries']);
    const { post } = document.paths['/inquiries']!;
    expect(Object.keys(post.responses)).toEqual([
      '201',
      '400',
      '401',
      '403',
      '404',
      '405',
      '413',
      '422',
      '429',
      '503',
    ]);
    expect(post.parameters.map((p) => p.name)).toEqual([
      'X-BluePax-Client-IP',
      'X-BluePax-Client-UA',
    ]);
  });

  it('has every schema it refers to, and asks for no more than it needs', () => {
    const refs = [...JSON.stringify(document).matchAll(/#\/components\/schemas\/(\w+)/g)];
    for (const [, name] of refs) expect(document.components.schemas, name).toHaveProperty(name!);
    expect(document.components.schemas.InquiryRequest!.required).toEqual([
      'formVersion',
      'locale',
      'values',
    ]);
    expect(Object.keys(document.components.schemas.InquiryReceipt!.properties)).toEqual([
      'id',
      'receivedAt',
    ]);
  });
});

describe('visitor address', () => {
  it('is one address in one spelling', () => {
    expect(canonicalIp(' 203.0.113.1 ')).toBe('203.0.113.1');
    expect(canonicalIp('2001:DB8:0:0::1')).toBe('2001:db8::1');
    expect(canonicalIp('::ffff:203.0.113.1')).toBe('203.0.113.1');
    expect(canonicalIp('::ffff:cb00:7101')).toBe('203.0.113.1');
    for (const value of [null, '', 'x', '1.2.3', '1.2.3.4, 5.6.7.8', '[::1]', 'fe80::1%en0']) {
      expect(canonicalIp(value), String(value)).toBeNull();
    }
  });

  it('is limited by address, or by network for IPv6', () => {
    expect(limitKey('203.0.113.1')).toBe('203.0.113.1');
    expect(limitKey('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(limitKey('2001:db8:1:2::9')).toBe('2001:db8:1:2::/64');
    expect(limitKey('::1')).toBe('0:0:0:0::/64');
  });
});

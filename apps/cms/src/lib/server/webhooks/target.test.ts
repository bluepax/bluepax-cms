// Webhook targets (docs/adr/0022, "投递目标的限制"): which addresses are always refused, which
// only with "allow private addresses" off, and that a name is judged by every address it has.
import { describe, expect, it } from 'vitest';
import { addressBytes, addressClass, resolveTarget, webhookUrl, type Resolver } from './target.ts';

describe('addressClass', () => {
  it('always refuses unspecified, link-local (cloud metadata), multicast, reserved and broadcast', () => {
    for (const address of [
      '0.0.0.0',
      '0.1.2.3',
      '169.254.169.254',
      '169.254.0.1',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      'fe80::1',
      'fe80::1%en0',
      'febf::1',
      'ff02::1',
      '::ffff:169.254.169.254',
      '::ffff:0.0.0.0',
      'not an address',
    ]) {
      expect(addressClass(address), address).toBe('blocked');
    }
  });

  it('treats loopback and private networks as private', () => {
    for (const address of [
      '127.0.0.1',
      '127.255.255.254',
      '10.0.0.1',
      '172.16.0.1',
      '172.31.255.255',
      '192.168.1.10',
      '100.64.0.1',
      '100.127.255.255',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fec0::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.1.2.3',
    ]) {
      expect(addressClass(address), address).toBe('private');
    }
  });

  it('lets public addresses through, including ones next to the private ranges', () => {
    for (const address of [
      '8.8.8.8',
      '172.15.255.255',
      '172.32.0.1',
      '100.63.255.255',
      '100.128.0.1',
      '169.253.255.255',
      '223.255.255.255',
      '11.0.0.1',
      '2001:4860:4860::8888',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
    ]) {
      expect(addressClass(address), address).toBe('public');
    }
  });

  it('reads IPv6 addresses in every notation', () => {
    expect([...addressBytes('::1')!]).toEqual([...Array(15).fill(0), 1]);
    expect([...addressBytes('2001:db8::8:1')!]).toEqual([
      0x20, 0x01, 0x0d, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x08, 0, 0x01,
    ]);
    expect([...addressBytes('::ffff:1.2.3.4')!].slice(10)).toEqual([0xff, 0xff, 1, 2, 3, 4]);
    expect(addressBytes('example.com')).toBeNull();
  });
});

describe('webhookUrl', () => {
  it('accepts http and https without credentials, up to 2000 characters', () => {
    expect(webhookUrl('https://www.example.com/api/bluepax-webhook')?.hostname).toBe(
      'www.example.com',
    );
    expect(webhookUrl('http://127.0.0.1:5180/hook')).not.toBeNull();
    for (const value of [
      'ftp://example.com/',
      'file:///etc/passwd',
      'javascript:alert(1)',
      'https://user:secret@example.com/',
      'https://:secret@example.com/',
      `https://example.com/${'a'.repeat(2000)}`,
      '/relative',
    ]) {
      expect(webhookUrl(value), value).toBeNull();
    }
  });
});

describe('resolveTarget', () => {
  const resolver =
    (answers: Record<string, string[]>): Resolver =>
    async (host) => {
      const addresses = answers[host];
      if (!addresses) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
      return addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    };
  const dns = resolver({
    'www.example.com': ['93.184.215.14', '2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
    'mixed.example.com': ['93.184.215.14', '10.0.0.5'],
    'metadata.example.com': ['169.254.169.254'],
    'intranet.example.com': ['192.168.0.20'],
    'empty.example.com': [],
  });

  it('returns the checked addresses of a public name', async () => {
    const target = await resolveTarget('https://www.example.com/hook', false, dns);
    expect(target).toMatchObject({ ok: true });
    if (target.ok) expect(target.addresses).toHaveLength(2);
  });

  it('refuses a name when any of its addresses is refused', async () => {
    expect(await resolveTarget('https://mixed.example.com/hook', false, dns)).toEqual({
      ok: false,
      error: 'address_not_allowed',
    });
    expect(await resolveTarget('https://mixed.example.com/hook', true, dns)).toMatchObject({
      ok: true,
    });
  });

  it('opens private addresses only with the switch; never the metadata address', async () => {
    expect(await resolveTarget('http://intranet.example.com/', false, dns)).toMatchObject({
      error: 'address_not_allowed',
    });
    expect(await resolveTarget('http://intranet.example.com/', true, dns)).toMatchObject({
      ok: true,
    });
    for (const allow of [false, true]) {
      expect(await resolveTarget('http://metadata.example.com/', allow, dns)).toMatchObject({
        error: 'address_not_allowed',
      });
      expect(await resolveTarget('http://169.254.169.254/latest', allow, dns)).toMatchObject({
        error: 'address_not_allowed',
      });
      expect(await resolveTarget('http://[::ffff:a9fe:a9fe]/', allow, dns)).toMatchObject({
        error: 'address_not_allowed',
      });
    }
    expect(await resolveTarget('http://[::1]:8080/', false, dns)).toMatchObject({
      error: 'address_not_allowed',
    });
    expect(await resolveTarget('http://[::1]:8080/', true, dns)).toMatchObject({ ok: true });
  });

  it('reports names that do not resolve and URLs that are not allowed', async () => {
    expect(await resolveTarget('https://nowhere.example.com/', false, dns)).toEqual({
      ok: false,
      error: 'dns_failed',
    });
    expect(await resolveTarget('https://empty.example.com/', false, dns)).toMatchObject({
      error: 'dns_failed',
    });
    expect(await resolveTarget('gopher://www.example.com/', false, dns)).toEqual({
      ok: false,
      error: 'invalid_url',
    });
  });
});

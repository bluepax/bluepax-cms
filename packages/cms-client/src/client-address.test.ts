// The visitor's address (docs/adr/0052): spelling of addresses, range matching, the rule for
// every way a server is deployed, and the resolver a frontend uses.
import { describe, expect, it, vi } from 'vitest';
import {
  addressInRanges,
  builtInCloudflareRanges,
  CLOUDFLARE_RANGES,
  createClientAddressResolver,
  isPlausibleRangeList,
  isPrivateAddress,
  normalizeAddress,
  parseRanges,
  resolveClientAddress,
} from './client-address.ts';

/** Addresses inside Cloudflare's published ranges. */
const EDGE_V4 = '172.71.10.20';
const EDGE_V6 = '2606:4700:10::6814:1';
const EDGE_CHINA = '114.67.161.40';
/** Documentation addresses (RFC 5737, RFC 3849): visitors. */
const VISITOR = '203.0.113.7';
const VISITOR_V6 = '2001:db8::7';
const OTHER = '198.51.100.99';

const headers = (values: Record<string, string> = {}) => new Headers(values);

describe('normalizeAddress', () => {
  it('writes every address in one spelling', () => {
    expect(normalizeAddress('203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeAddress(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(normalizeAddress('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeAddress('::FFFF:CB00:7107')).toBe('203.0.113.7');
    expect(normalizeAddress('0:0:0:0:0:ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(normalizeAddress('2001:0DB8:0000:0000:0000:0000:0000:0007')).toBe('2001:db8::7');
    expect(normalizeAddress('2001:db8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
    expect(normalizeAddress('2001:db8:0:1:1:1:1:1')).toBe('2001:db8:0:1:1:1:1:1');
    expect(normalizeAddress('::')).toBe('::');
    expect(normalizeAddress('::1')).toBe('::1');
    expect(normalizeAddress('1::')).toBe('1::');
    expect(normalizeAddress('64:ff9b::192.0.2.1')).toBe('64:ff9b::c000:201');
  });

  it('refuses whatever is not exactly one address', () => {
    for (const value of [
      null,
      undefined,
      '',
      'unknown',
      '203.0.113.7, 198.51.100.1',
      '203.0.113.7:443',
      '[2001:db8::7]',
      '[2001:db8::7]:443',
      'fe80::1%eth0',
      '203.0.113',
      '203.0.113.256',
      '203.0.113.07',
      '+203.0.113.7',
      '1:2:3:4:5:6:7',
      '1:2:3:4:5:6:7:8:9',
      '1::2::3',
      ':::',
      '12345::',
      '::g',
      '1:2:3:4:5:6:7::8',
      '::ffff:203.0.113',
    ]) {
      expect(normalizeAddress(value), String(value)).toBeNull();
    }
  });
});

describe('ranges', () => {
  it('matches addresses of the same family only', () => {
    const ranges = parseRanges(['198.51.100.0/24', '2001:db8:1::/48', '192.0.2.7/32']);
    expect(addressInRanges('198.51.100.0', ranges)).toBe(true);
    expect(addressInRanges('198.51.100.255', ranges)).toBe(true);
    expect(addressInRanges('::ffff:198.51.100.9', ranges)).toBe(true);
    expect(addressInRanges('198.51.101.0', ranges)).toBe(false);
    expect(addressInRanges('2001:db8:1:ffff::1', ranges)).toBe(true);
    expect(addressInRanges('2001:db8:2::1', ranges)).toBe(false);
    expect(addressInRanges('192.0.2.7', ranges)).toBe(true);
    expect(addressInRanges('192.0.2.8', ranges)).toBe(false);
    expect(addressInRanges('not an address', ranges)).toBe(false);
    expect(addressInRanges(null, ranges)).toBe(false);
    // 0.0.0.0/0 covers IPv4, never IPv6.
    expect(addressInRanges('2001:db8::1', parseRanges(['0.0.0.0/0']))).toBe(false);
  });

  it('refuses a list with a damaged entry', () => {
    for (const entry of ['198.51.100.0', '198.51.100.0/33', '2001:db8::/129', 'x/8', '1.2.3.4/']) {
      expect(() => parseRanges(['198.51.100.0/24', entry]), entry).toThrow(TypeError);
    }
  });

  it('accepts only lists that can be Cloudflare’s', () => {
    expect(isPlausibleRangeList(CLOUDFLARE_RANGES)).toBe(true);
    expect(isPlausibleRangeList([])).toBe(false);
    expect(isPlausibleRangeList('173.245.48.0/20')).toBe(false);
    expect(isPlausibleRangeList(['173.245.48.0/20', 7])).toBe(false);
    expect(isPlausibleRangeList(['173.245.48.0/20', 'nonsense'])).toBe(false);
    // Too wide: these would let anyone name their own address.
    expect(isPlausibleRangeList(['0.0.0.0/0'])).toBe(false);
    expect(isPlausibleRangeList(['104.0.0.0/7'])).toBe(false);
    expect(isPlausibleRangeList(['::/0'])).toBe(false);
    expect(isPlausibleRangeList(['2000::/3'])).toBe(false);
    expect(isPlausibleRangeList(new Array(1001).fill('173.245.48.0/20'))).toBe(false);
  });

  it('ships Cloudflare’s ranges, the China Network’s included', () => {
    const ranges = builtInCloudflareRanges();
    for (const address of [EDGE_V4, EDGE_V6, EDGE_CHINA, '104.16.0.1', '2a06:98c7::1']) {
      expect(addressInRanges(address, ranges), address).toBe(true);
    }
    for (const address of [VISITOR, VISITOR_V6, '127.0.0.1', '10.0.0.1', '8.8.8.8', '::1']) {
      expect(addressInRanges(address, ranges), address).toBe(false);
    }
  });

  it('knows private addresses', () => {
    for (const address of ['127.0.0.1', '::1', '10.1.2.3', '172.18.0.2', '192.168.1.1']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of ['::ffff:127.0.0.1', 'fd00::1', 'fe80::1', '100.64.0.1']) {
      expect(isPrivateAddress(address), address).toBe(true);
    }
    for (const address of [VISITOR, VISITOR_V6, EDGE_V4, '172.32.0.1', null, 'unknown']) {
      expect(isPrivateAddress(address), String(address)).toBe(false);
    }
  });
});

describe('resolveClientAddress', () => {
  it('bare server, no Cloudflare: the connection is the visitor', () => {
    expect(resolveClientAddress({ address: VISITOR, headers: headers() })).toEqual({
      address: VISITOR,
      viaCloudflare: false,
      peer: VISITOR,
    });
    expect(resolveClientAddress({ address: VISITOR_V6, headers: headers() }).address).toBe(
      VISITOR_V6,
    );
  });

  it('does not believe a CF-Connecting-IP that did not come from Cloudflare', () => {
    const forged = headers({ 'cf-connecting-ip': OTHER, 'cf-ray': '230b030023ae2822-SJC' });
    expect(resolveClientAddress({ address: VISITOR, headers: forged })).toEqual({
      address: VISITOR,
      viaCloudflare: false,
      peer: VISITOR,
    });
    // A gateway on the same machine that reports nothing: the address is the machine's own.
    expect(resolveClientAddress({ address: '127.0.0.1', headers: forged }).address).toBe(
      '127.0.0.1',
    );
    expect(resolveClientAddress({ address: '172.18.0.2', headers: forged }).address).toBe(
      '172.18.0.2',
    );
  });

  it('behind Cloudflare: the visitor is the one Cloudflare reports', () => {
    for (const edge of [EDGE_V4, EDGE_V6, EDGE_CHINA, `::ffff:${EDGE_V4}`]) {
      const resolved = resolveClientAddress({
        address: edge,
        headers: headers({ 'CF-Connecting-IP': VISITOR }),
      });
      expect(resolved, edge).toEqual({
        address: VISITOR,
        viaCloudflare: true,
        peer: normalizeAddress(edge),
      });
    }
    expect(
      resolveClientAddress({
        address: EDGE_V4,
        headers: headers({ 'cf-connecting-ip': '2001:DB8:0:0:0:0:0:7' }),
      }).address,
    ).toBe(VISITOR_V6);
  });

  it('from Cloudflare without a usable CF-Connecting-IP: Cloudflare’s own address', () => {
    // E.g. the "Remove visitor IP headers" transform, or a gateway that drops the header.
    for (const value of [undefined, '', 'unknown', `${VISITOR}, ${OTHER}`]) {
      const resolved = resolveClientAddress({
        address: EDGE_V4,
        headers: headers(value === undefined ? {} : { 'cf-connecting-ip': value }),
      });
      expect(resolved, String(value)).toEqual({
        address: EDGE_V4,
        viaCloudflare: false,
        peer: EDGE_V4,
      });
    }
  });

  it('a gateway that already named the visitor changes nothing', () => {
    // Caddy / OpenResty set up to trust Cloudflare report the visitor themselves; Cloudflare's
    // header says the same, and is not needed.
    expect(
      resolveClientAddress({ address: VISITOR, headers: headers({ 'cf-connecting-ip': VISITOR }) }),
    ).toEqual({ address: VISITOR, viaCloudflare: false, peer: VISITOR });
  });

  it('writes the address in one spelling and passes on what is not one', () => {
    expect(resolveClientAddress({ address: `::ffff:${VISITOR}`, headers: headers() }).address).toBe(
      VISITOR,
    );
    expect(resolveClientAddress({ address: null, headers: headers() })).toEqual({
      address: null,
      viaCloudflare: false,
      peer: null,
    });
    expect(
      resolveClientAddress({
        address: 'unknown',
        headers: headers({ 'cf-connecting-ip': VISITOR }),
      }),
    ).toEqual({ address: 'unknown', viaCloudflare: false, peer: 'unknown' });
  });

  it('judges by the ranges it is given', () => {
    const ranges = parseRanges(['198.51.100.0/24']);
    const through = headers({ 'cf-connecting-ip': VISITOR });
    expect(resolveClientAddress({ address: OTHER, headers: through, ranges }).address).toBe(
      VISITOR,
    );
    expect(resolveClientAddress({ address: EDGE_V4, headers: through, ranges }).address).toBe(
      EDGE_V4,
    );
  });
});

describe('createClientAddressResolver', () => {
  const through = { address: OTHER, headers: headers({ 'cf-connecting-ip': VISITOR }) };
  const network = (ranges: unknown) => ({ cloudflare: { ranges: ranges as string[] } });

  it('reads the ranges from the CMS and keeps them for an hour', async () => {
    let time = 0;
    const getNetwork = vi.fn(async () => network(['198.51.100.0/24']));
    const visitor = createClientAddressResolver({ getNetwork }, { now: () => time });
    expect((await visitor(through)).address).toBe(VISITOR);
    time = 59 * 60 * 1000;
    await visitor(through);
    expect(getNetwork).toHaveBeenCalledTimes(1);
    time = 60 * 60 * 1000;
    getNetwork.mockResolvedValueOnce(network(['192.0.2.0/24']));
    expect((await visitor(through)).address).toBe(OTHER);
    expect(getNetwork).toHaveBeenCalledTimes(2);
  });

  it('reads once for requests that arrive together', async () => {
    const getNetwork = vi.fn(async () => network(['198.51.100.0/24']));
    const visitor = createClientAddressResolver({ getNetwork });
    const all = await Promise.all([visitor(through), visitor(through), visitor(through)]);
    expect(all.map((one) => one.address)).toEqual([VISITOR, VISITOR, VISITOR]);
    expect(getNetwork).toHaveBeenCalledTimes(1);
  });

  it('falls back on the shipped ranges, then on the last ones read', async () => {
    let time = 0;
    const getNetwork = vi.fn<() => Promise<ReturnType<typeof network>>>(async () => {
      throw new Error('unreachable');
    });
    const visitor = createClientAddressResolver({ getNetwork }, { now: () => time });
    const viaCloudflare = { address: EDGE_V4, headers: headers({ 'cf-connecting-ip': VISITOR }) };
    // The CMS cannot be reached (or is older and answers 404): the shipped ranges.
    expect((await visitor(viaCloudflare)).address).toBe(VISITOR);
    expect((await visitor(through)).address).toBe(OTHER);
    expect(getNetwork).toHaveBeenCalledTimes(1);
    // Tried again after five minutes.
    time = 5 * 60 * 1000;
    getNetwork.mockResolvedValueOnce(network(['198.51.100.0/24']));
    expect((await visitor(through)).address).toBe(VISITOR);
    // A list that cannot be right is not taken over.
    time += 60 * 60 * 1000;
    getNetwork.mockResolvedValueOnce(network(['0.0.0.0/0']));
    expect((await visitor(through)).address).toBe(VISITOR);
    expect((await visitor({ address: '8.8.8.8', headers: through.headers })).address).toBe(
      '8.8.8.8',
    );
    time += 5 * 60 * 1000;
    getNetwork.mockResolvedValueOnce(network('nonsense'));
    expect((await visitor(through)).address).toBe(VISITOR);
  });
});

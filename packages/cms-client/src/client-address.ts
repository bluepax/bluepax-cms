// The visitor's address behind Cloudflare or not (docs/spec/README.md chapter 21, "网关要求";
// docs/adr/0052). One rule for the CMS and every frontend: `CF-Connecting-IP` counts only when
// the address the request came from is one of Cloudflare's, so a request that did not pass
// through Cloudflare cannot name its own address. No runtime dependency: addresses are parsed
// here, so the code also runs outside Node.

/**
 * Cloudflare's address ranges as shipped with this version: https://www.cloudflare.com/ips-v4,
 * /ips-v6 and the China Network's (JD Cloud) from `GET https://api.cloudflare.com/client/v4/ips
 * ?networks=jdcloud`. The CMS fetches the current ones daily and frontends read them from it
 * (`GET /network`); this copy is what both fall back on.
 */
export const CLOUDFLARE_RANGES_DATE = '2026-12-22';

export const CLOUDFLARE_RANGES: readonly string[] = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
  // China Network (JD Cloud data centers).
  '14.204.96.224/27',
  '27.36.126.224/27',
  '27.128.218.224/27',
  '36.154.11.224/27',
  '42.236.121.160/27',
  '58.144.236.160/27',
  '60.13.99.64/26',
  '101.69.205.224/27',
  '103.44.252.32/27',
  '106.225.240.96/27',
  '111.7.87.160/27',
  '111.48.106.32/27',
  '111.124.70.32/27',
  '111.170.27.96/27',
  '112.49.47.96/27',
  '113.56.217.96/27',
  '114.67.161.32/27',
  '114.67.192.208/28',
  '116.163.41.64/26',
  '116.198.49.144/28',
  '116.198.165.16/28',
  '117.187.40.32/27',
  '117.187.185.32/27',
  '118.180.26.32/27',
  '119.0.67.32/27',
  '119.6.235.32/27',
  '119.188.204.32/27',
  '120.220.55.96/27',
  '120.226.37.160/27',
  '120.232.41.160/27',
  '121.17.125.32/27',
  '122.190.152.160/27',
  '122.226.163.224/27',
  '123.138.203.160/27',
  '124.166.232.32/27',
  '124.225.84.32/27',
  '124.236.72.32/27',
  '125.77.31.224/27',
  '150.138.153.192/26',
  '182.201.240.224/27',
  '183.131.87.224/27',
  '198.41.130.16/28',
  '218.30.73.160/27',
  '218.207.1.32/27',
  '220.185.189.128/25',
  '222.211.66.64/27',
  '223.85.111.224/27',
  '2400:cb00:164:0:1000::/68',
  '2403:1ec0:1200:ff98::/64',
  '2403:1ec0:1400:ff01::/64',
  '2403:1ec0:1400:ff05::/64',
  '2403:1ec0:1610:ff05::/64',
  '2408:8719:64:50:1000::/68',
  '2408:871a:8810:205:1000::/68',
  '2408:8720:806:102:1000::/68',
  '2408:8726:3000:fff4:1000::/68',
  '2408:8740:71fc:406:1000::/68',
  '2408:874f:8000:20:1000::/68',
  '2408:874f:b000:4:1000::/68',
  '2408:8752:600:6:1000::/68',
  '2408:8756:4cff:d002:1000::/68',
  '2408:8760:107:2:1000::/68',
  '2408:8763:0:2c9:1000::/68',
  '2408:8766:5:3:1000::/68',
  '2408:876c:2c0:112:1000::/68',
  '2408:8773:fff:ffe1:1000::/68',
  '2409:8720:4001:2:1000::/68',
  '2409:8760:1e81:52:1000::/68',
  '2409:8c34:d00:6:1000::/68',
  '2409:8c3c:1400:5:1000::/68',
  '2409:8c44:1b00:d06:1000::/68',
  '2409:8c4c:c00:1505:1000::/68',
  '2409:8c50:a00:2213:1000::/68',
  '2409:8c54:4010:1a:1000::/68',
  '2409:8c62:e10:a04:1000::/68',
  '2409:8c6a:3a11:2:1000::/68',
  '2409:8c6a:4c11:1101:1000::/68',
  '240e:b1:9801:20d:1000::/68',
  '240e:cf:8800:1b:1000::/68',
  '240e:f7:4d0f:601:1000::/68',
  '240e:f7:7c00:821:1000::/68',
  '240e:90d:1101:203:1000::/68',
  '240e:914:4005:1:1000::/68',
  '240e:935:a04:2b21:1000::/68',
  '240e:938:a05:22:1000::/68',
  '240e:938:a08:305:1000::/68',
  '240e:940:e009:14e:1000::/68',
  '240e:944:8:5:1000::/68',
  '240e:954:2000:20e:1000::/68',
  '240e:95d:c02:7:1000::/68',
  '240e:965:820:105:1000::/68',
  '240e:974:e200:2305:1000::/68',
  '240e:97c:4014:102:1000::/68',
];

/** An address as a number: 32 bits of IPv4 or 128 bits of IPv6. */
interface Parsed {
  version: 4 | 6;
  value: bigint;
}

function parseIpv4(text: string): bigint | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  let value = 0n;
  for (const part of parts) {
    // No signs, spaces or leading zeros ("010" is octal to some parsers).
    if (!/^(0|[1-9]\d{0,2})$/.test(part) || Number(part) > 255) return null;
    value = (value << 8n) | BigInt(part);
  }
  return value;
}

function parseIpv6(text: string): bigint | null {
  let rest = text;
  let tail: bigint | null = null;
  // An embedded IPv4 address takes the place of the last two groups.
  if (rest.includes('.')) {
    const cut = rest.lastIndexOf(':');
    tail = parseIpv4(rest.slice(cut + 1));
    if (cut < 0 || tail === null) return null;
    rest = rest.slice(0, cut + 1);
    // "::1.2.3.4" leaves "::", "a:b::1.2.3.4" leaves "a:b::", "a:…:f:1.2.3.4" leaves "a:…:f:".
    if (!rest.endsWith('::')) rest = rest.slice(0, -1);
  }
  const halves = rest.split('::');
  if (halves.length > 2) return null;
  const groupsOf = (half: string): number[] | null => {
    if (half === '') return [];
    const groups: number[] = [];
    for (const group of half.split(':')) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      groups.push(parseInt(group, 16));
    }
    return groups;
  };
  const head = groupsOf(halves[0] ?? '');
  const end = halves.length === 2 ? groupsOf(halves[1] ?? '') : [];
  if (!head || !end) return null;
  const wanted = tail === null ? 8 : 6;
  const missing = wanted - head.length - end.length;
  // "::" stands for at least one group of zeros; without it every group is written.
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...head, ...new Array<number>(Math.max(0, missing)).fill(0), ...end];
  let value = 0n;
  for (const group of groups) value = (value << 16n) | BigInt(group);
  return tail === null ? value : (value << 32n) | tail;
}

function parse(text: string): Parsed | null {
  const v4 = parseIpv4(text);
  if (v4 !== null) return { version: 4, value: v4 };
  if (!text.includes(':')) return null;
  const v6 = parseIpv6(text);
  if (v6 === null) return null;
  // `::ffff:192.0.2.1` is the IPv4 address 192.0.2.1, as a dual-stack socket reports it.
  if (v6 >> 32n === 0xffffn) return { version: 4, value: v6 & 0xffffffffn };
  return { version: 6, value: v6 };
}

function format({ version, value }: Parsed): string {
  if (version === 4) {
    return [24n, 16n, 8n, 0n].map((shift) => String((value >> shift) & 255n)).join('.');
  }
  const groups: number[] = [];
  for (let shift = 112n; shift >= 0n; shift -= 16n) groups.push(Number((value >> shift) & 0xffffn));
  // RFC 5952: lower case, and "::" for the first longest run of two or more zero groups.
  let [start, length] = [-1, 0];
  for (let i = 0; i < 8; i += 1) {
    let j = i;
    while (j < 8 && groups[j] === 0) j += 1;
    if (j - i > length && j - i >= 2) [start, length] = [i, j - i];
    if (j > i) i = j;
  }
  const hex = (list: number[]) => list.map((group) => group.toString(16)).join(':');
  if (start < 0) return hex(groups);
  return `${hex(groups.slice(0, start))}::${hex(groups.slice(start + length))}`;
}

/**
 * One address in one spelling (`::ffff:192.0.2.1` is `192.0.2.1`, IPv6 as RFC 5952 writes it),
 * or null for anything that is not exactly one IP address: a list, an address with a port or a
 * zone, an empty value.
 */
export function normalizeAddress(value: string | null | undefined): string | null {
  const parsed = parse((value ?? '').trim());
  return parsed ? format(parsed) : null;
}

/** Whether an address is one only a private network or the machine itself uses. */
export function isPrivateAddress(value: string | null | undefined): boolean {
  const parsed = parse((value ?? '').trim());
  if (!parsed) return false;
  return inRanges(parsed, PRIVATE_RANGES);
}

interface Range extends Parsed {
  /** The bits that have to match. */
  mask: bigint;
}

/** Address ranges ready for matching; make them once with `parseRanges`. */
export interface AddressRanges {
  readonly ranges: readonly Range[];
}

function parseRange(text: string): Range | null {
  const slash = text.indexOf('/');
  if (slash < 0) return null;
  const prefix = text.slice(slash + 1);
  const address = text.slice(0, slash);
  // A range is written in its own family: no IPv4-mapped IPv6 here.
  const v4 = parseIpv4(address);
  const value = v4 ?? (address.includes(':') ? parseIpv6(address) : null);
  if (value === null || !/^\d{1,3}$/.test(prefix)) return null;
  const bits = v4 !== null ? 32 : 128;
  const length = Number(prefix);
  if (length > bits) return null;
  const mask = ((1n << BigInt(length)) - 1n) << BigInt(bits - length);
  return { version: v4 !== null ? 4 : 6, value: value & mask, mask };
}

/**
 * Reads CIDR ranges (`198.51.100.0/24`, `2001:db8::/32`). Throws on an entry that is not one,
 * so a damaged list is never half used.
 */
export function parseRanges(list: readonly string[]): AddressRanges {
  return {
    ranges: list.map((entry) => {
      const range = typeof entry === 'string' ? parseRange(entry.trim()) : null;
      if (!range) throw new TypeError(`Not an address range: ${String(entry)}`);
      return range;
    }),
  };
}

/**
 * Whether a list can serve as Cloudflare's ranges: 1 to 1000 well-formed entries, none wider
 * than /8 (IPv4) or /16 (IPv6). A list that fails is not used at all — a single `0.0.0.0/0`
 * would let every visitor name their own address.
 */
export function isPlausibleRangeList(list: unknown): list is string[] {
  if (!Array.isArray(list) || list.length < 1 || list.length > 1000) return false;
  return list.every((entry) => {
    const range = typeof entry === 'string' ? parseRange(entry.trim()) : null;
    if (!range) return false;
    const length = Number(entry.slice(entry.indexOf('/') + 1));
    return length >= (range.version === 4 ? 8 : 16);
  });
}

function inRanges(address: Parsed, { ranges }: AddressRanges): boolean {
  return ranges.some(
    (range) => range.version === address.version && (address.value & range.mask) === range.value,
  );
}

/** Whether an address lies in one of the ranges; false for anything that is not an address. */
export function addressInRanges(value: string | null | undefined, ranges: AddressRanges): boolean {
  const parsed = parse((value ?? '').trim());
  return parsed !== null && inRanges(parsed, ranges);
}

const PRIVATE_RANGES = parseRanges([
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '100.64.0.0/10',
  '::1/128',
  'fc00::/7',
  'fe80::/10',
]);

const BUILT_IN = parseRanges(CLOUDFLARE_RANGES);

/** The ranges shipped with this version, ready for matching. */
export function builtInCloudflareRanges(): AddressRanges {
  return BUILT_IN;
}

/** Anything with the `get` of `Headers`. */
export interface HeaderSource {
  get(name: string): string | null;
}

export interface ClientAddressInput {
  /**
   * Where the request came from as the server knows it: the connection's address, or the one
   * the gateway reports in the header the server is told to trust. In SvelteKit:
   * `event.getClientAddress()`.
   */
  address: string | null | undefined;
  /** The request's headers. */
  headers: HeaderSource;
  /** Cloudflare's ranges; the ones shipped with this version unless given. */
  ranges?: AddressRanges;
}

export interface ClientAddress {
  /** The visitor's address; null when the server knows none. */
  address: string | null;
  /** True when the request came from Cloudflare and `address` is what Cloudflare reports. */
  viaCloudflare: boolean;
  /** `input.address` in one spelling: Cloudflare's own address when `viaCloudflare`. */
  peer: string | null;
}

/**
 * The visitor's address. When the request came from one of Cloudflare's addresses, it is the
 * one in `CF-Connecting-IP`; otherwise it is the address the request came from, and a
 * `CF-Connecting-IP` header in it is ignored — whoever connects directly could have written it.
 *
 * The same holds for a server that is told the visitor's address by a gateway on the same
 * machine (`X-Forwarded-For` with one trusted proxy): `address` is then what the gateway saw.
 */
export function resolveClientAddress(input: ClientAddressInput): ClientAddress {
  const raw = (input.address ?? '').trim();
  const peer = normalizeAddress(raw);
  // Something that is not an address (a misconfigured header) is passed on as it is.
  if (peer === null) return { address: raw || null, viaCloudflare: false, peer: raw || null };
  if (addressInRanges(peer, input.ranges ?? BUILT_IN)) {
    const reported = normalizeAddress(input.headers.get('cf-connecting-ip'));
    if (reported !== null) return { address: reported, viaCloudflare: true, peer };
  }
  return { address: peer, viaCloudflare: false, peer };
}

/** What `GET /network` answers about Cloudflare; see `CmsClient.getNetwork`. */
interface NetworkSource {
  getNetwork(): Promise<{ cloudflare: { ranges: string[] } }>;
}

export interface ClientAddressResolverOptions {
  /** How long the ranges read from the CMS are used before asking again; one hour unless given. */
  ttlMs?: number;
  /** After a failed read, how long until the next try; five minutes unless given. */
  retryMs?: number;
  /** The clock; tests pass their own. */
  now?: () => number;
}

/**
 * Makes the function a frontend server calls per request to learn the visitor's address. It
 * reads Cloudflare's ranges from the CMS (`GET /network`, which the CMS refreshes daily), keeps
 * them for an hour and falls back on the last ones it read — at first those shipped with this
 * version — whenever the CMS cannot be reached. It never throws.
 *
 * ```ts
 * const visitor = createClientAddressResolver(cms);
 * const { address } = await visitor({ address: getClientAddress(), headers: request.headers });
 * ```
 */
export function createClientAddressResolver(
  client: NetworkSource,
  options: ClientAddressResolverOptions = {},
): (input: Omit<ClientAddressInput, 'ranges'>) => Promise<ClientAddress> {
  const { ttlMs = 60 * 60 * 1000, retryMs = 5 * 60 * 1000, now = Date.now } = options;
  let ranges = BUILT_IN;
  let nextRead = 0;
  let reading: Promise<void> | null = null;
  const read = async () => {
    try {
      const { cloudflare } = await client.getNetwork();
      if (!isPlausibleRangeList(cloudflare.ranges)) throw new TypeError('implausible ranges');
      ranges = parseRanges(cloudflare.ranges);
      nextRead = now() + ttlMs;
    } catch {
      nextRead = now() + retryMs;
    } finally {
      reading = null;
    }
  };
  return async (input) => {
    if (now() >= nextRead) await (reading ??= read());
    return resolveClientAddress({ ...input, ranges });
  };
}

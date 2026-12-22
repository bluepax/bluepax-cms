// Where a webhook may be sent (docs/spec/README.md chapter 18, "投递地址"; docs/adr/0022): http or
// https only, and never to an address the CMS's network position would make dangerous (SSRF).
// The host is resolved once per attempt, every address it resolves to is checked, and the
// connection uses only the checked addresses, so a DNS answer that changes between the check and
// the connection (rebinding) cannot lead elsewhere.
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

/** Longest webhook URL accepted. */
export const WEBHOOK_URL_MAX_LENGTH = 2000;

/** `blocked`: never; `private`: loopback and private networks, allowed by the admin's switch. */
export type AddressClass = 'public' | 'private' | 'blocked';

/** The bytes of an IPv4 (4) or IPv6 (16) address; null when it is neither. */
export function addressBytes(address: string): Uint8Array | null {
  const kind = isIP(address);
  if (kind === 4) return Uint8Array.from(address.split('.').map(Number));
  if (kind !== 6) return null;
  // A zone (`fe80::1%eth0`) does not change the class.
  let text = address.split('%')[0]!.toLowerCase();
  const bytes = new Uint8Array(16);
  // An embedded IPv4 tail (`::ffff:127.0.0.1`) becomes two groups.
  const dotted = text.lastIndexOf(':');
  const tail = text.slice(dotted + 1);
  if (tail.includes('.')) {
    const [a, b, c, d] = tail.split('.').map(Number) as [number, number, number, number];
    text = `${text.slice(0, dotted + 1)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = '', rest] = text.split('::') as [string, string | undefined];
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  const groups =
    rest === undefined
      ? left
      : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  groups.forEach((group, i) => {
    const value = Number.parseInt(group, 16);
    bytes[i * 2] = value >> 8;
    bytes[i * 2 + 1] = value & 0xff;
  });
  return bytes;
}

type Range = readonly [prefix: readonly number[], bits: number];

const inRange = (bytes: Uint8Array, [prefix, bits]: Range) => {
  for (let bit = 0; bit < bits; bit++) {
    const mask = 0x80 >> (bit % 8);
    if ((bytes[bit >> 3]! & mask) !== ((prefix[bit >> 3] ?? 0) & mask)) return false;
  }
  return true;
};

const V4_BLOCKED: Range[] = [
  [[0], 8], // "this network", 0.0.0.0
  [[169, 254], 16], // link-local, cloud metadata (169.254.169.254)
  [[224], 3], // multicast 224/4 and reserved 240/4, broadcast 255.255.255.255
];
const V4_PRIVATE: Range[] = [
  [[127], 8],
  [[10], 8],
  [[172, 16], 12],
  [[192, 168], 16],
  [[100, 64], 10], // carrier-grade NAT
];
const V6_BLOCKED: Range[] = [
  [[], 128], // :: unspecified
  [[0xfe, 0x80], 10], // link-local
  [[0xff], 8], // multicast
];
const V6_PRIVATE: Range[] = [
  [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1], 128], // ::1
  [[0xfc], 7], // unique local
  [[0xfe, 0xc0], 10], // site-local (deprecated)
];
/** `::ffff:a.b.c.d`: an IPv4 address in IPv6 clothing, judged as the IPv4 address. */
const V4_MAPPED: Range = [[0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff], 96];

function classify(bytes: Uint8Array, blocked: Range[], restricted: Range[]): AddressClass {
  if (blocked.some((range) => inRange(bytes, range))) return 'blocked';
  if (restricted.some((range) => inRange(bytes, range))) return 'private';
  return 'public';
}

/** The class of an IP address; anything that is not one is `blocked`. */
export function addressClass(address: string): AddressClass {
  const bytes = addressBytes(address);
  if (!bytes) return 'blocked';
  if (bytes.length === 4) return classify(bytes, V4_BLOCKED, V4_PRIVATE);
  if (inRange(bytes, V4_MAPPED)) return classify(bytes.subarray(12), V4_BLOCKED, V4_PRIVATE);
  return classify(bytes, V6_BLOCKED, V6_PRIVATE);
}

export const allowedAddress = (address: string, allowPrivate: boolean): boolean => {
  const kind = addressClass(address);
  return kind === 'public' || (kind === 'private' && allowPrivate);
};

/** A webhook URL as saved: http(s), no credentials, not too long. Null when it is not one. */
export function webhookUrl(value: string): URL | null {
  if (value.length > WEBHOOK_URL_MAX_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.username || url.password || !url.hostname) return null;
  return url;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type TargetResult =
  | { ok: true; url: URL; addresses: ResolvedAddress[] }
  | { ok: false; error: 'invalid_url' | 'dns_failed' | 'address_not_allowed' };

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export const systemResolver: Resolver = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map((a) => ({
    address: a.address,
    family: a.family === 6 ? 6 : 4,
  }));

/**
 * Checks a webhook URL right before an attempt: its form, then every address its host resolves
 * to. Any refused address refuses the target, so a name with one public and one internal
 * address cannot be used to reach the internal one.
 */
export async function resolveTarget(
  value: string,
  allowPrivate: boolean,
  resolve: Resolver = systemResolver,
): Promise<TargetResult> {
  const url = webhookUrl(value);
  if (!url) return { ok: false, error: 'invalid_url' };
  // `new URL` keeps IPv6 literals in brackets.
  const host =
    url.hostname.startsWith('[') && url.hostname.endsWith(']')
      ? url.hostname.slice(1, -1)
      : url.hostname;
  let addresses: ResolvedAddress[];
  const literal = isIP(host);
  if (literal) {
    addresses = [{ address: host, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: false, error: 'dns_failed' };
    }
    if (addresses.length === 0) return { ok: false, error: 'dns_failed' };
  }
  if (!addresses.every((a) => allowedAddress(a.address, allowPrivate))) {
    return { ok: false, error: 'address_not_allowed' };
  }
  return { ok: true, url, addresses };
}

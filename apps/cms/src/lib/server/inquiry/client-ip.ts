// The visitor's address as the frontend passes it on (`X-BluePax-Client-IP`, docs/adr/0044).
import { isIP } from 'node:net';

/** The eight groups of an IPv6 address, as numbers. */
function groups(address: string): number[] {
  const half = (part: string) => (part === '' ? [] : part.split(':').map((g) => parseInt(g, 16)));
  // The URL parser writes an embedded IPv4 address as two groups and compresses zeros.
  const [head = '', tail] = new URL(`http://[${address}]`).hostname.slice(1, -1).split('::');
  if (tail === undefined) return half(head);
  const [before, after] = [half(head), half(tail)];
  return [...before, ...new Array<number>(8 - before.length - after.length).fill(0), ...after];
}

/**
 * One address in one spelling — `::ffff:192.0.2.1` is `192.0.2.1` — or null when the header is
 * missing or holds anything else, such as a list of addresses.
 */
export function canonicalIp(value: string | null): string | null {
  const address = (value ?? '').trim();
  const version = isIP(address);
  if (version === 4) return address;
  // An address with a zone (`fe80::1%eth0`) is one of the server's own network.
  if (version !== 6 || address.includes('%')) return null;
  const parts = groups(address);
  if (parts.slice(0, 5).every((g) => g === 0) && parts[5] === 0xffff) {
    return [parts[6]! >> 8, parts[6]! & 255, parts[7]! >> 8, parts[7]! & 255].join('.');
  }
  return new URL(`http://[${address}]`).hostname.slice(1, -1);
}

/**
 * What the limit counts by: an IPv4 address, or the /64 network of an IPv6 one, since a visitor
 * has a whole network of those to choose from.
 */
export function limitKey(ip: string): string {
  return isIP(ip) === 6
    ? `${groups(ip)
        .slice(0, 4)
        .map((g) => g.toString(16))
        .join(':')}::/64`
    : ip;
}

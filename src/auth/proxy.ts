import { BlockList, isIP } from 'node:net';

export interface TrustedPeers {
  includes(address: string | undefined): boolean;
}

/** `::ffff:10.0.0.5` is the IPv4 address 10.0.0.5 (a dual-stack socket reports IPv4 peers this way). */
function normalize(address: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  const plain = mapped ? mapped[1]! : address.replace(/%.*$/, '');
  const kind = isIP(plain);
  return kind === 4
    ? { address: plain, family: 'ipv4' }
    : kind === 6
      ? { address: plain, family: 'ipv6' }
      : null;
}

/**
 * The addresses and CIDR ranges (`172.18.0.0/16`, `10.0.0.5`, `fd00::/8`) of `AUTH_PROXY_TRUSTED`. Throws a message
 * without the variable name for an entry that is not an address or range; the caller adds the name.
 */
export function parseTrustedPeers(list: string): TrustedPeers {
  const rules = new BlockList();
  for (const entry of list
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean)) {
    const [host, bits, extra] = entry.split('/');
    const ip = host ? normalize(host) : null;
    const max = ip?.family === 'ipv4' ? 32 : 128;
    const prefix = bits === undefined ? max : /^\d{1,3}$/.test(bits) ? Number(bits) : NaN;
    if (!ip || extra !== undefined || !(prefix >= 0 && prefix <= max)) {
      throw new Error(`"${entry}" is not an IP address or CIDR range`);
    }
    if (bits === undefined) rules.addAddress(ip.address, ip.family);
    else rules.addSubnet(ip.address, prefix, ip.family);
  }
  return {
    includes(address) {
      const ip = address ? normalize(address) : null;
      return !!ip && rules.check(ip.address, ip.family);
    },
  };
}

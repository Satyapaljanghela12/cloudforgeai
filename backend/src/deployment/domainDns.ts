import { isIPv4 } from 'node:net';
import { resolve4, resolve6, resolveTxt } from 'node:dns/promises';
import { ApiError } from '../utils/ApiError';

export function normalizeHostname(input: unknown, reserved: string[]): string {
  const host = typeof input === 'string' ? input.trim().toLowerCase().replace(/\.$/, '') : '';
  const labels = host.split('.');
  if (host.length > 253 || labels.length < 2 || !/[a-z]/.test(labels.at(-1)!) ||
      labels.some(l => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l)) ||
      reserved.some(r => r && (host === r || host.endsWith('.' + r)))) {
    throw ApiError.badRequest('Enter a public domain you own, such as example.com or app.example.com.');
  }
  return host;
}

async function records<T>(lookup: Promise<T[]>): Promise<T[]> {
  try { return await lookup; } catch (err) {
    if (['ENODATA', 'ENOTFOUND'].includes((err as NodeJS.ErrnoException).code ?? '')) return [];
    throw new ApiError(503, 'DNS lookup temporarily failed. Try verification again.');
  }
}

export async function targetAddress(vmHost: string): Promise<string> {
  if (isIPv4(vmHost)) return vmHost;
  const ips = await records(resolve4(vmHost));
  if (ips.length !== 1) throw ApiError.conflict('The VM hostname must resolve to one public IPv4 address.');
  return ips[0];
}

export async function verifyDns(host: string, token: string, address: string): Promise<void> {
  const [txt, ips, ipv6] = await Promise.all([
    records(resolveTxt('_cloudforge.' + host)), records(resolve4(host)), records(resolve6(host)),
  ]);
  if (!txt.some(parts => parts.join('') === token)) {
    throw ApiError.conflict('Ownership TXT record not visible yet. Check the name and value, then retry after DNS propagation.');
  }
  if (!ips.length || ips.some(ip => ip !== address) || ipv6.length) {
    throw ApiError.conflict('Point this hostname directly to ' + address + '. Check conflicting A or AAAA records and use DNS-only mode before verifying.');
  }
}

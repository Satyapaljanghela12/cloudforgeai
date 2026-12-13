import { createHash } from 'node:crypto';

/**
 * Pure naming helpers for CloudOne managed hosting. No I/O.
 * Every value produced here ends up in shell commands, nginx config or DNS,
 * so each helper validates strictly and throws rather than emitting something unsafe.
 */

const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Stable, DNS-safe slug: "<name-part>-<6 hex of sha256(projectId)>". */
export function managedSlug(projectName: string, projectId: string): string {
  const trimDashes = (s: string) => s.replace(/^-+|-+$/g, '');
  let base = trimDashes(projectName.toLowerCase().replace(/[^a-z0-9]+/g, '-'));
  base = trimDashes(base.slice(0, 30)) || 'app';
  const suffix = createHash('sha256').update(projectId).digest('hex').slice(0, 6);
  const slug = `${base}-${suffix}`;
  if (!isSafeSlug(slug)) throw new Error('Could not derive a safe slug.');
  return slug;
}

export function isSafeSlug(s: string): boolean {
  return typeof s === 'string' && SLUG_RE.test(s);
}

/** Strict lowercase DNS hostname: 1-63 char labels, no edge hyphens, 253 chars max. */
export function isSafeHostname(h: string): boolean {
  if (typeof h !== 'string' || h.length === 0 || h.length > 253) return false;
  return h.split('.').every((label) => LABEL_RE.test(label));
}

export function managedHostname(slug: string, appsDomain: string): string {
  if (!isSafeSlug(slug)) throw new Error('Invalid slug.');
  if (!isSafeHostname(appsDomain)) throw new Error('Invalid apps domain.');
  const host = `${slug}.${appsDomain}`;
  if (!isSafeHostname(host)) throw new Error('Invalid managed hostname.');
  return host;
}

export function managedContainerName(slug: string, deploymentId: string): string {
  if (!isSafeSlug(slug)) throw new Error('Invalid slug.');
  if (!UUID_RE.test(deploymentId)) throw new Error('Invalid deployment id.');
  return `cf-app-${slug}-${deploymentId.slice(0, 8).toLowerCase()}`;
}

export function imageTag(slug: string, deploymentId: string): string {
  if (!isSafeSlug(slug)) throw new Error('Invalid slug.');
  if (!UUID_RE.test(deploymentId)) throw new Error('Invalid deployment id.');
  return `${slug}-${deploymentId.slice(0, 8).toLowerCase()}`;
}

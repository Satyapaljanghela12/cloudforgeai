import type { DeploymentTarget } from '../repositories/deploymentRepository';
import { ApiError } from '../utils/ApiError';

/**
 * Read the optional `target` from a deploy request body.
 * Returns undefined when absent (callers keep their legacy behaviour); any value
 * other than 'vm' or 'managed' is rejected with 400.
 */
export function parseDeployTarget(body: unknown): DeploymentTarget | undefined {
  // Bodies that cannot carry a target (none, arrays, primitives) keep the legacy behaviour.
  if (body === undefined || body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  if (!Object.prototype.hasOwnProperty.call(body, 'target')) return undefined;
  const target = (body as { target?: unknown }).target;
  if (target === undefined) return undefined;
  if (target === 'vm' || target === 'managed') return target;
  throw ApiError.badRequest("target must be 'vm' or 'managed'.");
}

export const MANAGED_NOT_AVAILABLE = 'Not available for CloudOne-hosted deployments';

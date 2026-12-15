import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto';
import { query, queryOne } from '../db/query';
import { githubWebhookUrl, isManagedHostingConfigured } from '../config/env';
import { githubService } from './githubService';
import { deploymentRepository, type DeploymentTarget } from '../repositories/deploymentRepository';
import { vmRepository } from '../deployment/sshService';
import { deployToVM } from '../deployment/sshDeployService';
import { startManagedDeploy } from '../deployment/managedDeployService';
import { encryptField, decryptField, blindIndex } from '../utils/crypto';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';

/**
 * GitHub push-to-deploy.
 *
 * Enabling creates a repo webhook (push events) with a random per-project secret,
 * stored encrypted. Each delivery is verified against that secret (HMAC-SHA256 of the
 * raw body) before anything is deployed. A push that arrives while a deploy is running
 * is remembered in pending_sha and deployed once the running deploy finishes; only the
 * latest push matters because every deploy fetches the branch head.
 */

const STALE_MS = 30 * 60_000;
const ZERO_SHA = /^0+$/;
const SHA_RE = /^[a-f0-9]{40}$/;

interface RepoRow {
  project_id: string;
  user_id: string;
  project_status: string;
  github_repo: string;
  default_branch: string;
  source: string;
  auto_deploy: boolean;
  webhook_id: string | null;
  webhook_secret: string | null;
  auto_deploy_target: DeploymentTarget | null;
}

const ROW_SELECT = `SELECT g.project_id, p.user_id, p.status AS project_status, g.github_repo, g.default_branch,
  g.source, g.auto_deploy, g.webhook_id, g.webhook_secret, g.auto_deploy_target
  FROM git_repositories g JOIN projects p ON p.id = g.project_id`;

async function ownedRow(userId: string, projectId: string, activeOnly = true): Promise<RepoRow | null> {
  return queryOne<RepoRow>(
    `${ROW_SELECT} WHERE g.project_id = $1 AND p.user_id = $2${activeOnly ? " AND p.status = 'active'" : ''}`,
    [projectId, userId],
  );
}

function githubStatus(err: unknown): number | undefined {
  return (err as { response?: { status?: number } }).response?.status;
}

/** Readable reason for a failed webhook call. Never includes tokens or response bodies. */
function webhookError(err: unknown, repo: string): Error {
  if (err instanceof ApiError) return err;
  const status = githubStatus(err);
  if (status === 401) return ApiError.badRequest('GitHub access expired. Reconnect GitHub from the dashboard.');
  if (status === 403 || status === 404) {
    return ApiError.badRequest(`GitHub refused to create a webhook on ${repo}. You need admin access to the repository.`);
  }
  if (status === 422) return ApiError.badRequest('GitHub rejected the webhook URL.');
  return ApiError.badRequest('Could not create the GitHub webhook.');
}

async function assertTargetReady(userId: string, target: DeploymentTarget): Promise<void> {
  if (target === 'managed') {
    if (!isManagedHostingConfigured()) throw ApiError.badRequest('CloudOne hosting is not configured yet');
    return;
  }
  const vm = await vmRepository.get(userId);
  if (!vm || vm.status !== 'connected') throw ApiError.badRequest('Connect your AWS VM first in Settings → VM Connection.');
}

// ── Enable / disable / status ─────────────────────────────────────────────────

export async function enableAutoDeploy(userId: string, projectId: string, target: DeploymentTarget): Promise<void> {
  const row = await ownedRow(userId, projectId);
  if (!row) throw ApiError.notFound('Project not found');
  if (row.source !== 'github') throw ApiError.badRequest('Auto-deploy is only available for projects imported from GitHub.');
  const url = githubWebhookUrl();
  if (!url) throw ApiError.badRequest('Auto-deploy is not available on this server.');
  await assertTargetReady(userId, target);
  const conn = await githubService.getConnection(userId);
  if (!conn) throw ApiError.badRequest('Connect your GitHub account first');

  const repo = decryptField(row.github_repo);
  const secret = randomBytes(32).toString('hex');
  const hookId = await githubService.createRepoWebhook(conn.accessToken, repo, url, secret)
    .catch((e) => { throw webhookError(e, repo); });

  await query(
    `UPDATE git_repositories SET auto_deploy = true, auto_deploy_asked = true, webhook_id = $2,
       webhook_secret = $3, auto_deploy_target = $4, updated_at = NOW()
     WHERE project_id = $1`,
    [projectId, hookId, encryptField(secret), target],
  );

  // The URL changed since the last enable: the old hook would only produce failed deliveries.
  const oldId = row.webhook_id === null ? null : Number(row.webhook_id);
  if (oldId !== null && oldId !== hookId) {
    await githubService.deleteRepoWebhook(conn.accessToken, repo, oldId).catch(() => {});
  }
  logger.info('Auto-deploy enabled', { projectId, target });
}

/** Turn auto-deploy off and remove the webhook (best-effort). Works for deleted projects too. */
export async function disableAutoDeploy(userId: string, projectId: string): Promise<void> {
  const row = await ownedRow(userId, projectId, false);
  if (!row) throw ApiError.notFound('Project not found');
  if (row.webhook_id !== null) {
    try {
      const conn = await githubService.getConnection(userId);
      if (conn) await githubService.deleteRepoWebhook(conn.accessToken, decryptField(row.github_repo), Number(row.webhook_id));
    } catch (err) {
      logger.warn('Could not remove GitHub webhook', { projectId, status: githubStatus(err) ?? null });
    }
  }
  await query(
    `UPDATE git_repositories SET auto_deploy = false, auto_deploy_asked = true, webhook_id = NULL,
       webhook_secret = NULL, pending_sha = NULL, updated_at = NOW()
     WHERE project_id = $1`,
    [projectId],
  );
}

export async function getAutoDeployStatus(userId: string, projectId: string): Promise<{
  available: boolean;
  reason: string | null;
  enabled: boolean;
  target: DeploymentTarget | null;
  branch: string | null;
}> {
  const row = await ownedRow(userId, projectId);
  if (!row) throw ApiError.notFound('Project not found');
  const branch = row.default_branch ?? null;
  if (row.source !== 'github') {
    return { available: false, reason: 'Only projects imported from GitHub can auto-deploy.', enabled: false, target: null, branch };
  }
  if (!githubWebhookUrl()) {
    return { available: false, reason: 'Auto-deploy is not configured on this server.', enabled: false, target: row.auto_deploy_target, branch };
  }
  return { available: true, reason: null, enabled: row.auto_deploy, target: row.auto_deploy_target, branch };
}

/**
 * Called by the deploy controllers: the first deploy of a GitHub-imported project turns
 * auto-deploy on for that target. Runs once per project (auto_deploy_asked), so a user who
 * switched it off doesn't get it back on the next manual deploy. Never throws.
 */
export function autoEnableOnFirstDeploy(userId: string, projectId: string, target: DeploymentTarget, deploymentId: string): void {
  setImmediate(() => {
    void (async () => {
      if (!githubWebhookUrl()) return;
      const claimed = await queryOne<{ project_id: string }>(
        `UPDATE git_repositories SET auto_deploy_asked = true
         WHERE project_id = $1 AND source = 'github' AND auto_deploy = false
           AND webhook_id IS NULL AND auto_deploy_asked = false
         RETURNING project_id`,
        [projectId],
      );
      if (!claimed) return;
      try {
        await enableAutoDeploy(userId, projectId, target);
        await deploymentRepository.addLog(deploymentId, 'Auto-deploy enabled: pushes to the default branch will redeploy.').catch(() => {});
      } catch (err) {
        const reason = err instanceof ApiError ? err.message : 'unexpected error';
        logger.warn('Auto-deploy could not be enabled', { projectId, reason });
        await deploymentRepository.addLog(deploymentId, `Auto-deploy could not be enabled: ${reason}`).catch(() => {});
      }
    })().catch((err) => logger.warn('Auto-deploy enable step crashed', { projectId, message: (err as Error).message }));
  });
}

// ── Webhook delivery ──────────────────────────────────────────────────────────

function signatureMatches(secret: string, rawBody: Buffer, header: string): boolean {
  const expected = Buffer.from('sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex'), 'utf8');
  const given = Buffer.from(header, 'utf8');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/**
 * Verify and handle one GitHub webhook delivery. Returns the HTTP status to send:
 * 202 accepted (a deploy was queued or remembered), 200 ignored, 401 bad signature, 400 malformed.
 * Deploys start after the response (setImmediate). The secret and payload are never logged.
 */
export async function handlePushEvent(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  eventHeader: string | undefined,
  deliveryId: string | undefined,
): Promise<number> {
  const delivery = (deliveryId ?? '').replace(/[^A-Za-z0-9-]/g, '').slice(0, 64) || null;
  if (eventHeader !== 'push') return 200;
  if (!signatureHeader || !signatureHeader.startsWith('sha256=')) return 401;

  let payload: { repository?: { full_name?: unknown }; ref?: unknown; after?: unknown; deleted?: unknown };
  try {
    payload = JSON.parse(rawBody.toString('utf8'));
  } catch {
    return 400;
  }
  const fullName = typeof payload?.repository?.full_name === 'string' ? payload.repository.full_name : '';
  if (!fullName) return 401;

  const rows = await query<RepoRow>(
    `${ROW_SELECT} WHERE g.github_repo_bidx = $1 AND g.auto_deploy = true AND g.webhook_secret IS NOT NULL`,
    [blindIndex(fullName)],
  );
  const verified = rows.rows.filter((r) => {
    try {
      return signatureMatches(decryptField(r.webhook_secret!), rawBody, signatureHeader);
    } catch {
      return false;
    }
  });
  if (verified.length === 0) return 401;

  const ref = typeof payload.ref === 'string' ? payload.ref : '';
  const sha = typeof payload.after === 'string' ? payload.after.toLowerCase() : '';
  if (payload.deleted === true || !SHA_RE.test(sha) || ZERO_SHA.test(sha)) return 200;

  const toDeploy = verified.filter((r) =>
    ref === `refs/heads/${r.default_branch}` && r.project_status === 'active' && r.auto_deploy_target !== null);
  if (toDeploy.length === 0) return 200;

  for (const r of toDeploy) {
    logger.info('Auto-deploy push received', { projectId: r.project_id, delivery, sha: sha.slice(0, 7) });
    setImmediate(() => {
      triggerAutoDeploy(r.project_id, r.auto_deploy_target!, sha)
        .catch((err) => logger.warn('Auto-deploy failed to start', { projectId: r.project_id, message: (err as Error).message }));
    });
  }
  return 202;
}

/** Deploy the branch head for this push, or remember it if a deploy is already running. */
async function triggerAutoDeploy(projectId: string, target: DeploymentTarget, sha: string): Promise<void> {
  const owner = await queryOne<{ user_id: string }>(
    "SELECT user_id FROM projects WHERE id = $1 AND status = 'active'",
    [projectId],
  );
  if (!owner) return;
  const userId = owner.user_id;

  const active = await deploymentRepository.findActive(projectId);
  if (active) {
    if (Date.now() - new Date(active.updatedAt).getTime() < STALE_MS) {
      await rememberPending(projectId, sha);
      return;
    }
    await deploymentRepository.update(active.id, { status: 'failed', error: 'Timed out (no progress for 30 minutes)' });
  }

  const message = `Auto-deploy triggered by push ${sha.slice(0, 7)}`;
  if (target === 'managed') {
    if (!isManagedHostingConfigured()) {
      logger.warn('Auto-deploy skipped: CloudOne hosting is not configured', { projectId });
      return;
    }
    try {
      const deployment = await startManagedDeploy(userId, projectId);
      await deploymentRepository.addLog(deployment.id, message).catch(() => {});
    } catch (err) {
      // Another deploy started in between: deploy this push after it.
      if (err instanceof ApiError && err.statusCode === 409) { await rememberPending(projectId, sha); return; }
      throw err;
    }
    return;
  }

  const vm = await vmRepository.get(userId);
  if (!vm || vm.status !== 'connected') {
    logger.warn('Auto-deploy skipped: VM is not connected', { projectId });
    return;
  }
  const version = await deploymentRepository.getNextVersion(projectId);
  const deployment = await deploymentRepository.create({ projectId, userId, version, target: 'vm' });
  await deploymentRepository.addLog(deployment.id, message).catch(() => {});
  deployToVM(deployment.id, projectId, userId).catch(() => {});
}

async function rememberPending(projectId: string, sha: string): Promise<void> {
  await query('UPDATE git_repositories SET pending_sha = $2 WHERE project_id = $1 AND auto_deploy = true', [projectId, sha]);
  // The running deploy may have finished between the check and the write.
  if (!(await deploymentRepository.findActive(projectId))) await runPendingAutoDeploy(projectId);
}

/**
 * Called when a managed or VM deploy finishes: if a push arrived meanwhile, deploy once more.
 * Best-effort; never throws.
 */
export async function runPendingAutoDeploy(projectId: string): Promise<void> {
  try {
    const row = await queryOne<{ pending_sha: string | null; auto_deploy: boolean; auto_deploy_target: DeploymentTarget | null }>(
      'SELECT pending_sha, auto_deploy, auto_deploy_target FROM git_repositories WHERE project_id = $1',
      [projectId],
    );
    if (!row?.pending_sha) return;
    // Compare-and-clear so two finishing flows can't both start the same pending deploy.
    const claimed = await query('UPDATE git_repositories SET pending_sha = NULL WHERE project_id = $1 AND pending_sha = $2', [projectId, row.pending_sha]);
    if (!claimed.rowCount || !row.auto_deploy || !row.auto_deploy_target) return;
    await triggerAutoDeploy(projectId, row.auto_deploy_target, row.pending_sha);
  } catch (err) {
    logger.warn('Pending auto-deploy failed to start', { projectId, message: (err as Error).message });
  }
}

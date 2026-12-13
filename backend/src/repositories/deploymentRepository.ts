import { query, queryOne } from '../db/query';
import { encryptField, decryptField } from '../utils/crypto';

export type DeploymentStatus = 'pending' | 'building' | 'running' | 'failed' | 'stopped';
export type DeploymentTarget = 'vm' | 'managed';

export interface Deployment {
  id: string;
  projectId: string;
  userId: string;
  version: number;
  status: DeploymentStatus;
  url: string | null;
  containerId: string | null;
  port: number | null;
  error: string | null;
  branch: string | null;
  commitSha: string | null;
  commitMessage: string | null;
  target: DeploymentTarget;
  slug: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface DeploymentRow {
  id: string;
  project_id: string;
  user_id: string;
  version: number;
  status: DeploymentStatus;
  url: string | null;
  container_id: string | null;
  port: number | null;
  error: string | null;
  branch: string | null;
  commit_sha: string | null;
  commit_message: string | null;
  target: DeploymentTarget | null;
  slug: string | null;
  created_at: Date;
  updated_at: Date;
}

function rowToDeployment(r: DeploymentRow): Deployment {
  return {
    id: r.id, projectId: r.project_id, userId: r.user_id,
    version: r.version, status: r.status, url: r.url == null ? null : decryptField(r.url),
    containerId: r.container_id, port: r.port, error: r.error,
    branch: r.branch ?? null, commitSha: r.commit_sha ?? null, commitMessage: r.commit_message ?? null,
    target: r.target === 'managed' ? 'managed' : 'vm', slug: r.slug ?? null,
    createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export const deploymentRepository = {
  async promote(id: string, url: string, container: string, port: number) {
    const r = await query<{ id: string }>(
      `WITH candidate AS (UPDATE deployments SET status='running',url=$2,container_id=$3,port=$4,error=NULL,updated_at=NOW()
        WHERE id=$1 AND status='building' RETURNING project_id,id),
        retired AS (UPDATE deployments d SET status='stopped',updated_at=NOW() FROM candidate c
        WHERE d.project_id=c.project_id AND d.id<>c.id AND d.status='running')
        SELECT id FROM candidate`,
      [id, encryptField(url), container, port],
    );
    if (!r.rowCount) throw new Error('Deployment no longer owns the promotion.');
  },
  async acquireLease(projectId: string, id: string) {
    const result = await query(
      `INSERT INTO deployment_leases(project_id,deployment_id,expires_at) VALUES($1,$2,NOW()+interval '30 minutes')
       ON CONFLICT(project_id) DO UPDATE SET deployment_id=EXCLUDED.deployment_id,expires_at=EXCLUDED.expires_at
       WHERE deployment_leases.expires_at < NOW() RETURNING deployment_id`,
      [projectId, id],
    );
    if (!result.rowCount) throw new Error('Another deployment is active for this project.');
    async function renew() {
      const r = await query(
        `WITH owned AS (UPDATE deployment_leases SET expires_at=NOW()+interval '30 minutes'
         WHERE project_id=$1 AND deployment_id=$2 RETURNING deployment_id)
         UPDATE deployments SET updated_at=NOW() FROM owned
         WHERE id=owned.deployment_id AND status IN ('building','pending') RETURNING id`,
        [projectId, id],
      );
      if (!r.rowCount) throw new Error('Deployment is no longer active.');
    }
    const heartbeat = setInterval(() => {
      void renew().catch(() => {});
    }, 60000);
    heartbeat.unref();
    return {
      renew,
      async release() {
        clearInterval(heartbeat);
        await query('DELETE FROM deployment_leases WHERE project_id=$1 AND deployment_id=$2', [projectId, id]);
      },
    };
  },
  async claimRepair(id: string): Promise<number | null> {
    const row = await queryOne<{ repair_attempts: number }>(
      `UPDATE deployments SET repair_attempts=repair_attempts+1, updated_at=NOW()
       WHERE id=$1 AND status='building' AND repair_attempts<5 RETURNING repair_attempts`,
      [id],
    );
    return row?.repair_attempts ?? null;
  },
  async create(data: {
    projectId: string;
    userId: string;
    version: number;
    target?: DeploymentTarget;
    slug?: string | null;
  }): Promise<Deployment> {
    const row = await queryOne<DeploymentRow>(
      `INSERT INTO deployments (project_id, user_id, version, target, slug)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [data.projectId, data.userId, data.version, data.target ?? 'vm', data.slug ?? null],
    );
    if (!row) throw new Error('Failed to create deployment');
    return rowToDeployment(row);
  },

  async update(
    id: string,
    data: Partial<{
      status: DeploymentStatus;
      url: string;
      containerId: string;
      port: number;
      error: string;
    }>,
  ): Promise<Deployment | null> {
    const row = await queryOne<DeploymentRow>(
      `UPDATE deployments SET
         status       = COALESCE($2, status),
         url          = COALESCE($3, url),
         container_id = COALESCE($4, container_id),
         port         = COALESCE($5, port),
         error        = COALESCE($6, error),
         updated_at   = NOW()
       WHERE id = $1 RETURNING *`,
      [id, data.status ?? null, data.url != null ? encryptField(data.url) : null, data.containerId ?? null, data.port ?? null, data.error ?? null],
    );
    return row ? rowToDeployment(row) : null;
  },

  async findByProject(projectId: string): Promise<Deployment[]> {
    const result = await query<DeploymentRow>(
      'SELECT * FROM deployments WHERE project_id = $1 ORDER BY version DESC',
      [projectId],
    );
    return result.rows.map(rowToDeployment);
  },

  async findById(id: string): Promise<Deployment | null> {
    const row = await queryOne<DeploymentRow>('SELECT * FROM deployments WHERE id = $1', [id]);
    return row ? rowToDeployment(row) : null;
  },

  /** A deployment of this project that is still pending or building, if any. */
  async findActive(projectId: string): Promise<Deployment | null> {
    const row = await queryOne<DeploymentRow>(
      `SELECT * FROM deployments WHERE project_id = $1 AND status IN ('pending', 'building')
       ORDER BY created_at DESC LIMIT 1`,
      [projectId],
    );
    return row ? rowToDeployment(row) : null;
  },

  async findRunning(projectId: string): Promise<Deployment | null> {
    const row = await queryOne<DeploymentRow>(
      `SELECT * FROM deployments WHERE project_id = $1 AND status = 'running'
       ORDER BY version DESC LIMIT 1`,
      [projectId],
    );
    return row ? rowToDeployment(row) : null;
  },

  async getNextVersion(projectId: string): Promise<number> {
    const row = await queryOne<{ max: number | null }>(
      'SELECT MAX(version) as max FROM deployments WHERE project_id = $1',
      [projectId],
    );
    return (row?.max ?? 0) + 1;
  },

  async addLog(deploymentId: string, message: string): Promise<void> {
    await query('INSERT INTO deployment_logs (deployment_id, message) VALUES ($1, $2)', [deploymentId, message]);
  },

  async getLogs(deploymentId: string): Promise<Array<{ message: string; createdAt: Date }>> {
    const result = await query<{ message: string; created_at: Date }>(
      'SELECT message, created_at FROM deployment_logs WHERE deployment_id = $1 ORDER BY created_at ASC',
      [deploymentId],
    );
    return result.rows.map((r) => ({ message: r.message, createdAt: r.created_at }));
  },

  /** Record which branch/commit a deployment was built from. */
  async setSource(id: string, branch: string, commitSha: string, commitMessage: string): Promise<void> {
    await query(
      'UPDATE deployments SET branch = $2, commit_sha = $3, commit_message = $4, updated_at = NOW() WHERE id = $1',
      [id, branch, commitSha, commitMessage.slice(0, 300)],
    );
  },

  // Find all ports currently in use by running deployments
  async getUsedPorts(): Promise<Set<number>> {
    const result = await query<{ port: number }>(
      `SELECT port FROM deployments WHERE status = 'running' AND port IS NOT NULL`,
    );
    return new Set(result.rows.map((r) => r.port));
  },

  /** Host ports held by running managed (CloudOne-hosted) deployments. */
  async findRunningManagedPorts(): Promise<number[]> {
    const result = await query<{ port: number }>(
      `SELECT port FROM deployments WHERE target = 'managed' AND status = 'running' AND port IS NOT NULL`,
    );
    return result.rows.map((r) => r.port);
  },
};

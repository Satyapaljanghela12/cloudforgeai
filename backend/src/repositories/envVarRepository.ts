import { query } from '../db/query';
import { encrypt, decrypt } from '../utils/crypto';

/**
 * Per-project environment variables. Values are encrypted at rest.
 * list() never returns values (the UI shows them masked); getDecrypted()
 * is for the deploy pipeline only.
 */

export interface EnvVarSummary {
  key: string;
  updatedAt: Date;
}

/** POSIX-style env var name: letters, digits, underscore; not starting with a digit. */
export const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const envVarRepository = {
  async list(projectId: string): Promise<EnvVarSummary[]> {
    const res = await query<{ key: string; updated_at: Date }>(
      'SELECT key, updated_at FROM project_env_vars WHERE project_id = $1 ORDER BY key',
      [projectId]
    );
    return res.rows.map(r => ({ key: r.key, updatedAt: r.updated_at }));
  },

  async upsert(projectId: string, key: string, value: string): Promise<void> {
    await query(
      `INSERT INTO project_env_vars (project_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (project_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
      [projectId, key, encrypt(value)]
    );
  },

  async remove(projectId: string, key: string): Promise<void> {
    await query('DELETE FROM project_env_vars WHERE project_id = $1 AND key = $2', [projectId, key]);
  },

  async getDecrypted(projectId: string): Promise<Record<string, string>> {
    const res = await query<{ key: string; value: string }>(
      'SELECT key, value FROM project_env_vars WHERE project_id = $1',
      [projectId]
    );
    const out: Record<string, string> = {};
    for (const r of res.rows) out[r.key] = decrypt(r.value);
    return out;
  },
};

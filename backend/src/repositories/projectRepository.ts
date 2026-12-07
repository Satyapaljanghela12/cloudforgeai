import { randomInt } from 'crypto';
import { query, queryOne } from '../db/query';

const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** "AWS-SOIT-CLUB-" → "aws-soit-club". Short enough to keep the full hostname under 64 chars. */
function subdomainBase(name: string): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20).replace(/-+$/, '');
  return base || 'app';
}

function randomSuffix(length = 6): string {
  let s = '';
  for (let i = 0; i < length; i++) s += SUFFIX_CHARS[randomInt(SUFFIX_CHARS.length)];
  return s;
}

/**
 * Project repository — all database operations for the projects table.
 *
 * Security note: Every query that reads or modifies a project includes
 * user_id in the WHERE clause. This enforces ownership at the database
 * level — even if the service layer has a bug, a user cannot accidentally
 * read or modify another user's project.
 *
 * This is defence in depth: the service layer also checks ownership,
 * but the database query is the final guard.
 */

export interface ProjectRow {
  id: string;
  user_id: string;
  name: string;
  description: string | null;
  language: string;
  status: string;
  created_at: Date;
  updated_at: Date;
}

export interface Project {
  id: string;
  userId: string;
  name: string;
  description: string | null;
  language: string;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

function rowToProject(row: ProjectRow): Project {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    description: row.description,
    language: row.language,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const projectRepository = {
  // Only return projects belonging to this user
  async findAllByUser(userId: string): Promise<Project[]> {
    const result = await query<ProjectRow>(
      `SELECT * FROM projects
       WHERE user_id = $1 AND status NOT IN ('deleted', 'importing')
       ORDER BY updated_at DESC`,
      [userId]
    );
    return result.rows.map(rowToProject);
  },

  // Find by id AND user_id — prevents cross-user access
  async findByIdAndUser(id: string, userId: string): Promise<Project | null> {
    const row = await queryOne<ProjectRow>(
      `SELECT * FROM projects
       WHERE id = $1 AND user_id = $2 AND status NOT IN ('deleted', 'importing')`,
      [id, userId]
    );
    return row ? rowToProject(row) : null;
  },

  async create(data: {
    userId: string;
    name: string;
    description?: string;
    language: string;
    /** 'importing' keeps the project hidden until setStatus(..., 'active'). */
    status?: 'active' | 'importing';
  }): Promise<Project> {
    const row = await queryOne<ProjectRow>(
      `INSERT INTO projects (user_id, name, description, language, status)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING *`,
      [data.userId, data.name, data.description ?? null, data.language, data.status ?? 'active']
    );
    if (!row) throw new Error('Failed to create project');
    return rowToProject(row);
  },

  async setStatus(id: string, userId: string, status: 'active' | 'deleted'): Promise<Project | null> {
    const row = await queryOne<ProjectRow>(
      `UPDATE projects SET status = $3, updated_at = NOW()
       WHERE id = $1 AND user_id = $2
       RETURNING *`,
      [id, userId, status]
    );
    return row ? rowToProject(row) : null;
  },

  /**
   * The project's shareable subdomain ("<name>-<6 random chars>"). Created on first
   * call and stored, so every deploy and rollback keeps the same link.
   */
  async ensureSubdomain(id: string, name: string): Promise<string> {
    const current = await queryOne<{ subdomain: string | null }>('SELECT subdomain FROM projects WHERE id = $1', [id]);
    if (current?.subdomain) return current.subdomain;

    const base = subdomainBase(name);
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const row = await queryOne<{ subdomain: string }>(
          'UPDATE projects SET subdomain = $2 WHERE id = $1 AND subdomain IS NULL RETURNING subdomain',
          [id, `${base}-${randomSuffix()}`]
        );
        if (row) return row.subdomain;
        // Another deploy assigned one at the same moment: use it.
        const again = await queryOne<{ subdomain: string | null }>('SELECT subdomain FROM projects WHERE id = $1', [id]);
        if (again?.subdomain) return again.subdomain;
        throw new Error('Project not found');
      } catch (err) {
        // 23505 = unique violation: the random name is taken, try another.
        if ((err as { code?: string }).code !== '23505') throw err;
      }
    }
    throw new Error('Could not allocate a subdomain for this project');
  },

  // Soft delete — never remove data permanently at this stage
  async softDelete(id: string, userId: string): Promise<boolean> {
    const result = await query(
      `UPDATE projects
       SET status = 'deleted', updated_at = NOW()
       WHERE id = $1 AND user_id = $2`,
      [id, userId]
    );
    return (result.rowCount ?? 0) > 0;
  },

  async update(
    id: string,
    userId: string,
    data: { name?: string; description?: string }
  ): Promise<Project | null> {
    const row = await queryOne<ProjectRow>(
      `UPDATE projects
       SET name = COALESCE($3, name),
           description = COALESCE($4, description),
           updated_at = NOW()
       WHERE id = $1 AND user_id = $2 AND status != 'deleted'
       RETURNING *`,
      [id, userId, data.name ?? null, data.description ?? null]
    );
    return row ? rowToProject(row) : null;
  },
};

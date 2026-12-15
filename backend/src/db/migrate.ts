import type { PoolClient } from 'pg';
import { pool } from './pool';
import { logger } from '../utils/logger';

/**
 * Minimal migration system.
 *
 * Why migrations instead of running raw SQL manually?
 * - Schema changes are version-controlled alongside code
 * - Every environment (dev, staging, prod) applies the exact same changes
 * - You can see the full history of how the schema evolved
 * - No "I forgot to run that ALTER TABLE" bugs
 *
 * Why not use an ORM like Prisma or TypeORM?
 * ORMs are convenient but they abstract away SQL in ways that make it
 * hard to understand what queries are actually running. For a platform
 * that needs to understand its own infrastructure, writing SQL directly
 * is more valuable for learning and debugging.
 *
 * This is a simple sequential migration runner:
 * 1. Create a `migrations` table if it doesn't exist
 * 2. Check which migrations have already been applied
 * 3. Run pending ones in order
 * 4. Record each one so it never runs twice
 *
 * Interview point: Production systems use tools like Flyway, Liquibase,
 * or node-pg-migrate. This hand-rolled version demonstrates the concept.
 */

interface Migration {
  id: string;      // e.g. "001_create_users"
  sql: string;
}

/**
 * Enable row level security on every table in the public schema. With RLS on and no
 * policies, roles that don't own the tables (e.g. Supabase anon/authenticated via the
 * REST API) get no rows. The backend connects as the table owner, so it is unaffected.
 * Idempotent: enabling RLS on a table that already has it is a no-op.
 */
const ENABLE_RLS_SQL = `
  DO $$
  DECLARE t text;
  BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
      EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    END LOOP;
  END
  $$;
`;

// ── Migrations — add new ones at the END only ─────────────────────────────────

const migrations: Migration[] = [
  {
    id: '001_create_users',
    sql: `
      CREATE TABLE IF NOT EXISTS users (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email       TEXT NOT NULL UNIQUE,
        password    TEXT NOT NULL,
        name        TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS users_email_idx ON users (email);
    `,
  },
  {
    id: '002_create_projects',
    sql: `
      CREATE TABLE IF NOT EXISTS projects (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name        TEXT NOT NULL,
        description TEXT,
        language    TEXT NOT NULL DEFAULT 'javascript',
        status      TEXT NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'archived', 'deleted')),
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS projects_user_id_idx ON projects (user_id);
    `,
  },
  {
    id: '003_create_project_files',
    sql: `
      CREATE TABLE IF NOT EXISTS project_files (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        path        TEXT NOT NULL,
        name        TEXT NOT NULL,
        content     TEXT NOT NULL DEFAULT '',
        is_directory BOOLEAN NOT NULL DEFAULT FALSE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        -- A project cannot have two files at the same path
        UNIQUE (project_id, path)
      );

      CREATE INDEX IF NOT EXISTS project_files_project_id_idx ON project_files (project_id);
    `,
  },
  {
    id: '004_create_ai_conversations',
    sql: `
      CREATE TABLE IF NOT EXISTS ai_conversations (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS ai_conversations_project_id_idx
        ON ai_conversations (project_id);

      CREATE TABLE IF NOT EXISTS ai_messages (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
        content         TEXT NOT NULL DEFAULT '',
        tool_calls      JSONB,
        tool_call_id    TEXT,
        tool_name       TEXT,
        created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS ai_messages_conversation_id_idx
        ON ai_messages (conversation_id);
    `,
  },
  {
    id: '005_create_code_embeddings',
    sql: `
      -- Enable pgvector extension (pre-installed on Supabase)
      CREATE EXTENSION IF NOT EXISTS vector;

      -- Stores chunked file content with its vector embedding.
      -- Each row = one chunk of a file (e.g. a function, a class, or a paragraph).
      -- The embedding column holds a 1536-dim vector (text-embedding-3-small).
      CREATE TABLE IF NOT EXISTS code_embeddings (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        file_id     UUID NOT NULL REFERENCES project_files(id) ON DELETE CASCADE,
        file_path   TEXT NOT NULL,
        chunk_index INTEGER NOT NULL,
        content     TEXT NOT NULL,
        -- 1536 dimensions for text-embedding-3-small
        -- 3072 dimensions for text-embedding-3-large
        embedding   vector(1536),
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),

        UNIQUE (file_id, chunk_index)
      );

      -- IVFFlat index for fast approximate nearest-neighbour search.
      -- lists=100 is a good default for up to ~1M vectors.
      -- Use cosine distance (most reliable for text embeddings).
      CREATE INDEX IF NOT EXISTS code_embeddings_vector_idx
        ON code_embeddings
        USING ivfflat (embedding vector_cosine_ops)
        WITH (lists = 100);

      CREATE INDEX IF NOT EXISTS code_embeddings_project_id_idx
        ON code_embeddings (project_id);
    `,
  },
  {
    id: '006_create_github_tables',
    sql: `
      -- Stores the GitHub OAuth token for a user.
      -- One token per user — if they reconnect, it overwrites.
      -- The access_token is stored as plain text here.
      -- In production, encrypt it with AES before storing.
      CREATE TABLE IF NOT EXISTS github_connections (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        github_id    TEXT NOT NULL,
        github_login TEXT NOT NULL,
        access_token TEXT NOT NULL,
        avatar_url   TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      -- Links a CloudOne project to a GitHub repository.
      -- Stores the repo URL and default branch for push/pull.
      CREATE TABLE IF NOT EXISTS git_repositories (
        id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id     UUID NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
        github_repo    TEXT NOT NULL,
        default_branch TEXT NOT NULL DEFAULT 'main',
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    id: '007_create_deployments',
    sql: `
      CREATE TABLE IF NOT EXISTS deployments (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id   UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        version      INTEGER NOT NULL DEFAULT 1,
        status       TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','building','running','failed','stopped')),
        url          TEXT,
        container_id TEXT,
        port         INTEGER,
        error        TEXT,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS deployments_project_id_idx ON deployments (project_id);
      CREATE INDEX IF NOT EXISTS deployments_user_id_idx    ON deployments (user_id);

      CREATE TABLE IF NOT EXISTS deployment_logs (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        deployment_id UUID NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
        message       TEXT NOT NULL,
        created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX IF NOT EXISTS deployment_logs_deployment_id_idx
        ON deployment_logs (deployment_id);
    `,
  },
  {
    id: '008_create_vm_connections',
    sql: `
      -- Stores the user's AWS VM (EC2) connection details.
      -- One VM per user. The SSH private key is stored as text here;
      -- in production it would be encrypted with AES-256 before storage.
      CREATE TABLE IF NOT EXISTS vm_connections (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id      UUID NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        host         TEXT NOT NULL,
        port         INTEGER NOT NULL DEFAULT 22,
        username     TEXT NOT NULL DEFAULT 'ec2-user',
        private_key  TEXT NOT NULL,
        status       TEXT NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending','connected','failed')),
        last_checked TIMESTAMPTZ,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    id: '009_github_import_and_env_vars',
    sql: `
      -- Where a project came from. 'ide' = created in CloudOne, 'github' = imported repo.
      -- Imported projects deploy straight from GitHub (a fresh archive of the branch).
      ALTER TABLE git_repositories
        ADD COLUMN IF NOT EXISTS source           TEXT NOT NULL DEFAULT 'ide',
        ADD COLUMN IF NOT EXISTS framework        TEXT,
        ADD COLUMN IF NOT EXISTS root_directory   TEXT NOT NULL DEFAULT '';

      -- Which commit each deployment was built from (shown like Vercel's "Source").
      ALTER TABLE deployments
        ADD COLUMN IF NOT EXISTS branch          TEXT,
        ADD COLUMN IF NOT EXISTS commit_sha      TEXT,
        ADD COLUMN IF NOT EXISTS commit_message  TEXT;

      -- Per-project environment variables. value is AES-256-GCM encrypted.
      CREATE TABLE IF NOT EXISTS project_env_vars (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id  UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        key         TEXT NOT NULL,
        value       TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (project_id, key)
      );
      CREATE INDEX IF NOT EXISTS project_env_vars_project_id_idx ON project_env_vars (project_id);
    `,
  },
  {
    id: '010_project_importing_status',
    sql: `
      -- 'importing' = GitHub import in progress. Hidden from the dashboard and API
      -- until the import finishes and the status flips to 'active'.
      ALTER TABLE projects DROP CONSTRAINT IF EXISTS projects_status_check;
      ALTER TABLE projects ADD CONSTRAINT projects_status_check
        CHECK (status IN ('active', 'archived', 'deleted', 'importing'));
    `,
  },
  {
    // Held only while an import is creating its project, so two concurrent imports
    // of the same repo can't both create one. Released when the import ends.
    id: '011_import_locks',
    sql: `
      CREATE TABLE IF NOT EXISTS import_locks (
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        repo_key    TEXT NOT NULL,
        created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (user_id, repo_key)
      );
    `,
  },
  {
    // Shareable hostname per project, e.g. "aws-soit-club-x7k2p9". Assigned on the
    // first deploy and kept for every later deploy and rollback, so the link never changes.
    id: '012_project_subdomain',
    sql: `
      ALTER TABLE projects ADD COLUMN IF NOT EXISTS subdomain TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS projects_subdomain_idx ON projects (subdomain);
    `,
  },
  {
    id: '013_project_domains',
    sql: `
      CREATE TABLE project_domains (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        hostname TEXT NOT NULL,
        token TEXT NOT NULL,
        vm_host TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','provisioning','active')),
        UNIQUE(project_id, hostname)
      );
      CREATE UNIQUE INDEX project_domains_verified_host ON project_domains(hostname)
        WHERE status <> 'pending';
    `,
  },
  {
    id: '014_deployment_repair_attempts',
    sql: 'ALTER TABLE deployments ADD COLUMN IF NOT EXISTS repair_attempts smallint NOT NULL DEFAULT 0 CHECK (repair_attempts BETWEEN 0 AND 5)',
  },
  {
    id: '015_deployment_lease',
    sql: `CREATE TABLE deployment_leases (
      project_id uuid PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
      deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
      expires_at timestamptz NOT NULL)`,
  },
  {
    // Sensitive columns are now stored AES-256-GCM encrypted (see utils/crypto.ts and
    // db/encryptExisting.ts). port becomes TEXT so it can hold ciphertext; the repo name
    // gets a blind index (keyed hash) so lookups still work without the plaintext.
    id: '016_encrypt_sensitive_columns',
    sql: `
      ALTER TABLE vm_connections ALTER COLUMN port DROP DEFAULT;
      ALTER TABLE vm_connections ALTER COLUMN port TYPE TEXT USING port::text;
      ALTER TABLE git_repositories ADD COLUMN IF NOT EXISTS github_repo_bidx TEXT;
      CREATE INDEX IF NOT EXISTS git_repositories_repo_bidx_idx ON git_repositories (github_repo_bidx);
    `,
  },
  {
    id: '017_enable_rls',
    sql: ENABLE_RLS_SQL,
  },
  {
    // Where a deployment runs: 'vm' = the user's own EC2 VM, 'managed' = CloudOne hosting.
    // Existing rows stay 'vm'. slug is the DNS label used for managed deployments.
    id: '018_deployment_target',
    sql: `
      ALTER TABLE deployments ADD COLUMN IF NOT EXISTS target TEXT NOT NULL DEFAULT 'vm' CHECK (target IN ('vm','managed'));
      ALTER TABLE deployments ADD COLUMN IF NOT EXISTS slug TEXT;
    `,
  },
  {
    // GitHub push-to-deploy. webhook_secret holds an encryptField envelope.
    // pending_sha: latest push received while a deploy was running (deployed once it finishes).
    // auto_deploy_asked: auto-deploy was already offered/enabled once, so manual deploys
    // never turn it back on after the user switched it off.
    id: '019_auto_deploy',
    sql: `
      ALTER TABLE git_repositories
        ADD COLUMN IF NOT EXISTS auto_deploy        BOOLEAN NOT NULL DEFAULT false,
        ADD COLUMN IF NOT EXISTS webhook_id         BIGINT,
        ADD COLUMN IF NOT EXISTS webhook_secret     TEXT,
        ADD COLUMN IF NOT EXISTS auto_deploy_target TEXT CHECK (auto_deploy_target IN ('vm','managed')),
        ADD COLUMN IF NOT EXISTS pending_sha        TEXT,
        ADD COLUMN IF NOT EXISTS auto_deploy_asked  BOOLEAN NOT NULL DEFAULT false;
    `,
  },
];

// ── Migration runner ──────────────────────────────────────────────────────────

export async function runMigrations(): Promise<void> {
  const client = await pool.connect();

  try {
    // Ensure migrations tracking table exists
    await client.query(`
      CREATE TABLE IF NOT EXISTS migrations (
        id          TEXT PRIMARY KEY,
        applied_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    // Fetch already-applied migrations
    const { rows: applied } = await client.query<{ id: string }>(
      'SELECT id FROM migrations ORDER BY applied_at'
    );
    const appliedIds = new Set(applied.map((r) => r.id));

    // Run pending migrations in a transaction each
    for (const migration of migrations) {
      if (appliedIds.has(migration.id)) {
        continue;
      }

      logger.info(`Applying migration: ${migration.id}`);

      await client.query('BEGIN');
      try {
        await client.query(migration.sql);
        await client.query('INSERT INTO migrations (id) VALUES ($1)', [migration.id]);
        await client.query('COMMIT');
        logger.info(`Migration applied: ${migration.id}`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    }

    await enableRowLevelSecurity(client);

    logger.info('All migrations up to date');
  } finally {
    client.release();
  }
}

/** Runs after every migration pass so tables added later are covered too. */
async function enableRowLevelSecurity(client: PoolClient): Promise<void> {
  await client.query(ENABLE_RLS_SQL);
}

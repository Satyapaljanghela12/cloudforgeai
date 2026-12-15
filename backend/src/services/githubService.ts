import axios from 'axios';
import { createHash } from 'node:crypto';
import { config } from '../config/env';
import { query, queryOne } from '../db/query';
import { logger } from '../utils/logger';
import { encryptField, decryptField, blindIndex } from '../utils/crypto';

/**
 * GitHub OAuth service.
 *
 * OAuth flow:
 * 1. Frontend sends user to GET /api/github/connect
 * 2. Backend redirects to GitHub with client_id + scope
 * 3. User approves on GitHub
 * 4. GitHub redirects to /api/github/callback?code=xxx
 * 5. Backend exchanges code for access_token (server-side, never browser)
 * 6. Backend fetches user profile, stores token in DB
 * 7. Backend redirects frontend back to the IDE
 *
 * Why server-side OAuth?
 * The access_token grants full GitHub access. If it were handled
 * client-side (implicit flow), it would be visible in the browser
 * history and localStorage. Server-side authorization code flow
 * keeps the token entirely on the backend.
 *
 * Scope: repo — allows creating repos and pushing code.
 */

export interface GitHubUser {
  id: string;
  login: string;
  avatarUrl: string | null;
  accessToken: string;
}

export const githubService = {
  /**
   * Step 1 — Build the GitHub authorization URL.
   * The state param prevents CSRF — we encode the userId so we know
   * whose account to link when the callback arrives.
   */
  /**
   * returnTo: where to send the user after connecting ('/dashboard' or '/settings').
   * switchAccount: show GitHub's account picker so the user can connect a different account.
   */
  getAuthorizationUrl(userId: string, opts: { returnTo?: string; switchAccount?: boolean } = {}): string {
    const returnTo = opts.returnTo === '/settings' ? '/settings' : '/dashboard';
    const state = Buffer.from(JSON.stringify({ userId, ts: Date.now(), returnTo })).toString('base64url');
    const params = new URLSearchParams({
      client_id: config.githubClientId,
      redirect_uri: config.githubCallbackUrl,
      scope: 'repo user:email',
      state,
    });
    if (opts.switchAccount) params.set('prompt', 'select_account');
    return `https://github.com/login/oauth/authorize?${params}`;
  },

  /**
   * Step 2 — Exchange code for access token.
   */
  async exchangeCode(code: string): Promise<string> {
    const res = await axios.post<{ access_token?: string; error?: string }>(
      'https://github.com/login/oauth/access_token',
      {
        client_id: config.githubClientId,
        client_secret: config.githubClientSecret,
        code,
        redirect_uri: config.githubCallbackUrl,
      },
      { headers: { Accept: 'application/json' } },
    );

    if (res.data.error || !res.data.access_token) {
      throw new Error(`GitHub OAuth error: ${res.data.error ?? 'no token returned'}`);
    }

    return res.data.access_token;
  },

  /**
   * Step 3 — Fetch the GitHub user profile.
   */
  async getGitHubUser(accessToken: string): Promise<{ id: string; login: string; avatarUrl: string }> {
    const res = await axios.get<{ id: number; login: string; avatar_url: string }>('https://api.github.com/user', {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    return {
      id: String(res.data.id),
      login: res.data.login,
      avatarUrl: res.data.avatar_url,
    };
  },

  /**
   * Save or update the GitHub connection for a user.
   */
  async saveConnection(
    userId: string,
    accessToken: string,
    githubId: string,
    githubLogin: string,
    avatarUrl: string,
  ): Promise<void> {
    await query(
      `INSERT INTO github_connections (user_id, github_id, github_login, access_token, avatar_url)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         github_id    = EXCLUDED.github_id,
         github_login = EXCLUDED.github_login,
         access_token = EXCLUDED.access_token,
         avatar_url   = EXCLUDED.avatar_url,
         updated_at   = NOW()`,
      [userId, githubId, githubLogin, encryptField(accessToken), avatarUrl],
    );
    logger.info('GitHub connection saved', { userId, githubLogin });
  },

  async getConnection(userId: string): Promise<GitHubUser | null> {
    const row = await queryOne<{
      github_id: string;
      github_login: string;
      access_token: string;
      avatar_url: string | null;
    }>('SELECT github_id, github_login, access_token, avatar_url FROM github_connections WHERE user_id = $1', [
      userId,
    ]);
    if (!row) return null;
    return {
      id: row.github_id,
      login: row.github_login,
      accessToken: decryptField(row.access_token),
      avatarUrl: row.avatar_url,
    };
  },

  async disconnect(userId: string): Promise<void> {
    await query('DELETE FROM github_connections WHERE user_id = $1', [userId]);
  },

  /**
   * Create a new GitHub repository for the user.
   */
  async createRepo(
    accessToken: string,
    name: string,
    description: string,
    isPrivate: boolean,
  ): Promise<{ fullName: string; cloneUrl: string; defaultBranch: string }> {
    const res = await axios.post<{
      full_name: string;
      clone_url: string;
      default_branch: string;
    }>(
      'https://api.github.com/user/repos',
      { name, description, private: isPrivate, auto_init: false },
      { headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json' } },
    );
    return {
      fullName: res.data.full_name,
      cloneUrl: res.data.clone_url,
      defaultBranch: res.data.default_branch ?? 'main',
    };
  },

  /**
   * Save a project→repo link.
   */
  async linkRepo(projectId: string, githubRepo: string, defaultBranch: string): Promise<void> {
    await query(
      `INSERT INTO git_repositories (project_id, github_repo, github_repo_bidx, default_branch)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (project_id) DO UPDATE SET
         github_repo      = EXCLUDED.github_repo,
         github_repo_bidx = EXCLUDED.github_repo_bidx,
         default_branch   = EXCLUDED.default_branch,
         updated_at       = NOW()`,
      [projectId, encryptField(githubRepo), blindIndex(githubRepo), defaultBranch],
    );
  },

  async getLinkedRepo(projectId: string): Promise<{
    githubRepo: string;
    defaultBranch: string;
    source: 'ide' | 'github';
    framework: string | null;
    rootDirectory: string;
  } | null> {
    const row = await queryOne<{
      github_repo: string;
      default_branch: string;
      source: string;
      framework: string | null;
      root_directory: string;
    }>(
      'SELECT github_repo, default_branch, source, framework, root_directory FROM git_repositories WHERE project_id = $1',
      [projectId],
    );
    if (!row) return null;
    return {
      githubRepo: decryptField(row.github_repo),
      defaultBranch: row.default_branch,
      source: row.source === 'github' ? 'github' : 'ide',
      framework: row.framework,
      rootDirectory: row.root_directory ?? '',
    };
  },

  /** The user's live project (active or still importing) for this repo + root directory, if any. */
  async findImportedProject(userId: string, githubRepo: string, rootDirectory: string): Promise<string | null> {
    const row = await queryOne<{ id: string }>(
      `SELECT p.id FROM projects p JOIN git_repositories g ON g.project_id = p.id
       WHERE p.user_id = $1 AND g.source = 'github' AND p.status IN ('active', 'importing')
         AND g.github_repo_bidx = $2 AND g.root_directory = $3
       ORDER BY p.created_at LIMIT 1`,
      [userId, blindIndex(githubRepo), rootDirectory],
    );
    return row?.id ?? null;
  },

  /** Full names ("owner/repo", lowercased) the user has already imported. */
  async listImportedRepos(userId: string): Promise<Array<{ repo: string; projectId: string }>> {
    const res = await query<{ github_repo: string; github_repo_bidx: string | null; project_id: string }>(
      `SELECT g.github_repo, g.github_repo_bidx, p.id AS project_id
       FROM projects p JOIN git_repositories g ON g.project_id = p.id
       WHERE p.user_id = $1 AND g.source = 'github' AND p.status = 'active'
       ORDER BY p.created_at`,
      [userId],
    );
    // Oldest project wins for each repo, matching the previous DISTINCT ON behaviour.
    const seen = new Set<string>();
    const out: Array<{ repo: string; projectId: string }> = [];
    for (const r of res.rows) {
      const repo = decryptField(r.github_repo);
      const key = r.github_repo_bidx ?? blindIndex(repo);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ repo: repo.toLowerCase(), projectId: r.project_id });
    }
    return out;
  },

  /** Link a project to a repo it was imported from (deploys pull from GitHub). */
  async linkImportedRepo(
    projectId: string,
    githubRepo: string,
    branch: string,
    framework: string,
    rootDirectory: string,
  ): Promise<void> {
    await query(
      `INSERT INTO git_repositories (project_id, github_repo, github_repo_bidx, default_branch, source, framework, root_directory)
       VALUES ($1, $2, $3, $4, 'github', $5, $6)
       ON CONFLICT (project_id) DO UPDATE SET
         github_repo = EXCLUDED.github_repo, github_repo_bidx = EXCLUDED.github_repo_bidx,
         default_branch = EXCLUDED.default_branch,
         source = 'github', framework = EXCLUDED.framework, root_directory = EXCLUDED.root_directory,
         updated_at = NOW()`,
      [projectId, encryptField(githubRepo), blindIndex(githubRepo), branch, framework, rootDirectory],
    );
  },

  // ── Repo browsing for "Import Git Repository" ───────────────────────────────

  /** Repos the user can access (own, collaborator, org), most recently pushed first. */
  async listRepos(accessToken: string): Promise<
    Array<{
      fullName: string;
      name: string;
      owner: string;
      private: boolean;
      defaultBranch: string;
      pushedAt: string | null;
      language: string | null;
      description: string | null;
    }>
  > {
    type R = {
      full_name: string;
      name: string;
      owner: { login: string };
      private: boolean;
      default_branch: string;
      pushed_at: string | null;
      language: string | null;
      description: string | null;
    };
    const all: R[] = [];
    // Up to 300 repos (3 pages); enough for the picker, which also has search.
    for (let page = 1; page <= 3; page++) {
      const res = await axios.get<R[]>('https://api.github.com/user/repos', {
        headers: ghHeaders(accessToken),
        params: { per_page: 100, page, sort: 'pushed', affiliation: 'owner,collaborator,organization_member' },
      });
      all.push(...res.data);
      if (res.data.length < 100) break;
    }
    return all.map((r) => ({
      fullName: r.full_name,
      name: r.name,
      owner: r.owner.login,
      private: r.private,
      defaultBranch: r.default_branch,
      pushedAt: r.pushed_at,
      language: r.language,
      description: r.description,
    }));
  },

  async listBranches(accessToken: string, fullName: string): Promise<string[]> {
    const res = await axios.get<Array<{ name: string }>>(`https://api.github.com/repos/${fullName}/branches`, {
      headers: ghHeaders(accessToken),
      params: { per_page: 100 },
    });
    return res.data.map((b) => b.name);
  },

  /** Latest commit on a branch: what a deploy will build. */
  async getLatestCommit(
    accessToken: string,
    fullName: string,
    branch: string,
  ): Promise<{ sha: string; message: string }> {
    const res = await axios.get<{ sha: string; commit: { message: string } }>(
      `https://api.github.com/repos/${fullName}/commits/${encodeURIComponent(branch)}`,
      { headers: ghHeaders(accessToken) },
    );
    return { sha: res.data.sha, message: res.data.commit.message.split('\n')[0] };
  },

  /** File paths at the repo root (one level), used to detect the framework. */
  async listRootFiles(accessToken: string, fullName: string, branch: string, dir = ''): Promise<string[]> {
    const res = await axios.get<Array<{ name: string; type: string }>>(
      `https://api.github.com/repos/${fullName}/contents/${dir}`,
      { headers: ghHeaders(accessToken), params: { ref: branch } },
    );
    return Array.isArray(res.data) ? res.data.filter((e) => e.type === 'file').map((e) => e.name) : [];
  },

  async getFileText(
    accessToken: string,
    fullName: string,
    branch: string,
    filePath: string,
  ): Promise<string | null> {
    try {
      const res = await axios.get<string>(`https://api.github.com/repos/${fullName}/contents/${filePath}`, {
        headers: { ...ghHeaders(accessToken), Accept: 'application/vnd.github.raw' },
        params: { ref: branch },
        responseType: 'text',
      });
      return res.data;
    } catch {
      return null;
    }
  },

  /** Every file in a commit with its size (one request, no file contents). */
  async getTree(
    accessToken: string,
    fullName: string,
    sha: string,
  ): Promise<{ files: Array<{ path: string; sha: string; size: number }>; truncated: boolean }> {
    const res = await axios.get<{
      tree: Array<{ path: string; sha: string; type: string; size?: number }>;
      truncated: boolean;
    }>(`https://api.github.com/repos/${fullName}/git/trees/${sha}`, {
      headers: ghHeaders(accessToken),
      params: { recursive: 1 },
    });
    return {
      files: res.data.tree
        .filter((t) => t.type === 'blob')
        .map((t) => ({ path: t.path, sha: t.sha, size: t.size ?? 0 })),
      truncated: res.data.truncated,
    };
  },

  /** Raw bytes of one file at a commit. */
  async getRawFile(accessToken: string, fullName: string, sha: string, filePath: string): Promise<Buffer> {
    const res = await axios.get<ArrayBuffer>(
      `https://api.github.com/repos/${fullName}/contents/${filePath.split('/').map(encodeURIComponent).join('/')}`,
      {
        headers: { ...ghHeaders(accessToken), Accept: 'application/vnd.github.raw' },
        params: { ref: sha },
        responseType: 'arraybuffer',
      },
    );
    return Buffer.from(res.data);
  },

  async matchingHead(
    token: string,
    repo: string,
    branch: string,
    files: Array<{ path: string; content: string }>,
  ) {
    const { sha } = await this.getLatestCommit(token, repo, branch);
    const tree = await this.getTree(token, repo, sha);
    const blobs = new Map(tree.files.map((f) => [f.path, f.sha]));
    if (
      tree.truncated ||
      tree.files.length !== files.length ||
      files.some((f) => {
        const data = Buffer.from(f.content);
        return (
          blobs.get(f.path) !==
          createHash('sha1')
            .update('blob ' + data.length + '\0')
            .update(data)
            .digest('hex')
        );
      })
    )
      throw new Error('GitHub and IDE snapshots differ. Cannot publish this repair safely.');
    return sha;
  },

  /** Publish a tested delta on a new ref. Existing branches are never updated. */
  async publishRepair(
    token: string,
    repo: string,
    parent: string,
    branch: string,
    changes: Array<{ path: string; content: string }>,
  ): Promise<string> {
    if (
      !/^cloudforge\/repair-[a-f0-9-]{36}-[1-5]$/.test(branch) ||
      !/^[a-f0-9]{40}$/.test(parent) ||
      !changes.length
    ) {
      throw new Error('Invalid repair revision.');
    }
    const api = axios.create({
      baseURL: 'https://api.github.com/repos/' + repo + '/git',
      headers: ghHeaders(token),
      timeout: 30000,
    });
    const { data: base } = await api.get<{ tree: { sha: string } }>('/commits/' + parent);
    const { data: original } = await api.get<{ truncated: boolean; tree: Array<{ path: string; mode: string }> }>(
      '/trees/' + base.tree.sha,
      { params: { recursive: 1 } },
    );
    if (original.truncated) throw new Error('Cannot verify modes in a truncated Git tree.');
    const modes = new Map(original.tree.map((f) => [f.path, f.mode]));
    const tree = changes.map((f) => {
      const mode = modes.get(f.path) ?? '100644';
      if (mode !== '100644' && mode !== '100755') throw new Error('Repair target is not a regular file.');
      return { ...f, mode, type: 'blob' };
    });
    const created = await api.post<{ sha: string }>('/trees', { base_tree: base.tree.sha, tree });
    const commit = await api.post<{ sha: string }>('/commits', {
      message: 'Repair deployment after passing validation',
      parents: [parent],
      tree: created.data.sha,
    });
    await api.post('/refs', { ref: 'refs/heads/' + branch, sha: commit.data.sha });
    return commit.data.sha;
  },

  /**
   * Create a push webhook on the repo and return its id. If a hook for the same URL already
   * exists (e.g. left over from an earlier enable), reuse it and replace its secret.
   */
  async createRepoWebhook(token: string, repo: string, url: string, secret: string): Promise<number> {
    assertRepoName(repo);
    const hooks = `https://api.github.com/repos/${repo}/hooks`;
    const hookConfig = { url, content_type: 'json', secret, insecure_ssl: '0' };
    const findExisting = async (): Promise<number | null> => {
      const res = await axios.get<Array<{ id: number; config?: { url?: string } }>>(hooks, {
        headers: ghHeaders(token), params: { per_page: 100 },
      });
      return res.data.find((h) => h.config?.url === url)?.id ?? null;
    };
    const reuse = async (id: number): Promise<number> => {
      await axios.patch(`${hooks}/${id}`, { active: true, events: ['push'], config: hookConfig }, { headers: ghHeaders(token) });
      return id;
    };

    const existing = await findExisting();
    if (existing !== null) return reuse(existing);
    try {
      const res = await axios.post<{ id: number }>(
        hooks,
        { name: 'web', events: ['push'], active: true, config: hookConfig },
        { headers: ghHeaders(token) },
      );
      return res.data.id;
    } catch (err) {
      // 422 "Hook already exists on this repository": created concurrently, reuse it.
      if ((err as { response?: { status?: number } }).response?.status !== 422) throw err;
      const id = await findExisting();
      if (id === null) throw err;
      return reuse(id);
    }
  },

  /** Remove a repo webhook. A hook that's already gone counts as removed. */
  async deleteRepoWebhook(token: string, repo: string, hookId: number): Promise<void> {
    assertRepoName(repo);
    if (!Number.isSafeInteger(hookId) || hookId <= 0) throw new Error('Invalid webhook id');
    try {
      await axios.delete(`https://api.github.com/repos/${repo}/hooks/${hookId}`, { headers: ghHeaders(token) });
    } catch (err) {
      if ((err as { response?: { status?: number } }).response?.status !== 404) throw err;
    }
  },

  /** Download a commit as a gzipped tarball (one top-level folder inside). */
  async downloadTarball(accessToken: string, fullName: string, sha: string): Promise<Buffer> {
    const res = await axios.get<ArrayBuffer>(`https://api.github.com/repos/${fullName}/tarball/${sha}`, {
      headers: ghHeaders(accessToken),
      responseType: 'arraybuffer',
      maxContentLength: 500 * 1024 * 1024,
    });
    return Buffer.from(res.data);
  },
};

/** Same "owner/name" shape the importer accepts; checked before a repo goes into a URL. */
export const REPO_NAME_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

function assertRepoName(repo: string): void {
  if (!REPO_NAME_RE.test(repo) || repo.split('/').some((p) => p === '.' || p === '..')) {
    throw new Error('Invalid repository name');
  }
}

function ghHeaders(accessToken: string) {
  return { Authorization: `Bearer ${accessToken}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
}

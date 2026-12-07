import type { Request, Response, NextFunction } from 'express';
import { githubService } from '../services/githubService';
import { projectService } from '../services/projectService';
import { importRepo, detectRepoFramework } from '../services/repoImportService';
import { envVarRepository, ENV_KEY_RE } from '../repositories/envVarRepository';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { FRAMEWORK_LABELS } from '../deployment/frameworkDetector';
import { ApiError } from '../utils/ApiError';

/** Turn GitHub API errors (expired token, missing repo) into readable 4xx errors. */
function githubError(err: unknown): Error {
  const status = (err as { response?: { status?: number } }).response?.status;
  if (status === 401) return ApiError.badRequest('GitHub access expired. Reconnect GitHub from the dashboard.');
  if (status === 404) return ApiError.notFound('Repository or branch not found on GitHub');
  return err as Error;
}

async function requireToken(userId: string): Promise<string> {
  const conn = await githubService.getConnection(userId);
  if (!conn) throw ApiError.badRequest('Connect your GitHub account first');
  return conn.accessToken;
}

export const importController = {
  /** GET /api/github/repos: repos the user can import, with the project id for ones already imported. */
  async listRepos(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = await requireToken(req.user!.id);
      const [repos, imported] = await Promise.all([
        githubService.listRepos(token).catch((e) => { throw githubError(e); }),
        githubService.listImportedRepos(req.user!.id),
      ]);
      const byRepo = new Map(imported.map(i => [i.repo, i.projectId]));
      res.json({ success: true, data: { repos: repos.map(r => ({ ...r, importedProjectId: byRepo.get(r.fullName.toLowerCase()) ?? null })) } });
    } catch (err) { next(err); }
  },

  /** GET /api/github/repos/:owner/:repo/branches */
  async listBranches(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = await requireToken(req.user!.id);
      const full = `${req.params.owner}/${req.params.repo}`;
      const branches = await githubService.listBranches(token, full).catch((e) => { throw githubError(e); });
      res.json({ success: true, data: { branches } });
    } catch (err) { next(err); }
  },

  /** GET /api/github/repos/:owner/:repo/detect?branch=&root= — framework preview before import. */
  async detect(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const token = await requireToken(req.user!.id);
      const full = `${req.params.owner}/${req.params.repo}`;
      const branch = String(req.query.branch ?? 'main');
      const root = String(req.query.root ?? '');
      const { plan } = await detectRepoFramework(token, full, branch, root).catch((e) => { throw githubError(e); });
      res.json({ success: true, data: { framework: plan.framework, label: plan.label, usesOwnDockerfile: plan.dockerfile === null } });
    } catch (err) { next(err); }
  },

  /** POST /api/github/import — create a project from a repo. Body: { repo, branch?, name?, rootDirectory?, envVars? } */
  async importRepo(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const body = req.body as {
        repo?: string; branch?: string; name?: string; rootDirectory?: string;
        envVars?: Array<{ key: string; value: string }>;
      };
      if (!body.repo) throw ApiError.badRequest('repo is required');
      const result = await importRepo(req.user!.id, { ...body, repo: body.repo }).catch((e) => { throw githubError(e); });
      res.status(201).json({ success: true, data: result });
    } catch (err) { next(err); }
  },

  /** GET /api/projects/:id/source — where a project came from + latest deployment (for cards/overview). */
  async getSource(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      const linked = await githubService.getLinkedRepo(projectId);
      const deployments = await deploymentRepository.findByProject(projectId);
      const production = deployments.find(d => d.status === 'running') ?? null;
      res.json({
        success: true,
        data: {
          source: linked?.source ?? 'ide',
          repo: linked?.githubRepo ?? null,
          branch: linked?.defaultBranch ?? null,
          rootDirectory: linked?.rootDirectory ?? '',
          framework: linked?.framework ? FRAMEWORK_LABELS[linked.framework as keyof typeof FRAMEWORK_LABELS] ?? linked.framework : null,
          production,
          latest: deployments[0] ?? null,
        },
      });
    } catch (err) { next(err); }
  },

  // ── Environment variables ───────────────────────────────────────────────

  /** GET /api/projects/:id/env — keys only, values are never returned. */
  async listEnv(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      res.json({ success: true, data: { envVars: await envVarRepository.list(projectId) } });
    } catch (err) { next(err); }
  },

  /** PUT /api/projects/:id/env — body { key, value } adds or replaces one variable. */
  async setEnv(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      const { key, value } = req.body as { key?: string; value?: string };
      if (!key || !ENV_KEY_RE.test(key)) throw ApiError.badRequest('Name must use letters, digits and _ and not start with a digit');
      if (typeof value !== 'string') throw ApiError.badRequest('value is required');
      if (value.length > 32_000) throw ApiError.badRequest('Value is too long');
      await envVarRepository.upsert(projectId, key, value);
      res.json({ success: true });
    } catch (err) { next(err); }
  },

  /** DELETE /api/projects/:id/env/:key */
  async deleteEnv(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      await envVarRepository.remove(projectId, req.params.key as string);
      res.json({ success: true });
    } catch (err) { next(err); }
  },
};

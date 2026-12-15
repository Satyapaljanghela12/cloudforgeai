import type { Request, Response, NextFunction } from 'express';
import { projectService } from '../services/projectService';
import { enableAutoDeploy, disableAutoDeploy, getAutoDeployStatus, handlePushEvent } from '../services/autoDeployService';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';

function header(req: Request, name: string): string | undefined {
  const v = req.headers[name];
  return typeof v === 'string' ? v : undefined;
}

export const autoDeployController = {
  /**
   * POST /api/github/webhook — GitHub push deliveries. No auth cookie: the per-project
   * HMAC secret is the authentication. req.body is the raw Buffer (express.raw in app.ts).
   */
  async webhook(req: Request, res: Response): Promise<void> {
    try {
      const raw = Buffer.isBuffer(req.body) ? req.body : null;
      if (!raw) { res.status(400).json({ success: false }); return; }
      const status = await handlePushEvent(
        raw, header(req, 'x-hub-signature-256'), header(req, 'x-github-event'), header(req, 'x-github-delivery'),
      );
      res.status(status).json({ success: status < 300 });
    } catch (err) {
      logger.error('Webhook handling failed', { message: (err as Error).message });
      res.status(500).json({ success: false });
    }
  },

  /** GET /api/projects/:id/auto-deploy */
  async status(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      res.json({ success: true, data: await getAutoDeployStatus(req.user!.id, projectId) });
    } catch (err) { next(err); }
  },

  /** POST /api/projects/:id/auto-deploy — body { enabled: boolean, target?: 'vm' | 'managed' } */
  async update(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      const userId = req.user!.id;
      const body = req.body as unknown;
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw ApiError.badRequest('Invalid request body');
      const { enabled, target, ...rest } = body as { enabled?: unknown; target?: unknown };
      if (Object.keys(rest).length) throw ApiError.badRequest('Unexpected fields in request body');
      if (typeof enabled !== 'boolean') throw ApiError.badRequest('enabled must be true or false');
      if (target !== undefined && target !== 'vm' && target !== 'managed') {
        throw ApiError.badRequest("target must be 'vm' or 'managed'.");
      }
      await projectService.getProject(projectId, userId);

      if (enabled) {
        const current = await getAutoDeployStatus(userId, projectId);
        const chosen = target ?? current.target;
        if (!chosen) throw ApiError.badRequest('Choose where to deploy (target).');
        await enableAutoDeploy(userId, projectId, chosen);
      } else {
        await disableAutoDeploy(userId, projectId);
      }
      res.json({ success: true, data: await getAutoDeployStatus(userId, projectId) });
    } catch (err) { next(err); }
  },
};

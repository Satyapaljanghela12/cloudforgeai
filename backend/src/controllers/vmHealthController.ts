import type { Request, Response, NextFunction } from 'express';
import { getVmHealth, runMaintenance, type MaintenanceAction } from '../deployment/vmHealthService';
import { ApiError } from '../utils/ApiError';

const ACTIONS: MaintenanceAction[] = ['clean-build-cache', 'clean-unused-images', 'clean-stale-folders', 'add-swap', 'restart-nginx'];

export const vmHealthController = {
  /** GET /api/vm/health */
  async health(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const health = await getVmHealth(req.user!.id).catch((e: Error) => {
        if (e.message === 'No VM connected') throw ApiError.notFound(e.message);
        throw ApiError.badRequest(`Couldn't reach the VM: ${e.message}`);
      });
      res.json({ success: true, data: { health } });
    } catch (err) { next(err); }
  },

  /** POST /api/vm/maintenance  body: { action } */
  async maintenance(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const action = (req.body as { action?: string }).action as MaintenanceAction;
      if (!ACTIONS.includes(action)) throw ApiError.badRequest('Unknown maintenance action');
      const result = await runMaintenance(req.user!.id, action).catch((e: Error) => {
        if (e.message === 'No VM connected') throw ApiError.notFound(e.message);
        throw ApiError.badRequest(e.message);
      });
      res.json({ success: true, data: result });
    } catch (err) { next(err); }
  },
};

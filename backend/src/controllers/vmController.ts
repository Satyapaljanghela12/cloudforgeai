import type { Request, Response, NextFunction } from 'express';
import { vmRepository, testVMConnection } from '../deployment/sshService';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { deployToVM, stopVMDeployment, rollbackToDeployment, getRuntimeLogs } from '../deployment/sshDeployService';
import { projectService } from '../services/projectService';
import { ApiError } from '../utils/ApiError';
import { startManagedDeploy, stopManagedDeployment, rollbackManaged, managedRuntimeLogs } from '../deployment/managedDeployService';
import { parseDeployTarget } from '../deployment/deployTarget';
import { autoEnableOnFirstDeploy } from '../services/autoDeployService';

export const vmController = {
  /**
   * POST /api/vm/connect
   * Save and test SSH connection to user's AWS VM.
   * Body: { host, port, username, privateKey }
   */
  async connect(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { host, port = 22, username = 'ubuntu', privateKey } = req.body as {
        host?: string; port?: number; username?: string; privateKey?: string;
      };
      if (!host) throw ApiError.badRequest('host is required');
      // Updating host/port/username without pasting the key again keeps the saved key.
      let key = privateKey?.trim();
      if (!key) {
        const existing = await vmRepository.get(req.user!.id);
        if (!existing) throw ApiError.badRequest('privateKey is required');
        key = existing.privateKey;
      }

      await vmRepository.save({ userId: req.user!.id, host, port, username, privateKey: key });

      // Test connection asynchronously — don't block the response
      testVMConnection(req.user!.id).catch(() => {});

      res.json({ success: true, data: { message: 'VM connection saved. Testing connection...' } });
    } catch (err) { next(err); }
  },

  /**
   * GET /api/vm/status
   * Returns VM connection status (no private key in response).
   */
  async status(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const vm = await vmRepository.getPublic(req.user!.id);
      res.json({ success: true, data: { vm } });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/vm/test
   * Re-test the SSH connection.
   */
  async test(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const ok = await testVMConnection(req.user!.id);
      const vm = await vmRepository.getPublic(req.user!.id);
      res.json({ success: true, data: { connected: ok, vm } });
    } catch (err) { next(err); }
  },

  /**
   * DELETE /api/vm/disconnect
   */
  async disconnect(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      await vmRepository.delete(req.user!.id);
      res.json({ success: true });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/projects/:id/deploy
   * Triggers a deployment to the user's VM.
   */
  async deploy(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      const userId = req.user!.id;
      const target = parseDeployTarget(req.body);

      await projectService.getProject(projectId, userId);

      if (target === 'managed') {
        // CloudOne hosting: never touches the user's VM.
        const deployment = await startManagedDeploy(userId, projectId);
        autoEnableOnFirstDeploy(userId, projectId, 'managed', deployment.id);
        res.status(202).json({ success: true, data: { deployment } });
        return;
      }

      // One deployment at a time per project. A stuck one (no update in 30 min) is
      // marked failed so it can't block the project forever.
      const active = await deploymentRepository.findActive(projectId);
      if (active) {
        if (Date.now() - new Date(active.updatedAt).getTime() < 30 * 60_000) {
          throw ApiError.conflict(`Deployment v${active.version} is already in progress.`);
        }
        await deploymentRepository.update(active.id, { status: 'failed', error: 'Timed out (no progress for 30 minutes)' });
      }

      // Verify VM is connected
      const vm = await vmRepository.getPublic(userId);
      if (!vm) throw ApiError.badRequest('Connect your AWS VM first in Settings → VM Connection.');
      if (vm.status === 'failed') throw ApiError.badRequest('VM connection failed. Check your SSH key and VM status.');

      const version = await deploymentRepository.getNextVersion(projectId);
      const deployment = await deploymentRepository.create({ projectId, userId, version });

      // Deploy asynchronously
      deployToVM(deployment.id, projectId, userId).catch(() => {});
      autoEnableOnFirstDeploy(userId, projectId, 'vm', deployment.id);

      res.status(202).json({ success: true, data: { deployment } });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/deployments/:deploymentId/rollback
   * Starts the chosen earlier deployment's image as a new production deployment.
   */
  async rollback(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const userId = req.user!.id;
      const target = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!target || target.userId !== userId) throw ApiError.notFound('Deployment not found');
      if (target.target === 'managed') {
        const deployment = await rollbackManaged(target);
        res.status(202).json({ success: true, data: { deployment } });
        return;
      }
      if (!target.containerId) throw ApiError.badRequest('This deployment never finished building, so there is nothing to roll back to.');

      const running = await deploymentRepository.findRunning(target.projectId);
      if (running?.id === target.id) throw ApiError.badRequest('This deployment is already in production.');
      const active = await deploymentRepository.findActive(target.projectId);
      if (active && Date.now() - new Date(active.updatedAt).getTime() < 30 * 60_000) {
        throw ApiError.conflict(`Deployment v${active.version} is already in progress.`);
      }

      const version = await deploymentRepository.getNextVersion(target.projectId);
      const deployment = await deploymentRepository.create({ projectId: target.projectId, userId, version });
      rollbackToDeployment(deployment.id, target.id, target.projectId, userId).catch(() => {});
      res.status(202).json({ success: true, data: { deployment } });
    } catch (err) { next(err); }
  },

  /**
   * GET /api/deployments/:deploymentId/runtime-logs?tail=300
   * The app's own output from its running container.
   */
  async runtimeLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const deployment = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!deployment || deployment.userId !== req.user!.id) throw ApiError.notFound('Deployment not found');
      if (deployment.target === 'managed') {
        res.json({ success: true, data: await managedRuntimeLogs(deployment) });
        return;
      }
      const tail = Number(req.query.tail ?? 300) || 300;
      const result = await getRuntimeLogs(req.params.deploymentId as string, req.user!.id, tail)
        .catch((e: Error) => { throw e.message === 'Deployment not found' ? ApiError.notFound(e.message) : e; });
      res.json({ success: true, data: result });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/deployments/:deploymentId/stop
   */
  async stopDeploy(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const deployment = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!deployment || deployment.userId !== req.user!.id) throw ApiError.notFound('Deployment not found');
      if (deployment.target === 'managed') {
        await stopManagedDeployment(deployment);
        res.json({ success: true });
        return;
      }
      await stopVMDeployment(deployment.id, req.user!.id);
      res.json({ success: true });
    } catch (err) { next(err); }
  },
};

import type { Request, Response, NextFunction } from 'express';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { deployProject, stopDeployment } from '../deployment/deploymentService';
import { deployToVM, stopVMDeployment } from '../deployment/sshDeployService';
import { vmRepository } from '../deployment/sshService';
import { projectService } from '../services/projectService';
import { ApiError } from '../utils/ApiError';
import { config, isManagedHostingConfigured } from '../config/env';
import { startManagedDeploy, stopManagedDeployment } from '../deployment/managedDeployService';
import { parseDeployTarget } from '../deployment/deployTarget';
import { autoEnableOnFirstDeploy } from '../services/autoDeployService';

export const deploymentController = {

  /**
   * GET /api/deployments/managed/status
   * Whether CloudOne hosting is available, and the domain apps are served under.
   */
  async managedStatus(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const configured = isManagedHostingConfigured();
      res.json({ success: true, data: { configured, domain: configured && config.appsDomain ? config.appsDomain : null } });
    } catch (err) { next(err); }
  },

  /**
   * POST /api/projects/:id/deploy
   *
   * One-click deploy:
   * - If the user has an AWS VM connected → deploy to VM (SSH + Docker)
   * - Otherwise → deploy locally (Docker on this machine)
   *
   * Returns immediately with the deployment record.
   * Client streams logs via GET /api/deployments/:id/logs (SSE).
   */
  async deploy(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      const userId = req.user!.id;
      const target = parseDeployTarget(req.body);

      await projectService.getProject(projectId, userId);

      if (target === 'managed') {
        // CloudOne hosting: never touches the user's VM or the local Docker flow.
        const deployment = await startManagedDeploy(userId, projectId);
        autoEnableOnFirstDeploy(userId, projectId, 'managed', deployment.id);
        res.status(202).json({ success: true, data: { deployment, target: 'managed' } });
        return;
      }

      if (target === 'vm') {
        const connected = await vmRepository.get(userId);
        if (!connected || connected.status !== 'connected') {
          throw ApiError.badRequest('Connect your AWS VM first in Settings → VM Connection.');
        }
        const version = await deploymentRepository.getNextVersion(projectId);
        const deployment = await deploymentRepository.create({ projectId, userId, version, target: 'vm' });
        deployToVM(deployment.id, projectId, userId).catch(() => {});
        autoEnableOnFirstDeploy(userId, projectId, 'vm', deployment.id);
        res.status(202).json({ success: true, data: { deployment, target: 'vm' } });
        return;
      }

      // No target given: legacy behaviour (VM if connected, otherwise local).
      const version = await deploymentRepository.getNextVersion(projectId);
      const deployment = await deploymentRepository.create({ projectId, userId, version });

      // Check if user has a connected VM — if so, deploy there
      const vm = await vmRepository.get(userId);
      const hasVM = vm && vm.status === 'connected';

      if (hasVM) {
        // VM deploy — SSH into AWS EC2, build + run on the VM
        deployToVM(deployment.id, projectId, userId).catch(() => {});
        autoEnableOnFirstDeploy(userId, projectId, 'vm', deployment.id);
      } else {
        // Local deploy — build + run Docker container on this machine
        deployProject(deployment.id, projectId, userId).catch(() => {});
      }

      res.status(202).json({ success: true, data: { deployment, target: hasVM ? 'vm' : 'local' } });
    } catch (err) { next(err); }
  },

  /**
   * GET /api/projects/:id/deployments
   */
  async list(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const projectId = req.params.id as string;
      await projectService.getProject(projectId, req.user!.id);
      const deployments = await deploymentRepository.findByProject(projectId);
      res.json({ success: true, data: { deployments } });
    } catch (err) { next(err); }
  },

  /**
   * GET /api/deployments/:deploymentId
   */
  async get(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const deployment = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!deployment || deployment.userId !== req.user!.id) throw ApiError.notFound('Deployment not found');
      res.json({ success: true, data: { deployment } });
    } catch (err) { next(err); }
  },

  /**
   * GET /api/deployments/:deploymentId/logs  (SSE stream)
   */
  async getLogs(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const deployment = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!deployment || deployment.userId !== req.user!.id) throw ApiError.notFound('Deployment not found');

      const logs = await deploymentRepository.getLogs(deployment.id);

      if (req.headers.accept?.includes('text/event-stream')) {
        res.setHeader('Content-Type', 'text/event-stream');
        res.setHeader('Cache-Control', 'no-cache');
        res.setHeader('Connection', 'keep-alive');
        res.flushHeaders();

        const cursor = Number(req.headers['last-event-id'] ?? 0);
        for (let i = Number.isSafeInteger(cursor) && cursor >= 0 ? cursor : 0; i < logs.length; i++) {
          const log = logs[i];
          res.write(`id: ${i+1}\ndata: ${JSON.stringify({ message: log.message, createdAt: log.createdAt })}\n\n`);
        }

        let lastCount = logs.length;
        let reading = false;
        const interval = setInterval(async () => {
          if (reading) return;
          reading = true;
          try {
            const updated = await deploymentRepository.findById(deployment.id);
            const allLogs = await deploymentRepository.getLogs(deployment.id);

            for (let i = lastCount; i < allLogs.length; i++) {
              res.write(`id: ${i+1}\ndata: ${JSON.stringify({ message: allLogs[i].message, createdAt: allLogs[i].createdAt })}\n\n`);
            }
            lastCount = allLogs.length;

            if (updated && ['running', 'failed', 'stopped'].includes(updated.status)) {
              res.write(`data: ${JSON.stringify({ done: true, status: updated.status, url: updated.url })}\n\n`);
              clearInterval(interval);
              res.end();
            }
          } catch { clearInterval(interval); res.end(); }
          finally { reading = false; }
        }, 1000);

        req.on('close', () => clearInterval(interval));
      } else {
        res.json({ success: true, data: { logs, status: deployment.status, url: deployment.url } });
      }
    } catch (err) { next(err); }
  },

  /**
   * POST /api/deployments/:deploymentId/stop
   */
  async stop(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const deployment = await deploymentRepository.findById(req.params.deploymentId as string);
      if (!deployment || deployment.userId !== req.user!.id) throw ApiError.notFound('Deployment not found');

      if (deployment.target === 'managed') {
        await stopManagedDeployment(deployment);
        res.json({ success: true });
        return;
      }

      // Try VM stop first, fall back to local
      const vm = await vmRepository.get(req.user!.id);
      if (vm && deployment.containerId) {
        await stopVMDeployment(deployment.id, req.user!.id);
      } else {
        await stopDeployment(deployment.id);
      }

      res.json({ success: true });
    } catch (err) { next(err); }
  },
};

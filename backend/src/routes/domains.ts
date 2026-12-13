import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { authenticate } from '../middleware/authenticate';
import { config } from '../config/env';
import { query } from '../db/query';
import { pool } from '../db/pool';
import { projectService } from '../services/projectService';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { runSSH, vmRepository } from '../deployment/sshService';
import { normalizeHostname, targetAddress, verifyDns } from '../deployment/domainDns';
import { installDomain, uninstallDomain, updateDomainBackend } from '../deployment/domainProxy';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { encryptField, decryptField } from '../utils/crypto';

const MANAGED_DOMAINS_MESSAGE =
  'Custom domains only work with deployments on your own VM. The live deployment is CloudOne-hosted; deploy to your VM to use custom domains.';

const router = Router({ mergeParams: true });
interface Domain {
  id: string;
  hostname: string;
  token: string;
  vm_host: string;
  status: 'pending' | 'provisioning' | 'active';
}

router.use(authenticate);
router.use(async (req, _res, next) => {
  await projectService.getProject(String(req.params.id), req.user!.id);
  next();
});

router.get<{ id: string }>('/', async (req, res) => {
  const project = String(req.params.id);
  const [rows, vm, live] = await Promise.all([
    query<Domain>('SELECT id, hostname, token, vm_host, status FROM project_domains WHERE project_id=$1 ORDER BY hostname', [project]),
    vmRepository.getPublic(req.user!.id), deploymentRepository.findRunning(project),
  ]);
  // Managed containers are named cf-app-*, so check the target, not only the prefix.
  const managed = live?.target === 'managed';
  const eligible = !managed && vm?.status === 'connected' && !!live?.containerId?.startsWith('cf-');
  const address = eligible ? await targetAddress(vm.host) : null;
  const canonical = eligible && live?.url ? new URL(live.url).hostname : '';
  const cname = canonical.endsWith('.sslip.io') || (config.deployDomain && canonical.endsWith('.' + config.deployDomain)) ? canonical : null;
  const domains = rows.rows.map(({ vm_host, ...domain }) => ({ ...domain, originalVm: vm?.host === decryptField(vm_host) }));
  res.json({ success: true, data: { domains, address, cname, managed } });
});

router.post<{ id: string }>('/', async (req, res) => {
  const project = String(req.params.id);
  const vm = await vmRepository.getPublic(req.user!.id);
  const live = await deploymentRepository.findRunning(project);
  if (live?.target === 'managed') throw ApiError.badRequest(MANAGED_DOMAINS_MESSAGE);
  if (!live?.containerId?.startsWith('cf-') || vm?.status !== 'connected') throw ApiError.conflict('Deploy this project to a connected VM first.');
  const hostname = normalizeHostname(req.body?.hostname, ['sslip.io', config.deployDomain, new URL(config.frontendUrl).hostname, vm.host, 'localhost', 'local']);
  await query(`INSERT INTO project_domains(project_id, hostname, token, vm_host) VALUES($1,$2,$3,$4)
    ON CONFLICT(project_id, hostname) DO NOTHING`, [project, hostname, randomBytes(24).toString('hex'), encryptField(vm.host)]);
  res.status(201).json({ success: true });
});

// Hold a session lock through the remote operation so retries and removal cannot interleave.
router.post<{ id: string; domainId: string; action: string }>('/:domainId/:action', async (req, res) => {
  const { domainId, action } = req.params;
  if (!['verify', 'remove'].includes(action)) throw ApiError.notFound();
  if (!/^[0-9a-f-]{36}$/.test(domainId)) throw ApiError.notFound();
  const project = req.params.id;
  const vm = await vmRepository.get(req.user!.id);
  const live = await deploymentRepository.findRunning(project);
  const client = await pool.connect();
  let locked = false;
  try {
    locked = (await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [domainId])).rows[0].ok;
    if (!locked) throw ApiError.conflict('Domain setup is already in progress. Refresh in a moment.');
    const domain = (await client.query<Domain>('SELECT * FROM project_domains WHERE id=$1 AND project_id=$2', [domainId, project])).rows[0];
    if (!domain) throw ApiError.notFound('Domain not found.');
    const remove = () => client.query('DELETE FROM project_domains WHERE id=$1', [domainId]);
    if (action === 'remove' && domain.status === 'pending') {
      await remove();
    } else {
      if (!vm || vm.host !== decryptField(domain.vm_host)) throw ApiError.conflict('Reconnect the original VM to manage this domain.');
      const ssh = (cmd: string, onLog?: (line: string) => void, timeout?: number) =>
        runSSH(vm.host, vm.port, vm.username, vm.privateKey, cmd, onLog, timeout);
      if (action === 'remove') {
        await uninstallDomain(ssh, domain.id);
        await remove();
      } else {
        if (live?.target === 'managed') throw ApiError.badRequest(MANAGED_DOMAINS_MESSAGE);
        if (!live?.port || !live.containerId?.startsWith('cf-')) throw ApiError.conflict('Deploy the app to the VM first.');
        await verifyDns(domain.hostname, domain.token, await targetAddress(vm.host));
        try {
          await client.query("UPDATE project_domains SET status='provisioning' WHERE id=$1 AND status='pending'", [domainId]);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === '23505') throw ApiError.conflict('This domain is already connected to another project.');
          throw err;
        }
        try {
          await updateDomainBackend(ssh, project, live.containerId, live.port, true);
          await installDomain(ssh, project, domain.id, domain.hostname);
        } catch (err) {
          logger.warn('Domain setup failed', { domainId, error: (err as Error).message });
          throw new ApiError(502, 'HTTPS setup on the VM failed. Check the running deployment, inbound ports 80 and 443, and Certbot logs on the VM, then retry.');
        }
        await client.query("UPDATE project_domains SET status='active' WHERE id=$1", [domainId]);
      }
    }
    res.json({ success: true });
  } finally {
    try {
      if (locked) await client.query('SELECT pg_advisory_unlock(hashtext($1))', [domainId]);
    } finally { client.release(); }
  }
});

export default router;

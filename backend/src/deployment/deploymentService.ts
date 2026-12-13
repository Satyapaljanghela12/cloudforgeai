import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import * as tar from 'tar';
import { writeSnapshot } from './sourceSnapshot';
import { githubService } from '../services/githubService';
import { detectRepoFramework } from '../services/repoImportService';
import { envVarRepository } from '../repositories/envVarRepository';
import { repairApplication } from './repairApplication';
import { ApplicationFailure, failureKind, messageOf, openRepairWorkspace, redactor, safePath, type DockerCommand } from './repairWorkspace';
import { checkSource, type RepairEvent } from './repairValidation';
import Dockerode from 'dockerode';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileRepository } from '../repositories/fileRepository';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { projectRepository } from '../repositories/projectRepository';
import { config } from '../config/env';
import { logger } from '../utils/logger';

/**
 * Deployment service — builds and runs production containers.
 *
 * How it differs from the execution service (Phase 4):
 *
 * Execution service:              Deployment service:
 * - Short-lived (30s timeout)     - Long-running (stays alive)
 * - No port binding               - Binds to host port (accessible via URL)
 * - Run button                    - Deploy button
 * - Shows output in terminal      - Streams logs to DB + UI
 * - Container killed after run    - Container stays until stopped/redeployed
 *
 * URL generation:
 * Dev:  http://localhost:PORT      (e.g. http://localhost:4001)
 * Prod: https://slug.cloudforge.app (Nginx proxies to PORT)
 *
 * Port allocation:
 * We maintain a range (4000–4999). Each deployment gets the lowest
 * available port not already used by a running container.
 *
 * Dockerfile generation:
 * We generate a Dockerfile appropriate for the project language.
 * This is simpler than requiring users to write their own Dockerfile.
 *
 * Interview point: In production you'd use a proper image registry
 * (ECR, Docker Hub) and an orchestrator (ECS, Kubernetes). For our
 * single-VM architecture, running containers directly on the host
 * is simpler and appropriate for the scale.
 */

// Use the same Docker client detection as shellService
const WINDOWS_PIPES = [
  '//./pipe/dockerDesktopLinuxEngine',
  '//./pipe/docker_engine',
];

function getDocker(): Dockerode {
  if (process.platform !== 'win32') return new Dockerode();
  return new Dockerode({ socketPath: WINDOWS_PIPES[0] });
}

let docker = getDocker();

/** The Docker client used for deployments (resolved by initDeploymentDocker on Windows). */
export function getDeploymentDocker(): Dockerode {
  return docker;
}

export async function initDeploymentDocker(): Promise<void> {
  if (process.platform !== 'win32') return;
  for (const socketPath of WINDOWS_PIPES) {
    try {
      const client = new Dockerode({ socketPath });
      await client.ping();
      docker = client;
      return;
    } catch { /* try next */ }
  }
}

// Dockerfile templates per language
function generateDockerfile(language: string, files: string[]): string {
  const hasPackageJson = files.includes('package.json');
  const hasRequirements = files.includes('requirements.txt');

  switch (language) {
    case 'javascript':
    case 'typescript':
      return `FROM node:22-alpine
WORKDIR /app
COPY . .
${hasPackageJson ? 'RUN npm install --production' : ''}
EXPOSE 3000
ENV PORT=3000
CMD ["node", "index.js"]
`;

    case 'python':
      return `FROM python:3.12-alpine
WORKDIR /app
COPY . .
${hasRequirements ? 'RUN pip install -r requirements.txt --quiet' : ''}
EXPOSE 3000
ENV PORT=3000
CMD ["python", "main.py"]
`;

    case 'html':
      return `FROM node:22-alpine
RUN npm install -g serve --quiet 2>/dev/null
WORKDIR /app
COPY . .
EXPOSE 3000
CMD ["serve", "-s", ".", "-l", "3000"]
`;

    default:
      return `FROM node:22-alpine
WORKDIR /app
COPY . .
EXPOSE 3000
ENV PORT=3000
CMD ["node", "index.js"]
`;
  }
}

/**
 * Find the next available port in the deployment range.
 */
async function allocatePort(): Promise<number> {
  const usedPorts = await deploymentRepository.getUsedPorts();
  for (let p = config.deployPortMin; p <= config.deployPortMax; p++) {
    if (!usedPorts.has(p)) return p;
  }
  throw new Error('No available deployment ports. Too many running deployments.');
}

/**
 * Build URL for a deployment.
 */
function buildDeploymentUrl(slug: string, port: number): string {
  if (config.deployHost === 'localhost') {
    return `http://localhost:${port}`;
  }
  return `https://${slug}.${config.deployHost}`;
}

/**
 * Stop and remove a running deployment container.
 */
export async function stopDeployment(deploymentId: string): Promise<void> {
  const deployment = await deploymentRepository.findById(deploymentId);
  if (!deployment?.containerId) return;

  try {
    const container = docker.getContainer(deployment.containerId);
    await container.stop({ t: 5 }).catch(() => {});
    await container.remove({ force: true }).catch(() => {});
    logger.info('Deployment container stopped', { deploymentId });
  } catch (err) {
    logger.warn('Failed to stop deployment container', { deploymentId, error: (err as Error).message });
  }

  await deploymentRepository.update(deploymentId, { status: 'stopped' });
}

/**
 * Replace `source` with the contents of a GitHub tarball (one top-level folder stripped)
 * and check that `source/root` resolves inside it. Returns the build context path.
 */
export async function extractRepoTarball(bytes: Buffer, source: string, root: string): Promise<string> {
  const context = path.join(source, root);
  await fs.rm(source, { recursive: true, force: true });
  await fs.mkdir(source);
  await pipeline(Readable.from([bytes]), tar.x({ cwd: source, strip: 1, preservePaths: false }));
  if ((await fs.realpath(context)) !== (await fs.realpath(source).then((p) => path.join(p, root))))
    throw new Error('Invalid build context.');
  return context;
}

const exec = promisify(execFile);
const localDocker: DockerCommand = async (args, onLog, timeout = 120000) => {
  try {
    let stdin: Buffer | undefined;
    if (args[0] === 'run' && args.at(-3) === 'write') {
      stdin = Buffer.from(args[args.length - 1], 'base64');
      args = [args[0], '-i', ...args.slice(1, -1), '-'];
    }
    const child = exec('docker', args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 });
    child.child.stdin?.on('error', () => {}).end(stdin);
    const result = await child;
    onLog?.(result.stdout);
    return result.stdout;
  } catch (err) {
    const e = err as Error & { code?: number; stderr?: string; stdout?: string };
    const tail = ((e.stdout ?? '') + '\n' + (e.stderr ?? '')).slice(-4000);
    onLog?.(tail);
    throw new Error(
      typeof e.code === 'number'
        ? 'Command failed (exit ' + e.code + '): ' + tail
        : 'Docker command unavailable or timed out.',
    );
  }
};

export async function deployProject(deploymentId: string, projectId: string, userId: string): Promise<void> {
  let scratch: string | undefined;
  let lease: Awaited<ReturnType<typeof deploymentRepository.acquireLease>> | undefined;
  const known = Object.entries(process.env)
    .filter(([k]) => /KEY|SECRET|TOKEN|PASSWORD|DATABASE_URL/i.test(k))
    .map(([, v]) => v ?? '');
  let clean = redactor(known);
  const log = (msg: string) => deploymentRepository.addLog(deploymentId, clean(msg));
  const report = (attempt: number, phase: string, detail: string) =>
    deploymentRepository.addLog(
      deploymentId,
      '[repair] ' + JSON.stringify({ attempt, phase, detail: clean(detail).slice(-4000) }),
    );
  try {
    lease = await deploymentRepository.acquireLease(projectId, deploymentId);
    await deploymentRepository.update(deploymentId, { status: 'building' });
    const project = await projectRepository.findByIdAndUser(projectId, userId);
    if (!project) throw new Error('Project not found.');
    await docker.ping();
    const linked = await githubService.getLinkedRepo(projectId);
    const conn = linked ? await githubService.getConnection(userId) : null;
    const env = await envVarRepository.getDecrypted(projectId);
    clean = redactor([...known, ...Object.values(env), conn?.accessToken ?? '']);
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudforge-deploy-'));
    const source = path.join(scratch, 'source');
    const root = linked?.source === 'github' ? linked.rootDirectory : '';
    if (root && !safePath(root)) throw new Error('Invalid project root.');
    const context = path.join(source, root);
    const slug = project.name.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const tag = 'cloudforge-' + projectId.slice(0, 8) + ':' + deploymentId.slice(0, 8);
    let port = 3000,
      base = '',
      generated: string | null = null;
    const files = (await fileRepository.findAllByProject(projectId)).filter((f) => !f.isDirectory);
    async function checkout(sha: string) {
      const bytes = await githubService.downloadTarball(conn!.accessToken, linked!.githubRepo, sha);
      await extractRepoTarball(bytes, source, root);
    }
    if (linked?.source === 'github') {
      if (!conn) throw new Error('GitHub connection unavailable.');
      const head = await githubService.getLatestCommit(conn.accessToken, linked.githubRepo, linked.defaultBranch);
      base = head.sha;
      await deploymentRepository.setSource(deploymentId, linked.defaultBranch, base, clean(head.message));
      const { plan } = await detectRepoFramework(conn.accessToken, linked.githubRepo, base, root);
      generated = plan.dockerfile;
      port = plan.containerPort;
      await checkout(base);
    } else {
      await fs.mkdir(source);
      await writeSnapshot(source, files);
      generated = generateDockerfile(
        project.language,
        files.map((f) => f.path),
      );
    }
    const build = async () => {
      await log('Building Docker image...');
      // Keep the generated Dockerfile out of Git and out of the agent workspace.
      const df = generated === null ? 'Dockerfile' : '.cloudforge-' + deploymentId + '.Dockerfile';
      if (generated !== null) await fs.writeFile(path.join(context, df), generated, { flag: 'wx' });
      let tail = '',
        pending = Promise.resolve();
      try {
        const stream = await docker.buildImage(Readable.from(tar.c({ cwd: context }, ['.'])), {
          t: tag,
          dockerfile: df,
        });
        await new Promise<void>((resolve, reject) =>
          docker.modem.followProgress(
            stream,
            (err: Error | null) =>
              err ? reject(new ApplicationFailure(messageOf(err) + '\n' + tail)) : resolve(),
            (e: { stream?: string; error?: string }) => {
              const line = e.stream || e.error;
              if (line) {
                tail = (tail + line).slice(-3500);
                pending = pending.then(() => log('  ' + line.trimEnd()));
              }
            },
          ),
        );
      } finally {
        await pending;
        if (generated !== null) await fs.unlink(path.join(context, df));
      }
      await log('✓ Docker image built successfully.');
    };
    async function launch(probeOnly: boolean, verified?: RepairEvent) {
      await lease!.renew();
      const hostPort = probeOnly ? '' : String(await allocatePort());
      const container = await docker.createContainer({
        Image: tag,
        Env: [
          'NODE_ENV=production',
          'PORT=' + port,
          ...(probeOnly ? [] : Object.entries(env).map(([k, v]) => k + '=' + v)),
        ],
        ExposedPorts: { [port + '/tcp']: {} },
        HostConfig: {
          PortBindings: { [port + '/tcp']: [{ HostIp: '127.0.0.1', HostPort: hostPort }] },
          Memory: 256 * 1024 * 1024,
          CpuPeriod: 100000,
          CpuQuota: 50000,
          SecurityOpt: ['no-new-privileges'],
          RestartPolicy: { Name: probeOnly ? 'no' : 'unless-stopped' },
        },
      });
      let keep = false;
      try {
        await container.start();
        const info = await container.inspect();
        const actual = Number(info.NetworkSettings.Ports[port + '/tcp']?.[0].HostPort);
        if (!actual) throw new Error('Docker did not assign a port.');
        let successes = 0;
        for (let i = 0; i < 20 && successes < 2; i++) {
          await new Promise((r) => setTimeout(r, 1500));
          try {
            const res = await fetch('http://127.0.0.1:' + actual + '/', {
              redirect: 'manual',
              signal: AbortSignal.timeout(2500),
            });
            await res.body?.cancel();
            successes = res.status >= 200 && res.status < 400 ? successes + 1 : 0;
          } catch {
            successes = 0;
          }
        }
        if (successes < 2) {
          const logs = await container.logs({ stdout: true, stderr: true, tail: 25 }).catch(() => Buffer.alloc(0));
          throw new ApplicationFailure('Application startup failed.\n' + clean(logs.toString()).slice(-2500));
        }
        if (probeOnly) {
          await verified?.('Passed', 'Production container served HTTP successfully');
          return;
        }
        const url = buildDeploymentUrl(slug, actual);
        const r = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
        await r.body?.cancel();
        if (r.status < 200 || r.status >= 400) throw new Error('Public route returned HTTP ' + r.status);
        const old = await deploymentRepository.findRunning(projectId);
        await verified?.('Verified', url);
        await deploymentRepository.promote(deploymentId, url, container.id, actual);
        keep = true;
        if (old?.containerId) await stopDeployment(old.id).catch(() => log('Previous container cleanup pending.'));
        await log('Deployment live at: ' + url).catch(() => {});
      } finally {
        if (!keep) await container.remove({ force: true }).catch(() => {});
      }
    }
    try {
      await build();
      await launch(false);
    } catch (initial) {
      if (failureKind(initial) !== 'application') throw initial;
      if (linked && !conn) throw new Error('GitHub connection unavailable for publishing.');
      if (linked && !base)
        base = await githubService.matchingHead(conn!.accessToken, linked.githubRepo, linked.defaultBranch, files);
      const history = path.join(os.homedir(), '.cloudforge', 'revisions', deploymentId);
      const git = {
        raw: async (argv: string[]) =>
          (await exec('git', argv, { cwd: source, windowsHide: true, timeout: 30000 })).stdout,
      };
      const args = [
        '-c',
        'core.autocrlf=false',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=CloudForgeAI',
        '-c',
        'user.email=repair@cloudforge.local',
        '--git-dir=' + history,
        '--work-tree=' + source,
      ];
      if (!linked) {
        await fs.mkdir(history, { recursive: true, mode: 0o700 });
        await git.raw(['init', '--bare', '--initial-branch=main', history]);
        await git.raw([...args, 'add', '-f', '--', '.']);
        await git.raw([...args, 'commit', '--allow-empty', '-m', 'Deployment input']);
        base = (await git.raw([...args, 'rev-parse', 'HEAD'])).trim();
      }
      const ws = await openRepairWorkspace(localDocker, context, clean, process.getuid?.().toString());
      await repairApplication({
        deploymentId,
        projectId,
        userId,
        base,
        failure: initial,
        workspace: ws,
        clean,
        report,
        validate: async (event) => {
          await checkSource(localDocker, context, ws.paths, event);
          await build();
          await event('Passed', 'Production image built');
          await launch(true, event);
        },
        commit: async (branch, parent, changes) => {
          await lease!.renew();
          if (branch === linked?.defaultBranch) throw new Error('Repair branch collides with the source branch.');
          let sha: string;
          if (linked)
            sha = await githubService.publishRepair(
              conn!.accessToken,
              linked.githubRepo,
              parent,
              branch,
              changes.map(([p, content]) => ({ path: root ? root + '/' + p : p, content })),
            );
          else {
            await git.raw([...args, 'add', '-f', '--', '.']);
            const tree = (await git.raw([...args, 'write-tree'])).trim();
            sha = (
              await git.raw([
                ...args,
                'commit-tree',
                tree,
                '-p',
                parent,
                '-m',
                'Repair deployment after passing validation',
              ])
            ).trim();
            await git.raw([...args, 'update-ref', 'refs/heads/' + branch, sha, '0'.repeat(40)]);
          }
          return { branch, sha, github: !!linked };
        },
        redeploy: async (revision, event) => {
          if (linked) await checkout(revision.sha);
          else {
            const archive = path.join(scratch!, 'revision.tar');
            await git.raw([...args, 'archive', '--format=tar', '--output=' + archive, revision.sha]);
            await fs.rm(source, { recursive: true, force: true });
            await fs.mkdir(source);
            await tar.x({ cwd: source, file: archive });
          }
          await build();
          await launch(false, event);
        },
      });
    }
  } catch (err) {
    const reason = clean(messageOf(err));
    await report(0, 'Stopped', failureKind(err) + ' failure: ' + reason);
    await deploymentRepository.update(deploymentId, { status: 'failed', error: reason.slice(-4000) });
  } finally {
    if (scratch) await fs.rm(scratch, { recursive: true, force: true }).catch(() => {});
    await lease?.release();
  }
}

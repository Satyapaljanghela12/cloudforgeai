import { archiveSnapshot } from './sourceSnapshot';
import { fileRepository } from '../repositories/fileRepository';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { projectRepository } from '../repositories/projectRepository';
import { vmRepository, runSSH, bootstrapVM, uploadBuffer } from './sshService';
import { githubService } from '../services/githubService';
import { envVarRepository } from '../repositories/envVarRepository';
import { detectRepoFramework } from '../services/repoImportService';
import { repairApplication } from './repairApplication';
import { logger } from '../utils/logger';
import { config } from '../config/env';
import { ApplicationFailure, failureKind, messageOf, openRepairWorkspace, quote, redactor, safePath, type DockerCommand } from './repairWorkspace';
import { checkSource, probe, smokeImage, type RepairEvent } from './repairValidation';
import { createHash } from 'node:crypto';
import { normalizeHostname, targetAddress } from './domainDns';
import { installDomain, updateDomainBackend, stopDomainBackend } from './domainProxy';
import { runPendingAutoDeploy } from '../services/autoDeployService';

// ── Dockerfile generation ─────────────────────────────────────────────────────

export function generateDockerfile(language: string, filePaths: string[]): string {
  const hasPackageJson = filePaths.includes('package.json');
  const hasRequirements = filePaths.includes('requirements.txt');

  switch (language) {
    case 'react':
      // React (CRA or Vite) — install deps, build, serve static files via nginx.
      // Detects output dir: Vite → dist/, CRA → build/
      return `FROM node:22-alpine AS builder
WORKDIR /app
COPY package*.json ./
RUN npm install --legacy-peer-deps
# CRA 5 + --legacy-peer-deps leaves a mismatched ajv, which breaks react-scripts build
RUN npm install --no-save --legacy-peer-deps ajv@8
COPY . .
RUN CI=false npm run build
# Move output to a known location regardless of CRA vs Vite
RUN [ -d dist ] && cp -r dist /output || cp -r build /output

FROM nginx:alpine
COPY --from=builder /output /usr/share/nginx/html
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;

    case 'javascript':
    case 'typescript':
      return `FROM node:22-alpine
WORKDIR /app
COPY . .
${hasPackageJson ? 'RUN npm install --production --legacy-peer-deps' : ''}
EXPOSE 3000
ENV PORT=3000
ENV NODE_ENV=production
CMD ["node", "index.js"]
`;

    case 'python':
      return `FROM python:3.12-slim
WORKDIR /app
COPY . .
${hasRequirements ? 'RUN pip install --no-cache-dir -r requirements.txt' : ''}
EXPOSE 3000
ENV PORT=3000
CMD ["python", "main.py"]
`;

    case 'html':
      return `FROM nginx:alpine
WORKDIR /usr/share/nginx/html
COPY . .
EXPOSE 80
CMD ["nginx", "-g", "daemon off;"]
`;

    default:
      return `FROM node:22-alpine
WORKDIR /app
COPY . .
${hasPackageJson ? 'RUN npm install --production --legacy-peer-deps' : ''}
EXPOSE 3000
ENV PORT=3000
CMD ["node", "index.js"]
`;
  }
}

export function getNginxPort(language: string): number {
  // nginx-based images serve on 80; node/python serve on 3000
  return language === 'react' || language === 'html' ? 80 : 3000;
}

async function deploymentHostname(projectId: string, vmHost: string): Promise<string> {
  // Project IDs are random UUIDs. Hashing keeps the public label stable and separate from the database ID.
  const label = 'app-' + createHash('sha256').update(projectId).digest('hex').slice(0, 20);
  if (config.deployDomain) return normalizeHostname(label + '.' + config.deployDomain, []);
  const address = await targetAddress(vmHost);
  const hex = Buffer.from(address.split('.').map(Number)).toString('hex');
  return label + '.' + hex + '.sslip.io';
}

// ── Detached build (survives SSH drops) ───────────────────────────────────────

/**
 * Runs `docker build` in the background on the VM, writing to a log file, then
 * polls the log with short SSH calls. If one SSH connection drops, the build keeps
 * running and the next poll reconnects. Throws with the log tail if the build fails.
 */
async function runDetachedBuild(
  containerName: string,
  ssh: (cmd: string, onLog?: (l: string) => void, timeoutMs?: number) => Promise<string>,
  onLines: (lines: string[]) => void,
  maxMs = 25 * 60_000,
  buildContext?: string,
  dockerfile?: string
): Promise<string> {
  // Logs live in /app/<name>; the build context may be a subfolder (monorepo root directory).
  const dir = `/app/${containerName}`;
  const ctx = buildContext ?? dir;
  // setsid + all three streams redirected: the build is fully detached from this SSH
  // session, so the command returns immediately instead of holding the channel open.
  await ssh(
    'cd '+quote(dir)+' && rm -f build.log build.exit && setsid nohup sh -c '+quote(
      'cd '+quote(ctx)+' && sudo docker build --progress=plain -f '+quote(dockerfile ?? ctx+'/Dockerfile')+
      ' -t '+containerName+':latest . > '+quote(dir+'/build.log')+' 2>&1; echo $? > '+quote(dir+'/build.exit')
    )+' < /dev/null > /dev/null 2>&1 &',
    undefined,
    30_000
  );

  const started = Date.now();
  let shown = 0;
  let fullLog = '';
  let netFailures = 0;

  while (Date.now() - started < maxMs) {
    await new Promise(r => setTimeout(r, 4000));
    try {
      const out = await ssh(`cd ${dir} && tail -n +${shown + 1} build.log 2>/dev/null; echo "__EXIT__$(cat build.exit 2>/dev/null)"`, undefined, 30_000);
      netFailures = 0;
      const marker = out.lastIndexOf('__EXIT__');
      if (marker < 0) throw new Error('Incomplete build status response');
      const body = out.slice(0, marker);
      const exitPart = out.slice(marker + '__EXIT__'.length);
      const lines = body.split('\n').filter(l => l.length > 0);
      shown += body.split('\n').length - 1;
      if (lines.length) { onLines(lines); fullLog = (fullLog + lines.join('\n') + '\n').slice(-32000); }

      const exitCode = exitPart.trim();
      if (/^\d+$/.test(exitCode)) {
        if (exitCode === '0') return fullLog;
        throw new Error(`BUILD_FAILED\n${fullLog}`);
      }
    } catch (err) {
      if ((err as Error).message.startsWith('BUILD_FAILED')) throw err;
      // Transient SSH failure (ECONNRESET etc): the build is still running; poll again.
      if (++netFailures > 30) throw new Error(`Lost connection to VM: ${(err as Error).message}`);
    }
  }
  throw new Error('Build timed out after 25 minutes');
}

// ── Shared helpers for running a built image ──────────────────────────────────

export type Ssh = (cmd: string, onLog?: (l: string) => void, timeoutMs?: number) => Promise<string>;

// /app and Docker may be on different filesystems.
async function checkBuildStorage(ssh: Ssh, addLog: (msg: string) => Promise<void>): Promise<void> {
  const out = await ssh(
    `set -e; sudo mkdir -p /app; root=$(sudo docker info --format '{{.DockerRootDir}}'); ` +
    `for dir in /app "$root"; do sudo df -Pm "$dir" | awk 'NR==2 {print $4}'; done`
  );
  const values = out.trim().split(/\s+/);
  if (values.length !== 2 || values.some(v => !/^\d+$/.test(v))) {
    throw new Error('Could not measure free disk space for the build.');
  }
  const [source, docker] = values.map(Number);
  await addLog(`Free space before upload: /app ${source} MiB, Docker ${docker} MiB.`);
  if (Math.min(source, docker) < 1024) {
    throw new Error('Deploy needs at least 1 GiB free on both the source and Docker filesystems. Clear unused build cache in VM Health or expand the full volume.');
  }
}

/** Next free host port, starting at 4000. */
async function allocateHostPort(): Promise<number> {
  const usedPorts = await deploymentRepository.getUsedPorts();
  let hostPort = 4000;
  while (usedPorts.has(hostPort)) hostPort++;
  return hostPort;
}

/**
 * Write env vars to a root-only file on the VM for `docker run --env-file`.
 * Values go through base64 so no secret appears in a command line or the build log.
 * Returns the docker flag to use ('' when there are none).
 */
export async function writeEnvFile(
  ssh: Ssh, containerName: string, env: Record<string, string>, file = `/app/${containerName}.env`
): Promise<string> {
  const keys = Object.keys(env);
  if (keys.length === 0) return '';
  // docker --env-file is one KEY=VALUE per line; newlines inside values aren't supported.
  const body = keys.map(k => `${k}=${env[k].replace(/\r?\n/g, ' ')}`).join('\n') + '\n';
  await ssh(`umask 077; printf '%s' "${Buffer.from(body).toString('base64')}" | base64 -d > ${file}`);
  return `--env-file ${file}`;
}

/** Start the container, wire Nginx, health-check, and mark the deployment running. */
async function runAndPublish(opts: {
  deploymentId: string; projectId: string; projectName: string;
  containerName: string; hostPort: number; containerPort: number;
  envFlag: string; vmHost: string; ssh: Ssh; addLog: (m: string) => Promise<void>;
  onVerified?: (url: string) => Promise<void>;
}): Promise<void> {
  const { deploymentId, projectId, projectName, containerName, hostPort, containerPort, envFlag, vmHost, ssh, addLog } = opts;

  const subdomain = await projectRepository.ensureSubdomain(projectId, projectName);
  if (!/^[a-z0-9][a-z0-9-]{0,41}$/.test(subdomain)) throw new Error('Invalid project subdomain');
  const hostname = await deploymentHostname(projectId, vmHost);

  const existing = await deploymentRepository.findRunning(projectId);
  await addLog(`Starting container on port ${hostPort}...`);
  await ssh(
    `sudo docker run -d --name ${containerName} --restart unless-stopped --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 ` +
    `-p ${hostPort}:${containerPort} -e NODE_ENV=production -e PORT=${containerPort} ${envFlag} ` +
    `--memory="512m" --cpus="1" ${containerName}:latest`
  );
  await addLog('✓ Container started.');

  await addLog('Running health check...');
  try { await probe(ssh, 'http://127.0.0.1:'+hostPort+'/'); }
  catch (err) {
    const tail=await ssh('sudo docker logs --tail 30 '+containerName+' 2>&1').catch(()=> '');
    await ssh('sudo docker rm -f '+containerName).catch(()=>{});
    if (!(err instanceof ApplicationFailure)) throw err;
    throw new ApplicationFailure(messageOf(err)+'\n'+tail.slice(-3500));
  }
  await addLog('✓ Health check passed.');

  const url = 'https://' + hostname;
  await addLog(`Setting up HTTPS for ${hostname}...`);
  try {
    await updateDomainBackend(ssh, projectId, containerName, hostPort, true);
    // A distinct certificate lineage per hostname allows the deployment domain to change.
    const certId = 'app-' + createHash('sha256').update(hostname).digest('hex').slice(0, 32);
    await installDomain(ssh, projectId, certId, hostname);
    await updateDomainBackend(ssh, projectId, containerName, hostPort);
    const publicResponse = await fetch(url+'/?_cf_verify='+deploymentId, {redirect:'manual',signal:AbortSignal.timeout(15000)});
    await publicResponse.body?.cancel();
    if (publicResponse.headers.get('x-cloudforge-deployment')!==containerName) throw new Error('Public route did not reach the candidate container.');
    if (publicResponse.status<200 || publicResponse.status>=400) throw new ApplicationFailure('Application returned public HTTP '+publicResponse.status);
  // Previously generated HTTP sites pointed directly at a reusable container port.
  // Keep those bookmarks working by forwarding them to the new HTTPS address.
  const legacySite = '/etc/nginx/sites-available/cloudforge-' + subdomain;
  await ssh(`if sudo test -f ${legacySite}; then sudo sed -i -E 's@^[[:space:]]*(proxy_pass http://127[.]0[.]0[.]1:[0-9]+|return 301 https://[^;]+);@        return 301 ${url}$request_uri;@' ${legacySite} && sudo nginx -t && sudo systemctl reload nginx; fi`);
    await opts.onVerified?.(url);
    await deploymentRepository.promote(deploymentId,url,containerName,hostPort);
  } catch(err) {
    if(existing?.containerId && existing.port) {
      await updateDomainBackend(ssh,projectId,existing.containerId,existing.port);
      await addLog('Rolled traffic back to deployment v'+existing.version+'.');
    } else await stopDomainBackend(ssh,projectId,containerName);
    await ssh('sudo docker rm -f '+containerName).catch(()=>{});
    if(err instanceof ApplicationFailure) throw err;
    throw new Error('HTTPS setup or public route verification failed: '+messageOf(err));
  }
  if(existing?.containerId && /^cf-[a-z0-9-]+$/.test(existing.containerId)) {
    await ssh('sudo docker rm -f '+existing.containerId).catch(()=>{});
  }
  await addLog('Deployment successful! Live at: '+url).catch(()=>{});
}

/** The dashboard, GitHub imports and internal projects share this failure boundary. */
export async function deployToVM(deploymentId: string, projectId: string, userId: string): Promise<void> {
  let lease:Awaited<ReturnType<typeof deploymentRepository.acquireLease>>|undefined;
  let cleanup: (()=>Promise<void>) | undefined;
  const platformSecrets = Object.entries(process.env).filter(([k]) => /KEY|SECRET|PASSWORD|TOKEN|DATABASE_URL/i.test(k)).map(([,v])=>v ?? '');
  let clean = redactor(platformSecrets);
  const addLog = (text: string) => deploymentRepository.addLog(deploymentId,clean(text));
  const event = (attempt: number, phase: string, detail: string) =>
    deploymentRepository.addLog(deploymentId,'[repair] '+JSON.stringify({attempt,phase,detail:clean(detail).slice(-4000)}));

  try {
    lease=await deploymentRepository.acquireLease(projectId,deploymentId);
    await deploymentRepository.update(deploymentId,{status:'building'});
    const [project,vm,linked,env] = await Promise.all([
      projectRepository.findByIdAndUser(projectId,userId),vmRepository.get(userId),
      githubService.getLinkedRepo(projectId),envVarRepository.getDecrypted(projectId),
    ]);
    if (!project || !vm) throw new Error('Project or connected VM unavailable.');
    const conn = linked ? await githubService.getConnection(userId) : null;
    clean=redactor([...platformSecrets,...Object.values(env),vm.privateKey,conn?.accessToken ?? '']);
    if (linked?.source === 'github' && !conn) throw new Error('GitHub connection unavailable.');
    const ssh:Ssh=(cmd,onLog,ms=60000)=>runSSH(vm.host,vm.port,vm.username,vm.privateKey,cmd,onLog,ms);
    const upload=(dest:string,data:Buffer)=>uploadBuffer(vm.host,vm.port,vm.username,vm.privateKey,dest,data);
    const sourceRepo=linked?.source==='github';
    const root = sourceRepo ? linked.rootDirectory : '';
    if(root && !safePath(root)) throw new Error('Invalid repository root directory.');
    const slug=project.name.toLowerCase().replace(/[^a-z0-9]/g,'-').slice(0,35);
    const name='cf-'+slug+'-'+deploymentId.slice(0,8);
    const dir='/app/'+name, source=dir+'/source', context=root ? source+'/'+root : source;
    const history='/app/cloudforge-revisions/'+deploymentId;
    const git='cd '+quote(source)+' && git -c core.hooksPath=/dev/null -c user.name=CloudForgeAI -c user.email=repair@cloudforge.local --git-dir='+history+' --work-tree='+quote(source)+' ';
    const prev=await deploymentRepository.findRunning(projectId);
    let published=false;
    await addLog('Checking VM setup (Docker + Nginx)...');
    await bootstrapVM(userId,msg=>{void addLog(msg).catch(()=>{});});
    await checkBuildStorage(ssh,addLog);
    await ssh('sudo mkdir -p /app && sudo install -d -m 700 -o "$(id -u)" -g "$(id -g)" '+dir+' && mkdir -p '+source);
    cleanup=async()=>{
      await ssh('rm -rf -- '+dir+'; rm -f -- '+dir+'.env');
      if(!published) await ssh('sudo docker image rm '+name+':latest >/dev/null 2>&1 || true');
    };
    async function checkout(sha:string) {
      const archive=await githubService.downloadTarball(conn!.accessToken,linked!.githubRepo,sha);
      await upload(dir+'/repo.tar.gz',archive);
      await ssh('rm -rf -- '+source+' && mkdir '+source+' && tar -xzf '+dir+'/repo.tar.gz -C '+source+' --strip-components=1 --no-same-owner && rm '+dir+'/repo.tar.gz');
      await ssh('test "$(realpath '+quote(context)+')" = '+quote(context));
    }
    let sha='',branch=linked?.defaultBranch ?? 'main', dockerfile:string|null, port:number;
    const nativeFiles = sourceRepo ? [] : (await fileRepository.findAllByProject(projectId)).filter(f=>!f.isDirectory);
    if(sourceRepo && linked && conn) {
      const commit=await githubService.getLatestCommit(conn.accessToken,linked.githubRepo,branch);
      sha=commit.sha;
      if(sourceRepo) await deploymentRepository.setSource(deploymentId,branch,sha,clean(commit.message));
    }
    if(sourceRepo && conn) {
      await addLog('Fetching '+linked.githubRepo+' at '+sha.slice(0,12));
      const {plan}=await detectRepoFramework(conn.accessToken,linked.githubRepo,sha,root);
      dockerfile=plan.dockerfile; port=plan.containerPort;
      await checkout(sha);
    } else {
      await addLog('Uploading project snapshot...');
      await upload(dir+'/source.tar.gz',await archiveSnapshot(nativeFiles));
      await ssh('tar -xzf '+dir+'/source.tar.gz -C '+source+' && rm '+dir+'/source.tar.gz');
      dockerfile=generateDockerfile(project.language,nativeFiles.map(f=>f.path));
      port=getNginxPort(project.language);
    }
    const df= dockerfile===null ? context+'/Dockerfile' : dir+'/Dockerfile';
    if(dockerfile!==null) await upload(df,Buffer.from(dockerfile));
    async function build() {
      await checkBuildStorage(ssh,addLog);
      await addLog('Building Docker image...');
      let pending:Promise<void>=Promise.resolve();
      try {
        await runDetachedBuild(name,ssh,lines=>{
          const chunk=lines.map(l=>'  '+l).join('\n');
          pending=pending.then(()=>addLog(chunk));
        },25*60000,context,df);
      } catch(err) {
        const reason=clean(messageOf(err));
        if(reason.startsWith('BUILD_FAILED\n')) throw new ApplicationFailure(reason.slice(-4000));
        throw err;
      } finally { await pending; }
      await addLog('✓ Docker image built successfully.');
    }
    async function publishApp(report?:RepairEvent) {
      await lease!.renew();
      const envFlag=await writeEnvFile(ssh,name,env);
      try {
        await runAndPublish({deploymentId,projectId,projectName:project!.name,containerName:name,hostPort:await allocateHostPort(),
          containerPort:port,envFlag,vmHost:vm!.host,ssh,addLog,onVerified:report ? url=>report('Verified',url) : undefined});
        published=true;
      } finally { if(envFlag) await ssh('rm -f -- '+dir+'.env').catch(()=>{}); }
    }

    try { await build(); await publishApp(); return; }
    catch(initial) {
      if(failureKind(initial)!=='application') throw initial;
      if(prev) await addLog('Previous production v'+prev.version+' remains available during repair.');
      // A separately linked IDE project may contain unpublished edits. Never apply its
      // patch to a GitHub tree that differs from the actual input that was tested.
      if(linked && !sourceRepo) {
        if (!conn) throw new Error('GitHub connection unavailable for publishing the repair.');
        sha=await githubService.matchingHead(conn.accessToken,linked.githubRepo,branch,nativeFiles);
      }
      if(!linked) {
        await ssh('sudo install -d -m 700 -o "$(id -u)" -g "$(id -g)" '+history+' && git init --bare --initial-branch=main '+history);
        await ssh(git+'add --force -- . && '+git+'commit --allow-empty -m "Deployment input"');
        sha=(await ssh(git+'rev-parse HEAD')).trim();
      }
      const docker:DockerCommand=(args,log,ms)=>ssh('sudo docker '+args.map(quote).join(' '),log,ms);
      const uid=(await ssh('id -u')).trim();
      const workspace=await openRepairWorkspace(docker,context,clean,uid);
      await repairApplication({deploymentId,projectId,userId,base:sha,failure:initial,workspace,clean,report:event,
        validate:async(report)=>{
          await checkSource(docker,context,workspace.paths,report);
          await build();
          await report('Passed','Production image built');
          await smokeImage(ssh,name,port,report);
        },
        commit:async(branch,parent,delta)=>{
          await lease!.renew();
          sha=parent;
          if(branch===linked?.defaultBranch) throw new Error('Repair branch collides with the source branch.');
          if(linked && conn) {
            sha=await githubService.publishRepair(conn.accessToken,linked.githubRepo,sha,branch,
              delta.map(([p,content])=>({path:root?root+'/'+p:p,content})));
          } else {
            await ssh(git+'add --force -- .');
            const tree=(await ssh(git+'write-tree')).trim();
            if(!/^[a-f0-9]{40}$/.test(tree) || !/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid internal Git revision.');
            sha=(await ssh(git+'commit-tree '+tree+' -p '+sha+' -m "Repair deployment after passing validation"')).trim();
            if(!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Could not create internal repair commit.');
            await ssh(git+'update-ref refs/heads/'+branch+' '+sha+' '+ '0'.repeat(40));
          }
          return {branch,sha,github:!!linked};
        },
        redeploy:async(revision,report)=>{
          sha=revision.sha;
          if(linked) await checkout(sha);
          else {
            await ssh(git+'archive --format=tar --output='+dir+'/revision.tar '+sha+' && rm -rf '+source+' && mkdir '+source+' && tar -xf '+dir+'/revision.tar -C '+source+' && rm '+dir+'/revision.tar');
          }
          await build(); await publishApp(report);
        },
      });
    }
  } catch(err) {
    const message=clean(messageOf(err));
    await event(0,'Stopped',failureKind(err)+' failure: '+message);
    await addLog('✗ Deployment failed: '+message);
    await deploymentRepository.update(deploymentId,{status:'failed',error:message.slice(-4000)});
  } finally {
    try { await cleanup?.(); } catch { logger.warn('Deployment scratch cleanup failed',{deploymentId}); }
    try { await lease?.release(); }
    finally {
      // A push that arrived during this deploy is deployed now (after the lease is free).
      try { await runPendingAutoDeploy(projectId); } catch { /* best-effort */ }
    }
  }
}

// ── Instant rollback + runtime logs ───────────────────────────────────────────

/** Container names are generated by us; check the shape before putting one in a shell command. */
const CONTAINER_NAME_RE = /^cf-[a-z0-9-]{1,80}$/;

/** Port the app listens on inside the container, derived the same way the deploy did. */
export async function containerPortFor(projectId: string, language: string): Promise<number> {
  const linked = await githubService.getLinkedRepo(projectId);
  if (linked?.source === 'github') {
    return ['static', 'vite', 'cra'].includes(linked.framework ?? '') ? 80 : 3000;
  }
  return getNginxPort(language);
}

/**
 * Roll back by starting an earlier deployment's image as a new production deployment.
 * No rebuild: every deployment's image stays on the VM tagged "<container>:latest".
 * The rollback uses the project's current environment variables.
 */
export async function rollbackToDeployment(
  deploymentId: string,
  targetId: string,
  projectId: string,
  userId: string
): Promise<void> {
  let lease:Awaited<ReturnType<typeof deploymentRepository.acquireLease>>|undefined;
  const addLog = async (msg: string) => {
    logger.info(`[deploy:${deploymentId}] ${msg}`);
    await deploymentRepository.addLog(deploymentId, msg);
  };

  try {
    lease=await deploymentRepository.acquireLease(projectId,deploymentId);
    await deploymentRepository.update(deploymentId, { status: 'building' });
    const [project, vm, target] = await Promise.all([
      projectRepository.findByIdAndUser(projectId, userId),
      vmRepository.get(userId),
      deploymentRepository.findById(targetId),
    ]);
    if (!project) throw new Error('Project not found');
    if (!vm) throw new Error('No VM connected. Connect your AWS VM in Settings first.');
    if (!target || target.projectId !== projectId || !target.containerId || !CONTAINER_NAME_RE.test(target.containerId)) {
      throw new Error('That deployment cannot be rolled back to.');
    }

    const ssh: Ssh = (cmd, onLog, timeoutMs = 60_000) =>
      runSSH(vm.host, vm.port, vm.username, vm.privateKey, cmd, onLog, timeoutMs, msg => { void addLog(msg).catch(() => {}); });

    await addLog(`Rolling back to v${target.version}${target.commitSha ? ` (${target.commitSha.slice(0, 7)})` : ''}...`);
    const has = await ssh(`sudo docker image inspect ${target.containerId}:latest > /dev/null 2>&1 && echo yes || echo no`);
    if (!has.includes('yes')) {
      throw new Error(`The image for v${target.version} is no longer on the VM. Redeploy that commit instead.`);
    }
    if (target.branch && target.commitSha) {
      await deploymentRepository.setSource(deploymentId, target.branch, target.commitSha, target.commitMessage ?? '');
    }

    const hostPort = await allocateHostPort();
    const slug = project.name.toLowerCase().replace(/[^a-z0-9]/g, '-').replace(/-+/g, '-').slice(0, 40);
    const containerName = `cf-${slug}-${deploymentId.slice(0, 8)}`;

    await ssh(`sudo docker tag ${target.containerId}:latest ${containerName}:latest`);
    await addLog(`✓ Reusing the v${target.version} image (no rebuild).`);

    const env = await envVarRepository.getDecrypted(projectId);
    const envFlag = await writeEnvFile(ssh, containerName, env);
    const containerPort = await containerPortFor(projectId, project.language);

    await runAndPublish({
      deploymentId, projectId, projectName: project.name, containerName, hostPort, containerPort,
      envFlag, vmHost: vm.host, ssh, addLog,
    });
  } catch (err) {
    const message = (err as Error).message;
    logger.error('Rollback failed', { deploymentId, message });
    await deploymentRepository.addLog(deploymentId, `\n✗ Rollback failed: ${message}`);
    await deploymentRepository.update(deploymentId, { status: 'failed', error: message });
  } finally {
    await lease?.release();
  }
}

/** Last lines of the app's own output (stdout/stderr) from its running container. */
export async function getRuntimeLogs(deploymentId: string, userId: string, tail = 300): Promise<{ running: boolean; logs: string }> {
  const d = await deploymentRepository.findById(deploymentId);
  if (!d || d.userId !== userId) throw new Error('Deployment not found');
  if (!d.containerId || !CONTAINER_NAME_RE.test(d.containerId)) return { running: false, logs: '' };
  const vm = await vmRepository.get(userId);
  if (!vm) throw new Error('No VM connected.');

  const n = Math.min(Math.max(Math.floor(tail), 10), 2000);
  const out = await runSSH(vm.host, vm.port, vm.username, vm.privateKey,
    `sudo docker logs --tail ${n} --timestamps ${d.containerId} 2>&1 || echo "__NO_CONTAINER__"`, undefined, 30_000);
  if (out.includes('__NO_CONTAINER__') || /No such container/i.test(out)) {
    return { running: false, logs: '' };
  }
  const env=await envVarRepository.getDecrypted(d.projectId);
  return { running: true, logs: redactor([...Object.values(env),vm.privateKey])(out) };
}

export async function stopVMDeployment(deploymentId: string, userId: string): Promise<void> {
  const deployment = await deploymentRepository.findById(deploymentId);
  if (!deployment?.containerId) return;

  const vm = await vmRepository.get(userId);
  if (!vm) return;

  try {
    await stopDomainBackend(cmd => runSSH(vm.host, vm.port, vm.username, vm.privateKey, cmd), deployment.projectId, deployment.containerId);
    await runSSH(vm.host, vm.port, vm.username, vm.privateKey,
      `sudo docker stop ${deployment.containerId} 2>/dev/null || true && sudo docker rm ${deployment.containerId} 2>/dev/null || true`
    );
    await deploymentRepository.update(deploymentId, { status: 'stopped' });
    logger.info('VM deployment stopped', { deploymentId });
  } catch (err) {
    logger.warn('Failed to stop VM deployment', { deploymentId, error: (err as Error).message });
    throw err;
  }
}

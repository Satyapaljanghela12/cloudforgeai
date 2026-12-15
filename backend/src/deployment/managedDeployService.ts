import fs from 'fs';
import fsp from 'fs/promises';
import os from 'os';
import path from 'path';
import { Readable } from 'node:stream';
import * as tar from 'tar';
import { config, isManagedHostingConfigured } from '../config/env';
import { deploymentRepository, type Deployment } from '../repositories/deploymentRepository';
import { projectRepository } from '../repositories/projectRepository';
import { fileRepository } from '../repositories/fileRepository';
import { envVarRepository } from '../repositories/envVarRepository';
import { githubService } from '../services/githubService';
import { detectRepoFramework } from '../services/repoImportService';
import { ApiError } from '../utils/ApiError';
import { logger } from '../utils/logger';
import { runSSH } from './sshService';
import { writeSnapshot } from './sourceSnapshot';
import { extractRepoTarball, getDeploymentDocker } from './deploymentService';
import { containerPortFor, generateDockerfile, getNginxPort, writeEnvFile, type Ssh } from './sshDeployService';
import { locked, writeConfig } from './domainProxy';
import { ApplicationFailure, messageOf, redactor, safePath } from './repairWorkspace';
import { pushImage, removeLocalImage, retagImage } from './ecrService';
import { imageTag, isSafeHostname, isSafeSlug, managedContainerName, managedHostname, managedSlug } from './managedNaming';
import { runPendingAutoDeploy } from '../services/autoDeployService';

/**
 * CloudOne managed hosting: build on the backend host, push to ECR, run on the
 * shared apps server behind nginx at https://<slug>.<APPS_DOMAIN>.
 *
 * Jobs run one at a time through a module-level promise chain so builds never
 * compete for the backend's CPU/RAM. A per-project deployment lease (shared with
 * the VM and local flows) prevents concurrent deploys of the same project.
 *
 * Everything interpolated into a remote shell script is validated first
 * (slug, hostname, ports, image reference, email, container name).
 */

const PORT_MIN = 5000;
const PORT_MAX = 5999;
const BUILD_TIMEOUT_MS = 15 * 60_000;
const KEEP_IMAGES = 3;

const REPO_RE = /^[a-z0-9.-]+(?::\d{1,5})?\/[a-z0-9._/-]+$/;
const REF_RE = /^[a-z0-9.-]+(?::\d{1,5})?\/[a-z0-9._/-]+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const REGION_RE = /^[a-z]{2}(?:-[a-z]+)+-\d$/;
const EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,24}$/;
const CONTAINER_RE = /^cf-app-[a-z0-9-]{1,60}$/;

// ── Queue ─────────────────────────────────────────────────────────────────────

let queue: Promise<void> = Promise.resolve();

function enqueue(name: string, job: () => Promise<void>): void {
  queue = queue.then(job).catch((err) => logger.error('Managed deploy job crashed', { job: name, message: messageOf(err) }));
}

// ── Validation + SSH ──────────────────────────────────────────────────────────

function assertPort(p: number): number {
  if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Invalid port.');
  return p;
}

function assertRef(ref: string): string {
  if (!REF_RE.test(ref)) throw new Error('Invalid image reference.');
  return ref;
}

function assertContainer(name: string): string {
  if (!CONTAINER_RE.test(name)) throw new Error('Invalid container name.');
  return name;
}

function repository(): string {
  if (!REPO_RE.test(config.ecrRepository)) throw new Error('ECR_REPOSITORY is not a valid repository reference.');
  return config.ecrRepository;
}

/** Private key is read on every call and never logged or returned. */
function readKey(): string {
  return fs.readFileSync(config.appsSshKeyPath, 'utf8');
}

function appsSsh(onRetry?: (msg: string) => void): Ssh {
  return (cmd, onLog, timeoutMs = 120_000) =>
    runSSH(config.appsHost, config.appsSshPort, config.appsSshUser, readKey(), cmd, onLog, timeoutMs, onRetry);
}

function platformSecrets(): string[] {
  return Object.entries(process.env)
    .filter(([k]) => /KEY|SECRET|PASSWORD|TOKEN|DATABASE_URL/i.test(k))
    .map(([, v]) => v ?? '');
}

/** Paths and names derived from a slug; all values validated. */
function siteNames(slug: string) {
  if (!isSafeSlug(slug)) throw new Error('Invalid slug.');
  const host = managedHostname(slug, config.appsDomain);
  if (!isSafeHostname(host)) throw new Error('Invalid hostname.');
  return {
    host,
    upstreamName: 'cf_app_' + slug.replace(/-/g, '_'),
    upstreamFile: `/etc/nginx/conf.d/cf-app-${slug}-upstream.conf`,
    siteFile: `/etc/nginx/sites-available/cf-app-${slug}`,
    enabledFile: `/etc/nginx/sites-enabled/cf-app-${slug}`,
  };
}

// ── Apps server steps ─────────────────────────────────────────────────────────

let bootstrapped = false;

/** Idempotent install of docker, nginx, certbot (+nginx plugin) and the AWS CLI. Once per process. */
async function bootstrapAppsServer(ssh: Ssh, addLog: (m: string) => Promise<void>): Promise<void> {
  if (bootstrapped) return;
  await addLog('Checking apps server setup (Docker, Nginx, Certbot, AWS CLI)...');
  await ssh(
    `set -e
export DEBIAN_FRONTEND=noninteractive
export PATH="$PATH:/snap/bin"
if ! command -v docker >/dev/null 2>&1; then curl -fsSL https://get.docker.com | sudo sh; fi
need=""
command -v nginx >/dev/null 2>&1 || need="$need nginx"
command -v certbot >/dev/null 2>&1 || need="$need certbot"
dpkg -s python3-certbot-nginx >/dev/null 2>&1 || need="$need python3-certbot-nginx"
if [ -n "$need" ]; then sudo apt-get update -qq && sudo -E apt-get install -y -qq $need; fi
sudo systemctl enable --now nginx >/dev/null 2>&1 || true
command -v aws >/dev/null 2>&1 || sudo snap install aws-cli --classic`,
    undefined,
    10 * 60_000,
  );
  bootstrapped = true;
  await addLog('✓ Apps server ready.');
}

async function pullOnServer(ssh: Ssh, ref: string, addLog: (m: string) => Promise<void>): Promise<void> {
  assertRef(ref);
  const registry = ref.split('/')[0];
  if (!REGION_RE.test(config.awsRegion)) throw new Error('Invalid AWS_REGION.');
  await addLog('Pulling image on the apps server...');
  // The registry password only travels through the pipe; it is never echoed or logged.
  await ssh(
    `set -e
export PATH="$PATH:/snap/bin"
aws ecr get-login-password --region ${config.awsRegion} | sudo docker login --username AWS --password-stdin ${registry} >/dev/null
sudo docker pull -q ${ref} >/dev/null`,
    undefined,
    10 * 60_000,
  );
  await addLog('✓ Image pulled.');
}

/** Start the container on the lowest free port in 5000-5999 (DB + `ss -ltn` both checked). */
async function startContainer(
  ssh: Ssh, container: string, ref: string, containerPort: number, envFlag: string,
): Promise<number> {
  assertContainer(container); assertRef(ref); assertPort(containerPort);
  if (envFlag && envFlag !== `--env-file /tmp/${container}.env`) throw new Error('Invalid env file flag.');
  const used = new Set(await deploymentRepository.findRunningManagedPorts());
  const candidates: number[] = [];
  for (let p = PORT_MIN; p <= PORT_MAX && candidates.length < 50; p++) if (!used.has(p)) candidates.push(p);
  if (!candidates.length) throw new Error('No free host ports left on the apps server.');
  const out = await ssh(
    `set -e
PORT=""
for p in ${candidates.join(' ')}; do
  if ! ss -ltn | awk 'NR>1 {print $4}' | grep -Eq "[:.]$p\\$"; then PORT=$p; break; fi
done
[ -n "$PORT" ] || { echo "No free host port on the apps server" >&2; exit 1; }
${envFlag ? `chmod 600 /tmp/${container}.env` : ''}
sudo docker rm -f ${container} >/dev/null 2>&1 || true
sudo docker run -d --name ${container} --restart unless-stopped -p 127.0.0.1:$PORT:${containerPort} \\
  --memory 512m --cpus 0.5 --security-opt no-new-privileges \\
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \\
  ${envFlag} -e PORT=${containerPort} ${ref} >/dev/null
echo "__PORT__$PORT"`,
  );
  const m = out.match(/__PORT__(\d+)/);
  if (!m) throw new Error('Could not determine the host port of the new container.');
  return assertPort(Number(m[1]));
}

/** Up to 20 tries, 3 s apart; any HTTP status counts as healthy. */
async function healthCheck(ssh: Ssh, port: number): Promise<boolean> {
  assertPort(port);
  const out = await ssh(
    `for i in $(seq 1 20); do
  code=$(curl -s -o /dev/null -m 5 -w '%{http_code}' http://127.0.0.1:${port}/ || true)
  if [ -n "$code" ] && [ "$code" != "000" ]; then echo "__HEALTHY__$code"; exit 0; fi
  sleep 3
done
echo "__UNHEALTHY__"`,
    undefined,
    3 * 60_000,
  );
  return out.includes('__HEALTHY__');
}

/**
 * Nginx layout (keeps TLS across redeploys):
 * - conf.d/cf-app-<slug>-upstream.conf holds only `upstream cf_app_<slug> { server 127.0.0.1:<port>; }`
 *   and is rewritten on every deploy, so switching containers only changes the port there.
 * - sites-available/cf-app-<slug> is written once (only if missing) and proxies to that upstream.
 *   Certbot then edits this file to add the 443 server and redirect; since later deploys never
 *   rewrite it, the TLS config is preserved.
 * Changes run under the same flock as the VM domain proxy and are rolled back if `nginx -t` fails.
 */
async function pointNginx(ssh: Ssh, slug: string, port: number): Promise<void> {
  assertPort(port);
  const n = siteNames(slug);
  const upstream = `# Managed by CloudOne. Rewritten on every deploy.\nupstream ${n.upstreamName} { server 127.0.0.1:${port}; }\n`;
  const site = `# Managed by CloudOne. Written once; Certbot adds TLS here.
# The backend port lives in ${n.upstreamFile}.
server {
    listen 80;
    server_name ${n.host};
    client_max_body_size 50m;
    location / {
        proxy_pass http://${n.upstreamName};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }
}
`;
  await locked(ssh, `UP=${n.upstreamFile}
SITE=${n.siteFile}
NEWSITE=0
if [ -f $UP ]; then cp $UP $UP.bak; fi
${writeConfig(n.upstreamFile, upstream)}
if [ ! -f $SITE ]; then
NEWSITE=1
${writeConfig(n.siteFile, site)}
fi
ln -sf $SITE ${n.enabledFile}
if ! nginx -t || ! systemctl reload nginx; then
  if [ -f $UP.bak ]; then mv $UP.bak $UP; else rm -f $UP; fi
  if [ "$NEWSITE" = 1 ]; then rm -f $SITE ${n.enabledFile}; fi
  nginx -t >/dev/null 2>&1 && systemctl reload nginx || true
  exit 1
fi
rm -f $UP.bak`);
}

/**
 * Ensure the site has TLS. Runs certbot when the site file has no ssl_certificate yet
 * (first deploy, or the site was removed by a stop); with an existing certificate certbot
 * reuses it (--keep-until-expiring). Failure is a warning; returns whether TLS is active.
 */
async function ensureTls(ssh: Ssh, slug: string, addLog: (m: string) => Promise<void>): Promise<boolean> {
  const n = siteNames(slug);
  const email = config.certbotEmail.trim();
  const canIssue = email !== '' && EMAIL_RE.test(email);
  if (email && !canIssue) await addLog('⚠ CERTBOT_EMAIL is not a valid address; skipping HTTPS setup.');
  const issue = canIssue
    ? `if ! grep -q ssl_certificate ${n.siteFile}; then
  if ! CB_OUT=$(certbot --nginx -d ${n.host} --non-interactive --agree-tos -m ${email} --redirect --keep-until-expiring 2>&1); then
    echo "__CERTBOT_FAILED__"
    printf '%s\\n' "$CB_OUT" | grep -v '^ *$' | tail -n 8 | sed 's/^/__CB__/'
  fi
fi
`
    : '';
  const out = await locked(ssh, `${issue}if grep -q ssl_certificate ${n.siteFile} && [ -d /etc/letsencrypt/live/${n.host} ]; then echo "__TLS_YES__"; else echo "__TLS_NO__"; fi`)
    .catch(async (err) => {
      await addLog('⚠ HTTPS check failed: ' + messageOf(err).slice(0, 500));
      return '__TLS_NO__';
    });
  if (out.includes('__CERTBOT_FAILED__')) {
    await addLog('⚠ Certbot could not issue a certificate; serving over HTTP for now.');
    const reason = out.split('\n').filter((l) => l.startsWith('__CB__')).map((l) => '  ' + l.slice(6)).join('\n');
    if (reason) await addLog(reason.slice(-1500));
  }
  return out.includes('__TLS_YES__');
}

/** Best-effort: keep the newest KEEP_IMAGES images for this slug on the apps server. */
async function pruneImages(ssh: Ssh, slug: string): Promise<void> {
  if (!isSafeSlug(slug)) return;
  const repo = repository();
  await ssh(
    `sudo docker images ${repo} --format '{{.Tag}}' | grep -E '^${slug}-[a-f0-9]{8}$' | tail -n +${KEEP_IMAGES + 1} | while read -r t; do sudo docker rmi ${repo}:$t >/dev/null 2>&1 || true; done; true`,
  ).catch(() => {});
}

/**
 * Run an already-pushed image on the apps server, health-check it, point nginx at it,
 * then retire the previous managed container of the project.
 */
async function runOnAppsServer(opts: {
  deploymentId: string; projectId: string; slug: string; ref: string; containerPort: number;
  env: Record<string, string>; ssh: Ssh; clean: (s: string) => string; addLog: (m: string) => Promise<void>;
  renew: () => Promise<void>;
}): Promise<void> {
  const { deploymentId, projectId, slug, ref, containerPort, env, ssh, clean, addLog } = opts;
  const container = assertContainer(managedContainerName(slug, deploymentId));
  const { host } = siteNames(slug);
  assertRef(ref); assertPort(containerPort);

  await bootstrapAppsServer(ssh, addLog);
  await pullOnServer(ssh, ref, addLog);
  await opts.renew();

  const envFile = `/tmp/${container}.env`;
  let port: number;
  try {
    const envFlag = await writeEnvFile(ssh, container, env, envFile);
    await addLog('Starting container...');
    port = await startContainer(ssh, container, ref, containerPort, envFlag);
  } finally {
    await ssh(`rm -f -- ${envFile}`).catch(() => {});
  }
  await addLog(`✓ Container started on port ${port}.`);

  await addLog('Running health check...');
  if (!(await healthCheck(ssh, port))) {
    const tail = await ssh(`sudo docker logs --tail 30 ${container} 2>&1 || true`).catch(() => '');
    await ssh(`sudo docker rm -f ${container} >/dev/null 2>&1 || true`).catch(() => {});
    throw new ApplicationFailure('Application did not respond on its port within 60 s.\n' + clean(tail).slice(-3500));
  }
  await addLog('✓ Health check passed.');

  try {
    await pointNginx(ssh, slug, port);
  } catch (err) {
    await ssh(`sudo docker rm -f ${container} >/dev/null 2>&1 || true`).catch(() => {});
    throw new Error('Nginx configuration failed: ' + messageOf(err));
  }
  await addLog(`✓ Nginx routes ${host} to the new container.`);

  const tls = await ensureTls(ssh, slug, addLog);
  const url = (tls ? 'https://' : 'http://') + host;

  // Swap: retire previous managed containers of this project only (VM deployments are untouched).
  const previous = (await deploymentRepository.findByProject(projectId))
    .filter((d) => d.target === 'managed' && d.status === 'running' && d.id !== deploymentId);
  await deploymentRepository.update(deploymentId, { status: 'running', url, containerId: container, port });
  for (const old of previous) {
    if (old.containerId && CONTAINER_RE.test(old.containerId) && old.containerId !== container) {
      await ssh(`sudo docker rm -f ${old.containerId} >/dev/null 2>&1 || true`).catch(() => {});
    }
    await deploymentRepository.update(old.id, { status: 'stopped' });
  }

  await pruneImages(ssh, slug);
  await addLog('Deployment successful! Live at: ' + url);
}

// ── Build ─────────────────────────────────────────────────────────────────────

/** Build `context` on the backend's Docker with a 15 min limit; streams redacted log lines. */
async function buildImage(
  context: string, dockerfile: string, ref: string, addLog: (m: string) => Promise<void>,
): Promise<void> {
  const docker = getDeploymentDocker();
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<void> = Promise.resolve();
  let tail = '';
  try {
    const stream = await docker.buildImage(Readable.from(tar.c({ cwd: context }, ['.'])), {
      t: ref,
      dockerfile,
      memory: 2 * 1024 * 1024 * 1024,
      memswap: 3 * 1024 * 1024 * 1024,
      abortSignal: abort.signal,
    });
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        abort.abort();
        (stream as unknown as { destroy?: () => void }).destroy?.();
        reject(new Error('Build timed out after 15 minutes.'));
      }, BUILD_TIMEOUT_MS);
      docker.modem.followProgress(
        stream,
        (err: Error | null) => (err ? reject(new ApplicationFailure('Image build failed: ' + messageOf(err) + '\n' + tail)) : resolve()),
        (e: { stream?: string; error?: string; errorDetail?: { message?: string } }) => {
          const line = e.stream || e.error;
          if (line) {
            tail = (tail + line).slice(-3500);
            const text = '  ' + line.trimEnd();
            pending = pending.then(() => addLog(text)).catch(() => {});
          }
          if (e.error || e.errorDetail) reject(new ApplicationFailure('Image build failed:\n' + tail));
        },
      );
    });
  } finally {
    clearTimeout(timer);
    await pending;
  }
}

// ── Jobs ──────────────────────────────────────────────────────────────────────

function logHelpers(deploymentId: string) {
  let clean = redactor(platformSecrets());
  return {
    clean: (s: string) => clean(s),
    setSecrets: (extra: string[]) => { clean = redactor([...platformSecrets(), ...extra]); },
    addLog: (m: string) => deploymentRepository.addLog(deploymentId, clean(m)),
  };
}

async function fail(deploymentId: string, clean: (s: string) => string, err: unknown): Promise<void> {
  const message = clean(messageOf(err));
  logger.warn('Managed deployment failed', { deploymentId });
  await deploymentRepository.addLog(deploymentId, '✗ Deployment failed: ' + message).catch(() => {});
  await deploymentRepository.update(deploymentId, { status: 'failed', error: message.slice(-4000) }).catch(() => {});
}

async function buildAndRun(deploymentId: string, projectId: string, userId: string, slug: string): Promise<void> {
  const log = logHelpers(deploymentId);
  const { addLog, clean } = log;
  let lease: Awaited<ReturnType<typeof deploymentRepository.acquireLease>> | undefined;
  let scratch: string | undefined;
  let localRef: string | undefined;
  try {
    lease = await deploymentRepository.acquireLease(projectId, deploymentId);
    await deploymentRepository.update(deploymentId, { status: 'building' });
    const [project, linked, env] = await Promise.all([
      projectRepository.findByIdAndUser(projectId, userId),
      githubService.getLinkedRepo(projectId),
      envVarRepository.getDecrypted(projectId),
    ]);
    if (!project) throw new Error('Project not found.');
    const fromGithub = linked?.source === 'github';
    const conn = fromGithub ? await githubService.getConnection(userId) : null;
    log.setSecrets([...Object.values(env), conn?.accessToken ?? '', readKey()]);
    const ssh = appsSsh((m) => { void addLog(m).catch(() => {}); });

    // 1. Source in a temp dir
    scratch = await fsp.mkdtemp(path.join(os.tmpdir(), 'cloudone-managed-'));
    const source = path.join(scratch, 'source');
    let context = source;
    let generated: string | null;
    let containerPort: number;
    if (fromGithub && linked) {
      if (!conn) throw new Error('GitHub connection unavailable.');
      const root = linked.rootDirectory;
      if (root && !safePath(root)) throw new Error('Invalid repository root directory.');
      const head = await githubService.getLatestCommit(conn.accessToken, linked.githubRepo, linked.defaultBranch);
      await deploymentRepository.setSource(deploymentId, linked.defaultBranch, head.sha, clean(head.message));
      await addLog(`Fetching ${linked.githubRepo} at ${head.sha.slice(0, 12)}...`);
      const { plan } = await detectRepoFramework(conn.accessToken, linked.githubRepo, head.sha, root);
      const bytes = await githubService.downloadTarball(conn.accessToken, linked.githubRepo, head.sha);
      context = await extractRepoTarball(bytes, source, root);
      generated = plan.dockerfile;
      containerPort = plan.containerPort;
      await addLog(`Detected ${plan.label}.`);
    } else {
      await addLog('Preparing project files...');
      const files = (await fileRepository.findAllByProject(projectId)).filter((f) => !f.isDirectory);
      await fsp.mkdir(source);
      await writeSnapshot(source, files);
      generated = generateDockerfile(project.language, files.map((f) => f.path));
      containerPort = getNginxPort(project.language);
    }
    const dockerfile = generated === null ? 'Dockerfile' : `.cloudone-${deploymentId}.Dockerfile`;
    if (generated !== null) await fsp.writeFile(path.join(context, dockerfile), generated, { flag: 'wx' });

    // 2. Build
    localRef = assertRef(`${repository()}:${imageTag(slug, deploymentId)}`);
    await addLog('Building Docker image...');
    await buildImage(context, dockerfile, localRef, addLog);
    await addLog('✓ Docker image built.');
    await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
    scratch = undefined;
    await lease.renew();

    // 3. Push
    await addLog('Pushing image to the registry...');
    const remote = assertRef(await pushImage(getDeploymentDocker(), localRef, (l) => { void addLog('  ' + l).catch(() => {}); }));
    await addLog('✓ Image pushed.');
    await removeLocalImage(getDeploymentDocker(), localRef);
    localRef = undefined;
    await lease.renew();

    // 4 + 5. Run, route, save
    await runOnAppsServer({ deploymentId, projectId, slug, ref: remote, containerPort, env, ssh, clean, addLog, renew: lease.renew });
  } catch (err) {
    await fail(deploymentId, clean, err);
  } finally {
    if (scratch) await fsp.rm(scratch, { recursive: true, force: true }).catch(() => {});
    if (localRef) await removeLocalImage(getDeploymentDocker(), localRef);
    await lease?.release().catch(() => {});
    // A push that arrived during this deploy is deployed now (it only enqueues a new job).
    try { await runPendingAutoDeploy(projectId); } catch { /* best-effort */ }
  }
}

async function redeployImage(deploymentId: string, target: Deployment): Promise<void> {
  const log = logHelpers(deploymentId);
  const { addLog, clean } = log;
  let lease: Awaited<ReturnType<typeof deploymentRepository.acquireLease>> | undefined;
  try {
    lease = await deploymentRepository.acquireLease(target.projectId, deploymentId);
    await deploymentRepository.update(deploymentId, { status: 'building' });
    const project = await projectRepository.findByIdAndUser(target.projectId, target.userId);
    if (!project) throw new Error('Project not found.');
    if (!target.slug || !isSafeSlug(target.slug)) throw new Error('That deployment cannot be rolled back to.');
    const env = await envVarRepository.getDecrypted(target.projectId);
    log.setSecrets([...Object.values(env), readKey()]);
    if (target.branch && target.commitSha) {
      await deploymentRepository.setSource(deploymentId, target.branch, target.commitSha, target.commitMessage ?? '');
    }
    await addLog(`Rolling back to v${target.version} (reusing its image, no rebuild)...`);
    // Give this deployment its own tag (registry-side manifest copy) so it can itself be a rollback target.
    repository();
    const ref = assertRef(await retagImage(imageTag(target.slug, target.id), imageTag(target.slug, deploymentId)));
    const containerPort = await containerPortFor(target.projectId, project.language);
    const ssh = appsSsh((m) => { void addLog(m).catch(() => {}); });
    await runOnAppsServer({
      deploymentId, projectId: target.projectId, slug: target.slug, ref, containerPort, env, ssh, clean, addLog, renew: lease.renew,
    });
  } catch (err) {
    await fail(deploymentId, clean, err);
  } finally {
    await lease?.release().catch(() => {});
  }
}

async function assertNoActiveDeploy(projectId: string): Promise<void> {
  const active = await deploymentRepository.findActive(projectId);
  if (active && Date.now() - new Date(active.updatedAt).getTime() < 30 * 60_000) {
    throw ApiError.conflict(`Deployment v${active.version} is already in progress.`);
  }
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Create a managed deployment and queue its build; returns the pending record immediately. */
export async function startManagedDeploy(userId: string, projectId: string): Promise<Deployment> {
  if (!isManagedHostingConfigured()) throw ApiError.badRequest('CloudOne hosting is not configured yet');
  const project = await projectRepository.findByIdAndUser(projectId, userId);
  if (!project) throw ApiError.notFound('Project not found');
  await assertNoActiveDeploy(projectId);
  const slug = managedSlug(project.name, project.id);
  const version = await deploymentRepository.getNextVersion(projectId);
  const deployment = await deploymentRepository.create({ projectId, userId, version, target: 'managed', slug });
  await deploymentRepository.addLog(deployment.id, 'Queued for CloudOne hosting...').catch(() => {});
  enqueue('deploy:' + deployment.id, () => buildAndRun(deployment.id, projectId, userId, slug));
  return deployment;
}

/**
 * Redeploy the image of an earlier successful managed deployment as a new deployment.
 * The image is pulled from ECR by its tag; nothing is rebuilt. Uses current env vars.
 */
export async function rollbackManaged(target: Deployment): Promise<Deployment> {
  if (!isManagedHostingConfigured()) throw ApiError.badRequest('CloudOne hosting is not configured yet');
  if (target.target !== 'managed' || !target.slug || !isSafeSlug(target.slug)) {
    throw ApiError.badRequest('Only CloudOne-hosted deployments can be rolled back here.');
  }
  if (!target.containerId) throw ApiError.badRequest('This deployment never went live, so there is nothing to roll back to.');
  const running = await deploymentRepository.findRunning(target.projectId);
  if (running?.id === target.id) throw ApiError.badRequest('This deployment is already in production.');
  await assertNoActiveDeploy(target.projectId);
  const version = await deploymentRepository.getNextVersion(target.projectId);
  const deployment = await deploymentRepository.create({
    projectId: target.projectId, userId: target.userId, version, target: 'managed', slug: target.slug,
  });
  await deploymentRepository.addLog(deployment.id, 'Queued rollback on CloudOne hosting...').catch(() => {});
  enqueue('rollback:' + deployment.id, () => redeployImage(deployment.id, target));
  return deployment;
}

/** Last 200 lines of the managed container's output, redacted. Same shape as the VM runtime logs. */
export async function managedRuntimeLogs(deployment: Deployment): Promise<{ running: boolean; logs: string }> {
  if (deployment.target !== 'managed') throw ApiError.badRequest('Not a CloudOne-hosted deployment.');
  if (!isManagedHostingConfigured()) throw ApiError.badRequest('CloudOne hosting is not configured yet');
  if (!deployment.containerId || !CONTAINER_RE.test(deployment.containerId)) return { running: false, logs: '' };
  const container = assertContainer(deployment.containerId);
  const out = await appsSsh()(`sudo docker logs --tail 200 ${container} 2>&1 || echo "__NO_CONTAINER__"`, undefined, 30_000);
  if (out.includes('__NO_CONTAINER__') || /No such container/i.test(out)) return { running: false, logs: '' };
  const env = await envVarRepository.getDecrypted(deployment.projectId);
  return { running: true, logs: redactor([...platformSecrets(), ...Object.values(env), readKey()])(out) };
}

/**
 * Remove the container. If this deployment is the live one, also remove its nginx
 * site + upstream and reload. Marks the deployment stopped.
 */
export async function stopManagedDeployment(deployment: Deployment): Promise<void> {
  if (deployment.target !== 'managed') throw ApiError.badRequest('Not a CloudOne-hosted deployment.');
  if (!isManagedHostingConfigured()) throw ApiError.badRequest('CloudOne hosting is not configured yet');
  const ssh = appsSsh();
  if (deployment.containerId) {
    await ssh(`sudo docker rm -f ${assertContainer(deployment.containerId)} >/dev/null 2>&1 || true`);
  }
  if (deployment.status === 'running' && deployment.slug && isSafeSlug(deployment.slug)) {
    const n = siteNames(deployment.slug);
    await locked(ssh, `rm -f ${n.enabledFile} ${n.siteFile} ${n.upstreamFile}
if nginx -t; then systemctl reload nginx; fi`);
  }
  await deploymentRepository.update(deployment.id, { status: 'stopped' });
  logger.info('Managed deployment stopped', { deploymentId: deployment.id });
}

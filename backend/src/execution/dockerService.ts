import Dockerode from 'dockerode';
import { Writable, PassThrough } from 'stream';
import path from 'path';
import os from 'os';
import fs from 'fs/promises';
import type { Runtime } from './runtimes';
import { buildDebugPlan, buildRunPlan, CONTAINER_PORT } from './projectDetector';
import { logger } from '../utils/logger';

/**
 * Docker execution service: runs a project for the IDE's Run button.
 *
 * How a run works:
 * 1. projectDetector picks a run plan from the files (npm run dev, flask run, ...).
 * 2. Project files are written to a temp dir and mounted read-only at /src.
 *    The container copies them into its own filesystem (/app). Installing
 *    node_modules there is much faster than into a Windows folder shared
 *    into the container.
 * 3. node_modules and the npm cache live in named Docker volumes per project,
 *    so only the first run pays the full install cost.
 * 4. Servers listen on CONTAINER_PORT; Docker publishes it to a free host port
 *    on 127.0.0.1. We poll that port and send a preview URL as soon as the
 *    server answers any HTTP request, like an IDE does after `npm run dev`.
 * 5. Servers run until the user presses Stop. Plain scripts get a timeout.
 *
 * The container has a PTY (Tty: true), so stdin, Ctrl+C, colours and resize work.
 */

const SCRIPT_TIMEOUT_MS = 5 * 60_000;       // plain scripts (may wait on input())
const SERVER_MAX_MS = 4 * 60 * 60_000;       // safety cap for dev servers
const MEMORY_SCRIPT = 256 * 1024 * 1024;
const MEMORY_SERVER = 1536 * 1024 * 1024;    // CRA/webpack dev servers need well over 512MB

export interface ExecutionResult {
  exitCode: number;
  timedOut: boolean;
}

export interface ExecutionHandles {
  writeStdin: (data: string) => void;
  resize: (cols: number, rows: number) => void;
}

export interface ExecutionOptions {
  debugFile?: string;
  /** Stable key (project ID) used to name the dependency cache volumes. */
  cacheKey: string;
  /** Called once when the server responds; url is the browser-facing address. */
  onPreview?: (url: string) => void;
}

// Mutable reference — replaced by checkDocker() with the working client
let docker: Dockerode = process.platform === 'win32'
  ? new Dockerode({ socketPath: '//./pipe/dockerDesktopLinuxEngine' })
  : new Dockerode();

const cf = (msg: string) => `\x1b[36m[CloudOne]\x1b[0m ${msg}\r\n`;

async function writeFilesToTemp(
  files: Array<{ path: string; content: string; isDirectory: boolean }>
): Promise<string> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cloudforge-'));
  for (const file of files) {
    const fullPath = path.join(tmpDir, file.path);
    await fs.mkdir(path.dirname(fullPath), { recursive: true });
    if (!file.isDirectory) {
      await fs.writeFile(fullPath, file.content, 'utf8');
    }
  }
  return tmpDir;
}

/** Pull an image if it isn't cached, streaming a short progress note. */
async function ensureImage(image: string, onOutput: (d: string) => void): Promise<void> {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch { /* not cached */ }

  onOutput(cf(`Downloading ${image} (first time only)...`));
  await new Promise<void>((resolve, reject) => {
    docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
      if (err) return reject(err);
      docker.modem.followProgress(stream, (err2: Error | null) => (err2 ? reject(err2) : resolve()));
    });
  });
}

/** Poll the published port until the server answers any HTTP request. */
async function waitForServer(url: string, isDone: () => boolean): Promise<boolean> {
  while (!isDone()) {
    try {
      await fetch(url, { signal: AbortSignal.timeout(2000) });
      return true; // any status code means something is listening
    } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 1500));
  }
  return false;
}

/** Reject if a Docker call doesn't answer in time, so a stuck daemon can't hang the terminal. */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(message)), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

const DOCKER_UNRESPONSIVE =
  'Docker is not responding. Restart Docker Desktop. If it keeps happening, check free space on the drive Docker uses.';

/** Docker volume names allow [a-zA-Z0-9_.-]. */
const volumeName = (prefix: string, key: string) => `${prefix}-${key.replace(/[^a-zA-Z0-9_.-]/g, '')}`;

export function executeInDocker(
  files: Array<{ path: string; content: string; isDirectory: boolean }>,
  runtime: Runtime,
  onOutput: (data: string) => void,
  signal: AbortSignal,
  options: ExecutionOptions
): { promise: Promise<ExecutionResult>; handles: ExecutionHandles } {
  // Handles are returned before the container exists, so buffer stdin until attach.
  const stdinBuffer: string[] = [];
  let stdinStream: Writable | null = null;
  let container: Dockerode.Container | null = null;

  const handles: ExecutionHandles = {
    writeStdin(data: string) {
      if (stdinStream) stdinStream.write(data);
      else stdinBuffer.push(data);
    },
    resize(cols: number, rows: number) {
      container?.resize({ w: cols, h: rows }).catch(() => {});
    },
  };

  const promise = (async (): Promise<ExecutionResult> => {
    let tmpDir: string | null = null;
    let timedOut = false;
    let finished = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const kill = async () => { try { await container?.kill(); } catch { /* already stopped */ } };
    const stop = () => {
      onOutput(cf('Stopped'));
      void kill();
    };

    try {
      const plan = options.debugFile ? buildDebugPlan(files, options.debugFile) : buildRunPlan(files, runtime);
      onOutput(cf(`Detected: ${plan.label}`));

      await withTimeout(docker.ping(), 10_000, DOCKER_UNRESPONSIVE);
      if (signal.aborted) return { exitCode: 130, timedOut: false };
      await ensureImage(plan.image, onOutput);
      if (signal.aborted) return { exitCode: 130, timedOut: false };

      tmpDir = await writeFilesToTemp(files);
      const hasPackageJson = files.some(f => !f.isDirectory && f.path === 'package.json');

      const binds = [`${tmpDir}:/src:ro`];
      if (hasPackageJson) {
        binds.push(`${volumeName('cf-nm', options.cacheKey)}:/app/node_modules`);
        binds.push('cf-npm-cache:/root/.npm');
      }
      if (plan.network && runtime.language === 'python') {
        binds.push('cf-pip-cache:/root/.cache/pip');
      }

      container = await withTimeout(docker.createContainer({
        Image: plan.image,
        Cmd: ['sh', '-c', plan.script],
        WorkingDir: '/',
        Tty: true,
        OpenStdin: true,
        StdinOnce: false,
        AttachStdin: true,
        AttachStdout: true,
        AttachStderr: true,
        Env: [
          'TERM=xterm-256color',
          'FORCE_COLOR=1',
          `PORT=${CONTAINER_PORT}`,
          'HOST=0.0.0.0',
          'BROWSER=none',                    // CRA: don't try to open a browser
          'WDS_SOCKET_PORT=0',               // CRA: hot reload uses the page's port
          'DANGEROUSLY_DISABLE_HOST_CHECK=true',
          'PYTHONUNBUFFERED=1',
          'NODE_ENV=development',
        ],
        ExposedPorts: plan.server ? { [`${CONTAINER_PORT}/tcp`]: {} } : undefined,
        HostConfig: {
          Binds: binds,
          Memory: plan.server ? MEMORY_SERVER : MEMORY_SCRIPT,
          MemorySwap: plan.server ? MEMORY_SERVER : MEMORY_SCRIPT,
          CpuPeriod: 100000,
          CpuQuota: plan.server ? 200000 : 50000, // 2 CPUs for dev servers, 0.5 for scripts
          NetworkMode: plan.network ? 'bridge' : 'none',
          SecurityOpt: ['no-new-privileges'],
          AutoRemove: false,
          // HostPort '' = Docker picks a free port. Bound to 127.0.0.1 so it isn't exposed on the LAN.
          PortBindings: plan.server
            ? { [`${CONTAINER_PORT}/tcp`]: [{ HostIp: '127.0.0.1', HostPort: '' }] }
            : undefined,
        },
      }), 30_000, DOCKER_UNRESPONSIVE);

      // Attach before start (required for Tty containers), then pipe the raw stream.
      const attachStream = await container.attach({
        stream: true, stdin: true, stdout: true, stderr: true, hijack: true,
      });
      stdinStream = attachStream as unknown as Writable;
      for (const buffered of stdinBuffer) stdinStream.write(buffered);
      stdinBuffer.length = 0;

      const out = new PassThrough();
      out.on('data', (chunk: Buffer) => onOutput(chunk.toString('utf8')));
      (attachStream as unknown as NodeJS.ReadableStream).pipe(out);

      if (signal.aborted) return { exitCode: 130, timedOut: false };
      signal.addEventListener('abort', stop, { once: true });

      const limitMs = plan.server ? SERVER_MAX_MS : SCRIPT_TIMEOUT_MS;
      timeoutId = setTimeout(async () => {
        timedOut = true;
        onOutput(`\r\n\x1b[33m[CloudOne] Stopped after ${Math.round(limitMs / 60_000)} minutes\x1b[0m\r\n`);
        await kill();
      }, limitMs);

      await container.start();
      if (signal.aborted) return { exitCode: 130, timedOut: false };
      logger.info('Run container started', { image: plan.image, label: plan.label });

      // Find the host port Docker picked, then wait for the server to answer.
      if (plan.server) {
        const info = await container.inspect();
        const hostPort = info.NetworkSettings.Ports?.[`${CONTAINER_PORT}/tcp`]?.[0]?.HostPort;
        if (hostPort) {
          const url = `http://localhost:${hostPort}`;
          void waitForServer(`http://127.0.0.1:${hostPort}`, () => finished || signal.aborted).then((ready) => {
            if (!ready) return;
            onOutput(`\r\n\x1b[32m  ➜  Local:\x1b[0m   \x1b[1;36m${url}\x1b[0m\r\n` +
                     `\x1b[90m     Server is ready. Press Stop to end it.\x1b[0m\r\n\r\n`);
            options.onPreview?.(url);
          });
        }
      }

      const { StatusCode: exitCode } = await container.wait();
      finished = true;

      if (!signal.aborted) {
        const colour = exitCode === 0 ? '90' : '31';
        onOutput(`\r\n\x1b[${colour}m[CloudOne] Process exited with code ${exitCode}\x1b[0m\r\n`);
      }
      logger.info('Run container finished', { exitCode, timedOut });
      return { exitCode: signal.aborted ? 130 : exitCode, timedOut };

    } finally {
      clearTimeout(timeoutId);
      signal.removeEventListener('abort', stop);
      finished = true;
      stdinStream = null;
      if (container) {
        try { await container.remove({ force: true }); }
        catch (err) { logger.warn('Failed to remove container', { error: (err as Error).message }); }
      }
      if (tmpDir) {
        try { await fs.rm(tmpDir, { recursive: true, force: true }); }
        catch (err) { logger.warn('Failed to remove temp dir', { error: (err as Error).message }); }
      }
    }
  })();

  return { promise, handles };
}

export async function checkDocker(): Promise<boolean> {
  const pipes = process.platform === 'win32'
    ? ['//./pipe/dockerDesktopLinuxEngine', '//./pipe/docker_engine', '//./pipe/dockerBackend']
    : [null]; // null = use default (Unix socket)

  for (const socketPath of pipes) {
    try {
      const client = socketPath
        ? new Dockerode({ socketPath })
        : new Dockerode();
      await client.ping();
      docker = client; // Replace with the working client
      logger.info('Docker daemon is reachable', { socketPath: socketPath ?? 'default' });
      void pullImagesInBackground();
      return true;
    } catch {
      logger.debug?.('Docker pipe failed', { socketPath });
    }
  }

  logger.warn('Docker daemon is not reachable — code execution will be unavailable');
  return false;
}

async function pullImagesInBackground(): Promise<void> {
  const images = ['node:22-alpine', 'python:3.12-alpine', 'python:3.12-slim'];
  for (const image of images) {
    try {
      await docker.getImage(image).inspect();
      logger.info('Docker image already cached', { image });
    } catch {
      logger.info('Pulling Docker image in background', { image });
      try {
        await new Promise<void>((resolve, reject) => {
          docker.pull(image, (err: Error | null, stream: NodeJS.ReadableStream) => {
            if (err) return reject(err);
            docker.modem.followProgress(stream, (err2: Error | null) => {
              if (err2) reject(err2);
              else resolve();
            });
          });
        });
        logger.info('Docker image pulled', { image });
      } catch (err) {
        logger.warn('Failed to pull Docker image', { image, error: (err as Error).message });
      }
    }
  }
}

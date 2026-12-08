import { Client } from 'ssh2';
import { query, queryOne } from '../db/query';
import { logger } from '../utils/logger';
import { ApiError } from '../utils/ApiError';
import { encryptField, decryptField } from '../utils/crypto';

/**
 * SSH service — manages SSH connections to user-provided AWS VMs.
 *
 * Why SSH instead of running containers locally?
 * The user owns the VM (AWS EC2). CloudOne connects to it via SSH
 * and runs commands on it. This means:
 * - User pays their own AWS bill (free tier = $0)
 * - CloudOne never touches user's production environment directly
 * - User can inspect, debug, or manage their VM independently
 * - Full isolation — each user's projects run on their own VM
 *
 * SSH key security:
 * The private key is provided by the user and stored in the database.
 * In production, encrypt it with AES-256 using a server-side key.
 * Never log the private key content.
 *
 * SSH connection flow:
 * 1. User creates EC2 instance → downloads .pem file
 * 2. User pastes .pem content into CloudOne settings
 * 3. CloudOne stores it, tests connection, marks status = 'connected'
 * 4. On deploy: SSH → run setup commands → start container → return URL
 */

export interface VMConnection {
  id: string;
  userId: string;
  host: string;
  port: number;
  username: string;
  status: 'pending' | 'connected' | 'failed';
  lastChecked: Date | null;
  createdAt: Date;
}

interface VMRow {
  id: string;
  user_id: string;
  host: string;
  port: string;
  username: string;
  private_key: string;
  status: 'pending' | 'connected' | 'failed';
  last_checked: Date | null;
  created_at: Date;
}

const CONNECTION_ATTEMPTS = 3;
const HANDSHAKE_TIMEOUT_MS = 30_000;

class TransientHandshakeError extends Error {}

interface SSHOperation {
  command: string;
  timeoutMs: number;
  input?: Buffer;
  onOutput?: (line: string) => void;
}

function executeOnce(vm: Pick<VMConnection, 'host' | 'port' | 'username'> & { privateKey: string }, op: SSHOperation): Promise<string> {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let ready = false;
    let settled = false;
    let output = '';
    let errorOutput = '';
    let exitCode: number | undefined;
    let commandTimer: NodeJS.Timeout | undefined;
    let drainTimer: NodeJS.Timeout | undefined;

    function finish(error?: Error) {
      if (settled) return;
      settled = true;
      clearTimeout(commandTimer);
      clearTimeout(drainTimer);
      if (error) {
        conn.destroy();
        reject(error);
      } else {
        conn.end();
        resolve(output);
      }
    }

    function finishCommand() {
      if (exitCode === 0) finish();
      else if (exitCode === undefined) finish(new Error('SSH connection closed before the VM confirmed the command result.'));
      else finish(new Error(`Command failed (exit ${exitCode}): ${errorOutput.trim()}`));
    }

    conn.once('ready', () => {
      if (settled) return;
      ready = true;
      commandTimer = setTimeout(() => finish(new Error(`SSH command timed out after ${op.timeoutMs / 1000}s`)), op.timeoutMs);
      conn.exec(op.command, (err, stream) => {
        if (settled) return;
        if (err) return finish(err);
        stream.on('error', finish);
        stream.on('data', (data: Buffer) => {
          const text = data.toString();
          output += text;
          text.split('\n').filter(Boolean).forEach(line => op.onOutput?.(line));
        });
        stream.stderr.on('data', (data: Buffer) => {
          const text = data.toString();
          errorOutput += text;
          text.split('\n').filter(Boolean).forEach(line => op.onOutput?.(line));
        });
        stream.on('exit', (code: number | null) => {
          if (typeof code === 'number') exitCode = code;
          // Detached processes may keep the channel open after a confirmed exit.
          drainTimer = setTimeout(finishCommand, 300);
        });
        stream.on('close', (code?: number) => {
          if (typeof code === 'number') exitCode = code;
          finishCommand();
        });
        if (op.input !== undefined) stream.end(op.input);
      });
    });
    conn.on('error', err => {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      const transient = err.level === 'client-timeout' || err.message === 'Connection lost before handshake' ||
        ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN'].includes(code);
      if (!ready && transient) finish(new TransientHandshakeError(err.message));
      else finish(new Error(`SSH connection failed: ${err.message}`));
    });
    conn.once('close', () => {
      if (ready) finishCommand();
      else finish(new TransientHandshakeError('Connection closed during SSH handshake'));
    });
    conn.connect({ ...vm, privateKey: vm.privateKey.trim(), readyTimeout: HANDSHAKE_TIMEOUT_MS,
      keepaliveInterval: 10_000, keepaliveCountMax: 30, hostVerifier: () => true });
  });
}

async function executeSSH(host: string, port: number, username: string, privateKey: string, op: SSHOperation, onRetry?: (message: string) => void) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await executeOnce({ host, port, username, privateKey }, op);
    } catch (err) {
      if (!(err instanceof TransientHandshakeError)) throw err;
      if (attempt >= CONNECTION_ATTEMPTS) {
        throw new Error(`SSH handshake to the VM failed after ${attempt} attempts (${err.message}). Check VM health and SSH reachability from the CloudOne backend.`);
      }
      const delay = attempt * 2000;
      const message = `SSH handshake interrupted (${err.message}). Reconnecting in ${delay / 1000}s, attempt ${attempt + 1}/${CONNECTION_ATTEMPTS}.`;
      logger.warn(message);
      onRetry?.(message);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
}

export function runSSH(
  host: string, port: number, username: string, privateKey: string, command: string,
  onOutput?: (line: string) => void, timeoutMs = 30_000, onRetry?: (message: string) => void
): Promise<string> {
  return executeSSH(host, port, username, privateKey, { command, timeoutMs, onOutput }, onRetry);
}

/** Upload a repo archive to a CloudOne-generated path and verify its byte count. */
export async function uploadBuffer(
  host: string, port: number, username: string, privateKey: string,
  remotePath: string, data: Buffer,
  timeoutMs = 2 * 60_000 + Math.ceil(data.length / (25 * 1024 * 1024)) * 60_000,
  onRetry?: (message: string) => void
): Promise<void> {
  const output = await executeSSH(host, port, username, privateKey, {
    command: `cat > '${remotePath}' && wc -c < '${remotePath}'`, input: data, timeoutMs,
  }, onRetry);
  const count = output.trim();
  if (!/^\d+$/.test(count) || Number(count) !== data.length) {
    throw new Error(`Upload incomplete: VM reported ${count || 'no byte count'} for ${data.length} bytes`);
  }
}

export const vmRepository = {
  async save(data: {
    userId: string;
    host: string;
    port: number;
    username: string;
    privateKey: string;
  }): Promise<void> {
    await query(
      `INSERT INTO vm_connections (user_id, host, port, username, private_key)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id) DO UPDATE SET
         host = EXCLUDED.host, port = EXCLUDED.port,
         username = EXCLUDED.username, private_key = EXCLUDED.private_key,
         status = 'pending', updated_at = NOW()`,
      [
        data.userId,
        encryptField(data.host),
        encryptField(String(data.port)),
        encryptField(data.username),
        encryptField(data.privateKey),
      ]
    );
  },

  async get(userId: string): Promise<(VMConnection & { privateKey: string }) | null> {
    const row = await queryOne<VMRow>(
      'SELECT * FROM vm_connections WHERE user_id = $1', [userId]
    );
    if (!row) return null;
    const portText = decryptField(String(row.port));
    const port = /^\d+$/.test(portText.trim()) ? parseInt(portText, 10) : NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw ApiError.badRequest('Stored VM connection is invalid. Please reconnect the VM.');
    }
    return {
      id: row.id, userId: row.user_id, host: decryptField(row.host), port,
      username: decryptField(row.username), privateKey: decryptField(row.private_key),
      status: row.status, lastChecked: row.last_checked, createdAt: row.created_at,
    };
  },

  async getPublic(userId: string): Promise<VMConnection | null> {
    const vm = await vmRepository.get(userId);
    if (!vm) return null;
    const { privateKey: _pk, ...pub } = vm;
    return pub as VMConnection;
  },

  async updateStatus(userId: string, status: 'pending' | 'connected' | 'failed'): Promise<void> {
    await query(
      `UPDATE vm_connections SET status = $2, last_checked = NOW(), updated_at = NOW()
       WHERE user_id = $1`,
      [userId, status]
    );
  },

  async delete(userId: string): Promise<void> {
    await query('DELETE FROM vm_connections WHERE user_id = $1', [userId]);
  },
};

/**
 * Test SSH connection and mark status.
 */
export async function testVMConnection(userId: string): Promise<boolean> {
  const vm = await vmRepository.get(userId);
  if (!vm) return false;

  try {
    await runSSH(vm.host, vm.port, vm.username, vm.privateKey, 'echo "cloudforge-ok"');
    await vmRepository.updateStatus(userId, 'connected');
    logger.info('VM connection test passed', { userId });
    return true;
  } catch (err) {
    await vmRepository.updateStatus(userId, 'failed');
    logger.warn('VM connection test failed', { userId, error: (err as Error).message });
    return false;
  }
}

/**
 * Bootstrap a fresh EC2 instance — install Docker + Nginx.
 * Idempotent: safe to run multiple times.
 */
export async function bootstrapVM(
  userId: string,
  onLog: (msg: string) => void
): Promise<void> {
  const vm = await vmRepository.get(userId);
  if (!vm) throw new Error('No VM connected');

  const ssh = (cmd: string, to = 60_000) => runSSH(vm.host, vm.port, vm.username, vm.privateKey, cmd, onLog, to, onLog);

  onLog('Checking Docker installation...');
  const dockerCheck = await ssh('which docker 2>/dev/null || echo "not_installed"');

  if (dockerCheck.includes('not_installed')) {
    onLog('Installing Docker...');
    await ssh('curl -fsSL https://get.docker.com | sudo sh', 5 * 60_000);
    await ssh(`sudo usermod -aG docker ${vm.username}`);
    onLog('Docker installed.');
  } else {
    const ver = await ssh('docker --version 2>/dev/null || echo "unknown"');
    onLog(`Docker already installed. ${ver.trim()}`);
  }

  // Allow sudo docker without password prompt in non-interactive SSH sessions
  await ssh(`echo "${vm.username} ALL=(ALL) NOPASSWD: /usr/bin/docker" | sudo tee /etc/sudoers.d/cloudforge-docker > /dev/null && sudo chmod 440 /etc/sudoers.d/cloudforge-docker`).catch(() => {});

  // Small VMs (t2/t3.micro: 1 GB RAM) run out of memory during npm install and
  // framework builds, and the kernel kills the build. A 2 GB swap file prevents that.
  // Idempotent: only created when the VM has no swap and enough free disk.
  // Old build cache and dangling images pile up with every deploy; clear them so the
  // disk doesn't fill. Tagged images (used by Instant Rollback) are kept.
  await ssh('sudo docker builder prune -f > /dev/null 2>&1; sudo docker image prune -f > /dev/null 2>&1; true', 2 * 60_000).catch(() => '');

  const swapState = await ssh(
    `if [ "$(swapon --show --noheadings | wc -l)" -gt 0 ]; then echo has-swap; ` +
    `elif [ "$(df --output=avail -m / | tail -1)" -lt 3500 ]; then echo low-disk; else echo none; fi`
  );
  if (swapState.includes('none')) {
    onLog('Adding 2 GB swap so builds have enough memory...');
    await ssh(
      'sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048; ' +
      'sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile && ' +
      "(grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null)",
      2 * 60_000
    );
    onLog('Swap enabled.');
  } else if (swapState.includes('low-disk')) {
    onLog('Note: less than 3.5 GB free disk, so no swap was added. Large builds may run out of memory.');
  }

  onLog('Checking Nginx installation...');
  const nginxCheck = await ssh('which nginx 2>/dev/null || echo "not_installed"');
  if (nginxCheck.includes('not_installed')) {
    onLog('Installing Nginx...');
    await ssh('sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq && sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq nginx', 5 * 60_000);
    await ssh('sudo systemctl enable nginx && sudo systemctl start nginx 2>/dev/null || true');
    onLog('Nginx installed.');
  } else {
    onLog('Nginx already installed.');
  }

  onLog('VM bootstrap complete.');
}

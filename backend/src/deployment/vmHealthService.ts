import { vmRepository, runSSH } from './sshService';
import { deploymentRepository } from '../repositories/deploymentRepository';
import { query } from '../db/query';
import { logger } from '../utils/logger';

/**
 * VM health + maintenance.
 *
 * getVmHealth() runs one SSH command that prints every stat as "KEY=value" lines,
 * so the dashboard gets a full picture in a single round trip.
 *
 * Maintenance actions are fixed, allow-listed commands. Nothing user-supplied
 * reaches the shell, and they never touch the running production containers.
 */

export interface ContainerStat {
  name: string;
  running: boolean;
  status: string;
  cpuPercent: number | null;
  memUsedMb: number | null;
  /** Project this container belongs to (from deployments), if known. */
  projectId: string | null;
  projectName: string | null;
  isProduction: boolean;
}

export interface VmHealth {
  host: string;
  checkedAt: string;
  uptimeSeconds: number;
  os: string;
  cpu: { cores: number; load1: number; load5: number; load15: number };
  memory: { totalMb: number; usedMb: number; availableMb: number };
  swap: { totalMb: number; usedMb: number };
  disk: { totalGb: number; usedGb: number; availableGb: number; usedPercent: number };
  docker: {
    imagesGb: number; buildCacheGb: number; buildCacheReclaimableGb: number;
    containersTotal: number; containersRunning: number;
  };
  /** Old deploy folders in /app that no running deployment uses. */
  staleDeployFolders: { count: number; sizeMb: number };
  /** Out-of-memory kills the kernel recorded since boot. */
  oomKillsSinceBoot: number;
  containers: ContainerStat[];
  versions: { docker: string; nginx: string };
  /** Plain-language problems, most important first. */
  warnings: Array<{ level: 'critical' | 'warning'; message: string; action?: MaintenanceAction }>;
}

export type MaintenanceAction = 'clean-build-cache' | 'clean-unused-images' | 'clean-stale-folders' | 'add-swap' | 'restart-nginx';

// ── Collect ───────────────────────────────────────────────────────────────────

/** Sizes in bytes printed by `du -sb` / docker are converted on our side. */
const STATS_SCRIPT = String.raw`
echo "UPTIME=$(cut -d' ' -f1 /proc/uptime)"
echo "OS=$( . /etc/os-release 2>/dev/null; echo "$PRETTY_NAME")"
echo "CORES=$(nproc)"
echo "LOAD=$(cut -d' ' -f1-3 /proc/loadavg)"
free -m | awk '/^Mem:/{print "MEM="$2" "$3" "$7} /^Swap:/{print "SWAP="$2" "$3}'
df -B1 --output=size,used,avail / | tail -1 | awk '{print "DISK="$1" "$2" "$3}'
echo "DOCKER_VERSION=$(sudo docker version --format '{{.Server.Version}}' 2>/dev/null)"
echo "NGINX_VERSION=$(nginx -v 2>&1 | sed 's/.*nginx\///')"
sudo docker system df --format '{{.Type}}|{{.Size}}|{{.Reclaimable}}' 2>/dev/null | sed 's/^/DF=/'
sudo docker ps -a --format '{{.Names}}|{{.State}}|{{.Status}}' 2>/dev/null | sed 's/^/CTR=/'
sudo docker stats --no-stream --format '{{.Name}}|{{.CPUPerc}}|{{.MemUsage}}' 2>/dev/null | sed 's/^/STAT=/'
for d in /app/cf-*/; do [ -d "$d" ] && echo "FOLDER=$(basename "$d")|$(du -sb "$d" 2>/dev/null | cut -f1)"; done
echo "OOM=$(sudo dmesg 2>/dev/null | grep -ci 'out of memory: killed process')"
true
`;

/** Docker sizes look like "1.103GB", "102.9MB", "81.92kB", "0B". */
function dockerSizeToGb(s: string): number {
  const m = s.trim().match(/^([\d.]+)\s*([kKMGT]?B)/);
  if (!m) return 0;
  const n = parseFloat(m[1]);
  const unit = m[2].toUpperCase();
  const f = unit === 'TB' ? 1024 : unit === 'GB' ? 1 : unit === 'MB' ? 1 / 1024 : unit === 'KB' ? 1 / 1048576 : 1 / 1073741824;
  return +(n * f).toFixed(2);
}

/** "123.4MiB / 512MiB" → used MB. */
function memUsageMb(s: string): number | null {
  const m = s.trim().match(/^([\d.]+)\s*([KMG]i?B)/i);
  if (!m) return null;
  const n = parseFloat(m[1]);
  const u = m[2].toUpperCase();
  return Math.round(u.startsWith('G') ? n * 1024 : u.startsWith('K') ? n / 1024 : n);
}

export async function getVmHealth(userId: string): Promise<VmHealth> {
  const vm = await vmRepository.get(userId);
  if (!vm) throw new Error('No VM connected');

  const out = await runSSH(vm.host, vm.port, vm.username, vm.privateKey, STATS_SCRIPT, undefined, 45_000);
  const lines = out.split('\n').map(l => l.trim()).filter(Boolean);
  const one = (k: string) => lines.find(l => l.startsWith(`${k}=`))?.slice(k.length + 1) ?? '';
  const many = (k: string) => lines.filter(l => l.startsWith(`${k}=`)).map(l => l.slice(k.length + 1));

  const [load1, load5, load15] = one('LOAD').split(' ').map(Number);
  const [memTotal, memUsed, memAvail] = one('MEM').split(' ').map(Number);
  const [swapTotal, swapUsed] = one('SWAP').split(' ').map(Number);
  const [diskSize, diskUsed, diskAvail] = one('DISK').split(' ').map(Number);
  const GB = 1024 ** 3;

  const df = new Map(many('DF').map(l => { const [t, size, recl] = l.split('|'); return [t, { size, recl }]; }));

  // Containers + which project they belong to
  const stats = new Map(many('STAT').map(l => { const [n, cpu, mem] = l.split('|'); return [n, { cpu, mem }]; }));
  const ctrRows = many('CTR').map(l => { const [name, state, status] = l.split('|'); return { name, state, status }; });
  const names = ctrRows.map(c => c.name).filter(n => n.startsWith('cf-'));
  const owners = names.length
    ? (await query<{ container_id: string; project_id: string; name: string; status: string }>(
        `SELECT d.container_id, d.project_id, p.name, d.status FROM deployments d
         JOIN projects p ON p.id = d.project_id
         WHERE d.user_id = $1 AND d.container_id = ANY($2::text[])`, [userId, names])).rows
    : [];
  const ownerBy = new Map(owners.map(o => [o.container_id, o]));

  const containers: ContainerStat[] = ctrRows.map(c => {
    const s = stats.get(c.name);
    const o = ownerBy.get(c.name);
    return {
      name: c.name,
      running: c.state === 'running',
      status: c.status,
      cpuPercent: s ? parseFloat(s.cpu) || 0 : null,
      memUsedMb: s ? memUsageMb(s.mem) : null,
      projectId: o?.project_id ?? null,
      projectName: o?.name ?? null,
      isProduction: o?.status === 'running',
    };
  });

  // Deploy folders not used by a running deployment
  const used = new Set((await query<{ container_id: string }>(
    `SELECT container_id FROM deployments WHERE user_id = $1 AND status = 'running' AND container_id IS NOT NULL`, [userId])).rows.map(r => r.container_id));
  const folders = many('FOLDER').map(l => { const [name, bytes] = l.split('|'); return { name, bytes: Number(bytes) || 0 }; });
  const stale = folders.filter(f => !used.has(f.name));

  const health: VmHealth = {
    host: vm.host,
    checkedAt: new Date().toISOString(),
    uptimeSeconds: Math.round(parseFloat(one('UPTIME')) || 0),
    os: one('OS') || 'Unknown',
    cpu: { cores: Number(one('CORES')) || 1, load1: load1 || 0, load5: load5 || 0, load15: load15 || 0 },
    memory: { totalMb: memTotal || 0, usedMb: memUsed || 0, availableMb: memAvail || 0 },
    swap: { totalMb: swapTotal || 0, usedMb: swapUsed || 0 },
    disk: {
      totalGb: +(diskSize / GB).toFixed(1), usedGb: +(diskUsed / GB).toFixed(1), availableGb: +(diskAvail / GB).toFixed(1),
      usedPercent: diskSize ? Math.round((diskUsed / diskSize) * 100) : 0,
    },
    docker: {
      imagesGb: dockerSizeToGb(df.get('Images')?.size ?? '0B'),
      buildCacheGb: dockerSizeToGb(df.get('Build Cache')?.size ?? '0B'),
      buildCacheReclaimableGb: dockerSizeToGb(df.get('Build Cache')?.recl ?? '0B'),
      containersTotal: ctrRows.length,
      containersRunning: ctrRows.filter(c => c.state === 'running').length,
    },
    staleDeployFolders: { count: stale.length, sizeMb: Math.round(stale.reduce((s, f) => s + f.bytes, 0) / 1048576) },
    oomKillsSinceBoot: Number(one('OOM')) || 0,
    containers,
    versions: { docker: one('DOCKER_VERSION') || 'unknown', nginx: one('NGINX_VERSION') || 'unknown' },
    warnings: [],
  };
  health.warnings = buildWarnings(health);
  return health;
}

/** Turn numbers into specific, actionable warnings. */
function buildWarnings(h: VmHealth): VmHealth['warnings'] {
  const w: VmHealth['warnings'] = [];
  const memPct = h.memory.totalMb ? (h.memory.usedMb / h.memory.totalMb) * 100 : 0;

  if (h.disk.usedPercent >= 90) w.push({ level: 'critical', message: `Disk is ${h.disk.usedPercent}% full (${h.disk.availableGb} GB left). Deploys will fail soon.`, action: 'clean-build-cache' });
  else if (h.disk.usedPercent >= 75) w.push({ level: 'warning', message: `Disk is ${h.disk.usedPercent}% full (${h.disk.availableGb} GB left).`, action: 'clean-build-cache' });

  if (h.swap.totalMb === 0) {
    w.push({ level: h.memory.totalMb < 1800 ? 'critical' : 'warning', message: `No swap on a ${Math.round(h.memory.totalMb / 1024 * 10) / 10} GB VM. Builds can be killed for lack of memory.`, action: 'add-swap' });
  }
  if (h.memory.totalMb < 1800) {
    w.push({ level: 'warning', message: `Only ${h.memory.totalMb} MB of RAM. React and Next.js builds need about 2 GB; consider upgrading to t3.small or larger.` });
  }
  if (memPct >= 90) w.push({ level: 'warning', message: `Memory is ${Math.round(memPct)}% used (${h.memory.availableMb} MB available).` });
  if (h.swap.totalMb > 0 && h.swap.usedMb / h.swap.totalMb > 0.5) {
    w.push({ level: 'warning', message: `Swap is ${Math.round((h.swap.usedMb / h.swap.totalMb) * 100)}% used, so the VM is short on RAM and running slowly.` });
  }
  if (h.oomKillsSinceBoot > 0) {
    w.push({ level: 'warning', message: `The system killed ${h.oomKillsSinceBoot} process(es) for lack of memory since the last reboot.` });
  }
  if (h.cpu.load5 > h.cpu.cores * 1.5) {
    w.push({ level: 'warning', message: `CPU is overloaded (5-minute load ${h.cpu.load5} on ${h.cpu.cores} core${h.cpu.cores > 1 ? 's' : ''}).` });
  }
  if (h.docker.buildCacheReclaimableGb >= 0.5) {
    w.push({ level: 'warning', message: `${h.docker.buildCacheReclaimableGb} GB of old build cache can be cleared.`, action: 'clean-build-cache' });
  }
  if (h.staleDeployFolders.count > 0 && h.staleDeployFolders.sizeMb >= 50) {
    w.push({ level: 'warning', message: `${h.staleDeployFolders.count} old deploy folder(s) use ${h.staleDeployFolders.sizeMb} MB.`, action: 'clean-stale-folders' });
  }
  const crashed = h.containers.filter(c => c.isProduction && !c.running);
  for (const c of crashed) {
    w.push({ level: 'critical', message: `${c.projectName ?? c.name} is marked live but its container is stopped (${c.status}).` });
  }
  return w.sort((a, b) => (a.level === b.level ? 0 : a.level === 'critical' ? -1 : 1));
}

// ── Maintenance ───────────────────────────────────────────────────────────────

const FOLDER_RE = /^cf-[a-z0-9-]{1,80}$/;

export async function runMaintenance(userId: string, action: MaintenanceAction): Promise<{ message: string; freedMb?: number }> {
  const vm = await vmRepository.get(userId);
  if (!vm) throw new Error('No VM connected');
  const ssh = (cmd: string, t = 5 * 60_000) => runSSH(vm.host, vm.port, vm.username, vm.privateKey, cmd, undefined, t);
  const freeMb = async () => Number((await ssh(`df -m --output=avail / | tail -1`, 30_000)).trim()) || 0;

  logger.info('VM maintenance', { userId, action });

  switch (action) {
    case 'clean-build-cache': {
      const before = await freeMb();
      await ssh('sudo docker builder prune -af > /dev/null 2>&1; true');
      const freed = (await freeMb()) - before;
      return { message: `Build cache cleared. Freed ${Math.max(0, freed)} MB.`, freedMb: Math.max(0, freed) };
    }
    case 'clean-unused-images': {
      // Keep every image a deployment of this user still points at, so Instant Rollback keeps working.
      const keep = new Set((await query<{ container_id: string }>(
        `SELECT DISTINCT container_id FROM deployments WHERE user_id = $1 AND container_id IS NOT NULL`, [userId])).rows
        .map(r => r.container_id).filter(n => FOLDER_RE.test(n)));
      const images = (await ssh(`sudo docker images --format '{{.Repository}}:{{.Tag}}' | grep '^cf-' || true`, 30_000))
        .split('\n').map(s => s.trim()).filter(Boolean);
      const remove = images.filter(img => !keep.has(img.split(':')[0]) && /^cf-[a-z0-9-]+:[a-z0-9._-]+$/.test(img));
      const before = await freeMb();
      if (remove.length) await ssh(`sudo docker rmi ${remove.join(' ')} > /dev/null 2>&1; true`);
      await ssh('sudo docker image prune -f > /dev/null 2>&1; true');
      const freed = (await freeMb()) - before;
      return { message: `Removed ${remove.length} unused image(s) and dangling layers. Freed ${Math.max(0, freed)} MB. Images for your deployments were kept.`, freedMb: Math.max(0, freed) };
    }
    case 'clean-stale-folders': {
      const used = new Set((await query<{ container_id: string }>(
        `SELECT container_id FROM deployments WHERE user_id = $1 AND status IN ('running','building','pending') AND container_id IS NOT NULL`, [userId])).rows.map(r => r.container_id));
      // Folders of in-progress builds don't have a container_id yet: skip anything modified in the last hour.
      const listing = (await ssh(`find /app -maxdepth 1 -name 'cf-*' -mmin +60 -printf '%f\\n' 2>/dev/null || true`, 30_000))
        .split('\n').map(s => s.trim()).filter(Boolean);
      const remove = listing.filter(n => !used.has(n.replace(/\.(tar\.gz|env)$/, '')) && (FOLDER_RE.test(n) || /^cf-[a-z0-9-]+\.tar\.gz$/.test(n)));
      const before = await freeMb();
      if (remove.length) await ssh(`cd /app && sudo rm -rf ${remove.map(n => `'${n}'`).join(' ')}`);
      const freed = (await freeMb()) - before;
      return { message: `Removed ${remove.length} old deploy folder(s). Freed ${Math.max(0, freed)} MB.`, freedMb: Math.max(0, freed) };
    }
    case 'add-swap': {
      const state = (await ssh(
        `if [ "$(swapon --show --noheadings | wc -l)" -gt 0 ]; then echo has-swap; ` +
        `elif [ "$(df --output=avail -m / | tail -1)" -lt 3000 ]; then echo low-disk; else echo ok; fi`, 30_000)).trim();
      if (state.includes('has-swap')) return { message: 'Swap is already enabled.' };
      if (state.includes('low-disk')) throw new Error('Less than 3 GB of free disk. Free up space first, then add swap.');
      await ssh(
        'sudo fallocate -l 2G /swapfile || sudo dd if=/dev/zero of=/swapfile bs=1M count=2048; ' +
        'sudo chmod 600 /swapfile && sudo mkswap /swapfile > /dev/null && sudo swapon /swapfile && ' +
        "(grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab > /dev/null)");
      return { message: 'Added a 2 GB swap file. It stays on after reboots.' };
    }
    case 'restart-nginx': {
      await ssh('sudo nginx -t > /dev/null 2>&1 && sudo systemctl restart nginx', 60_000);
      return { message: 'Nginx restarted.' };
    }
  }
}

/** For the warning "live but stopped": deployments that think they're running. */
export async function runningDeploymentCount(projectId: string): Promise<number> {
  return (await deploymentRepository.findRunning(projectId)) ? 1 : 0;
}

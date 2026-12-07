import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import AppShell from '../components/AppShell';
import { vmService } from '../services/vmService';
import type { VmHealth, MaintenanceAction } from '../services/vmService';

/**
 * VM Health & Maintenance: live stats for the connected AWS VM (disk, memory,
 * swap, CPU, Docker storage, containers) with warnings and one-click cleanup.
 */

const MAINTENANCE: Array<{ action: MaintenanceAction; title: string; detail: string; confirm?: string }> = [
  { action: 'clean-build-cache', title: 'Clear build cache', detail: 'Removes Docker layers cached from earlier builds. The next build of each project is slower.' },
  { action: 'clean-unused-images', title: 'Remove unused images', detail: 'Deletes images no deployment uses. Images needed for Instant Rollback are kept.' },
  { action: 'clean-stale-folders', title: 'Remove old deploy folders', detail: 'Deletes source folders in /app left by earlier deployments. Live apps are not affected.' },
  { action: 'add-swap', title: 'Add swap', detail: 'Creates a 2 GB swap file so builds are less likely to run out of memory.' },
  { action: 'restart-nginx', title: 'Restart Nginx', detail: 'Restarts the web server in front of your apps. Sites drop for about a second.', confirm: 'Restart Nginx? Your sites will be unreachable for about a second.' },
];

function formatUptime(s: number) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

function pctColor(p: number) {
  return p >= 90 ? 'bg-red-500' : p >= 75 ? 'bg-amber-400' : 'bg-emerald-500';
}

export default function VmHealthPage() {
  const [health, setHealth] = useState<VmHealth | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [noVm, setNoVm] = useState(false);
  const [running, setRunning] = useState<MaintenanceAction | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      setHealth(await vmService.getHealth());
      setNoVm(false);
    } catch (e) {
      const msg = (e as Error).message;
      if (/no vm connected/i.test(msg)) setNoVm(true);
      else setError(msg);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    vmService.getHealth()
      .then(h => { if (!cancelled) setHealth(h); })
      .catch(e => {
        if (cancelled) return;
        const msg = (e as Error).message;
        if (/no vm connected/i.test(msg)) setNoVm(true); else setError(msg);
      })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  async function run(m: (typeof MAINTENANCE)[number]) {
    if (m.confirm && !confirm(m.confirm)) return;
    setRunning(m.action);
    setResult(null);
    try {
      const r = await vmService.runMaintenance(m.action);
      setResult({ ok: true, text: r.message });
      await load();
    } catch (e) {
      setResult({ ok: false, text: (e as Error).message });
    } finally {
      setRunning(null);
    }
  }

  return (
    <AppShell
      title="VM Health"
      headerRight={
        <button onClick={load} disabled={loading}
          className="h-8 px-3 rounded-md border border-neutral-800 text-sm text-neutral-300 hover:bg-neutral-900 disabled:opacity-50">
          {loading ? 'Checking…' : 'Refresh'}
        </button>
      }
    >
      <main className="max-w-6xl mx-auto px-6 py-8 space-y-6">
        {noVm && (
          <div className="border border-neutral-800 rounded-lg py-16 text-center">
            <p className="text-sm text-neutral-300">No VM connected</p>
            <p className="text-sm text-neutral-500 mt-1">Connect your AWS VM to see its health.</p>
            <Link to="/settings" className="inline-flex mt-5 h-8 px-3 items-center rounded-md bg-white text-black text-sm font-medium hover:bg-neutral-200">
              Connect VM
            </Link>
          </div>
        )}

        {error && <p className="text-sm text-red-400 border border-red-900/60 rounded-md px-3 py-2">{error}</p>}

        {loading && !health && !noVm && (
          <div className="flex justify-center py-24">
            <div className="w-5 h-5 border-2 border-neutral-600 border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {health && (
          <>
            {/* Header line */}
            <div className="flex flex-wrap items-center gap-x-6 gap-y-1 text-sm text-neutral-500">
              <span className="text-white font-mono">{health.host}</span>
              <span>{health.os}</span>
              <span>Up {formatUptime(health.uptimeSeconds)}</span>
              <span>Docker {health.versions.docker}</span>
              <span>Checked {new Date(health.checkedAt).toLocaleTimeString()}</span>
            </div>

            {/* Warnings */}
            {health.warnings.length === 0 ? (
              <div className="border border-neutral-800 rounded-lg px-4 py-3 text-sm flex items-center gap-2">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" /> Everything looks healthy.
              </div>
            ) : (
              <div className="border border-neutral-800 rounded-lg divide-y divide-neutral-800">
                {health.warnings.map((w, i) => {
                  const fix = w.action ? MAINTENANCE.find(m => m.action === w.action) : undefined;
                  return (
                    <div key={i} className="flex items-center gap-3 px-4 py-3 text-sm">
                      <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${w.level === 'critical' ? 'bg-red-500' : 'bg-amber-400'}`} />
                      <span className="flex-1 text-neutral-200">{w.message}</span>
                      {fix && (
                        <button onClick={() => run(fix)} disabled={!!running}
                          className="h-7 px-2.5 text-xs rounded-md border border-neutral-800 text-neutral-200 hover:bg-neutral-900 disabled:opacity-50 flex-shrink-0">
                          {running === fix.action ? 'Working…' : fix.title}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {result && (
              <p className={`text-sm rounded-md px-3 py-2 border ${result.ok ? 'text-neutral-300 border-neutral-800' : 'text-red-400 border-red-900/60'}`}>
                {result.text}
              </p>
            )}

            {/* Resource cards */}
            <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3">
              <Meter label="Disk" percent={health.disk.usedPercent}
                value={`${health.disk.usedGb} / ${health.disk.totalGb} GB`} sub={`${health.disk.availableGb} GB free`} />
              <Meter label="Memory" percent={pct(health.memory.usedMb, health.memory.totalMb)}
                value={`${health.memory.usedMb} / ${health.memory.totalMb} MB`} sub={`${health.memory.availableMb} MB available`} />
              <Meter label="Swap" percent={pct(health.swap.usedMb, health.swap.totalMb)}
                value={health.swap.totalMb ? `${health.swap.usedMb} / ${health.swap.totalMb} MB` : 'Not enabled'}
                sub={health.swap.totalMb ? 'Used when RAM runs out' : 'Builds may run out of memory'} />
              <Meter label="CPU load" percent={Math.min(100, Math.round((health.cpu.load1 / health.cpu.cores) * 100))}
                value={`${health.cpu.load1.toFixed(2)} · ${health.cpu.load5.toFixed(2)} · ${health.cpu.load15.toFixed(2)}`}
                sub={`1 / 5 / 15 min · ${health.cpu.cores} core${health.cpu.cores > 1 ? 's' : ''}`} />
            </div>

            {/* Storage breakdown */}
            <section className="border border-neutral-800 rounded-lg">
              <h2 className="px-5 py-3 border-b border-neutral-800 text-sm font-medium">Storage used by deployments</h2>
              <dl className="grid sm:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-neutral-800 text-sm">
                <Stat label="Docker images" value={`${health.docker.imagesGb} GB`} />
                <Stat label="Build cache" value={`${health.docker.buildCacheGb} GB`}
                  sub={health.docker.buildCacheReclaimableGb ? `${health.docker.buildCacheReclaimableGb} GB can be cleared` : undefined} />
                <Stat label="Old deploy folders" value={`${health.staleDeployFolders.sizeMb} MB`}
                  sub={`${health.staleDeployFolders.count} folder${health.staleDeployFolders.count === 1 ? '' : 's'}`} />
                <Stat label="Out-of-memory kills" value={String(health.oomKillsSinceBoot)} sub="since last reboot" />
              </dl>
            </section>

            {/* Containers */}
            <section className="border border-neutral-800 rounded-lg">
              <h2 className="px-5 py-3 border-b border-neutral-800 text-sm font-medium">
                Containers <span className="text-neutral-500 font-normal">· {health.docker.containersRunning} of {health.docker.containersTotal} running</span>
              </h2>
              {health.containers.length === 0 && <p className="px-5 py-8 text-center text-sm text-neutral-500">No containers on this VM.</p>}
              <div className="divide-y divide-neutral-800">
                {health.containers.map(c => (
                  <div key={c.name} className="flex items-center gap-4 px-5 py-3 text-sm">
                    <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${c.running ? 'bg-emerald-500' : 'bg-red-500'}`} />
                    <div className="min-w-0 flex-1">
                      {c.projectId
                        ? <Link to={`/deployments/${c.projectId}`} className="font-medium hover:underline">{c.projectName}</Link>
                        : <span className="font-medium">Not managed by CloudOne</span>}
                      <p className="text-xs text-neutral-500 font-mono truncate">{c.name}</p>
                    </div>
                    <span className="hidden sm:block w-40 text-xs text-neutral-500 truncate">{c.status}</span>
                    <span className="w-16 text-xs text-neutral-400 text-right">{c.cpuPercent !== null ? `${c.cpuPercent.toFixed(1)}%` : '-'}</span>
                    <span className="w-20 text-xs text-neutral-400 text-right">{c.memUsedMb !== null ? `${c.memUsedMb} MB` : '-'}</span>
                  </div>
                ))}
              </div>
            </section>

            {/* Maintenance */}
            <section className="border border-neutral-800 rounded-lg">
              <h2 className="px-5 py-3 border-b border-neutral-800 text-sm font-medium">Maintenance</h2>
              <div className="divide-y divide-neutral-800">
                {MAINTENANCE.map(m => (
                  <div key={m.action} className="flex items-center gap-4 px-5 py-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm">{m.title}</p>
                      <p className="text-xs text-neutral-500">{m.detail}</p>
                    </div>
                    <button onClick={() => run(m)} disabled={!!running || (m.action === 'add-swap' && health.swap.totalMb > 0)}
                      className="h-8 px-3 text-sm rounded-md border border-neutral-800 text-neutral-200 hover:bg-neutral-900 disabled:opacity-40 flex-shrink-0">
                      {running === m.action ? 'Working…' : m.action === 'add-swap' && health.swap.totalMb > 0 ? 'Enabled' : 'Run'}
                    </button>
                  </div>
                ))}
              </div>
            </section>
          </>
        )}
      </main>
    </AppShell>
  );
}

function pct(used: number, total: number) {
  return total ? Math.round((used / total) * 100) : 0;
}

function Meter({ label, percent, value, sub }: { label: string; percent: number; value: string; sub: string }) {
  return (
    <div className="border border-neutral-800 rounded-lg p-4">
      <div className="flex items-baseline justify-between">
        <p className="text-xs text-neutral-500">{label}</p>
        <p className="text-xs text-neutral-400">{percent}%</p>
      </div>
      <p className="mt-2 text-sm font-medium">{value}</p>
      <div className="mt-3 h-1 rounded-full bg-neutral-900 overflow-hidden">
        <div className={`h-full ${pctColor(percent)}`} style={{ width: `${Math.max(2, percent)}%` }} />
      </div>
      <p className="mt-2 text-xs text-neutral-500">{sub}</p>
    </div>
  );
}

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <div className="px-5 py-4">
      <dt className="text-xs text-neutral-500">{label}</dt>
      <dd className="mt-1 font-medium">{value}</dd>
      {sub && <dd className="text-xs text-neutral-500">{sub}</dd>}
    </div>
  );
}

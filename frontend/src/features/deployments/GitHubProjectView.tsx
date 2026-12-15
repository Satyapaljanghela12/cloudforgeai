import { useCallback, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { projectService } from '../../services/projectService';
import { deploymentService } from '../../services/deploymentService';
import { githubService } from '../../services/githubService';
import type { AutoDeployStatus, Deployment, DeployTarget, EnvVarSummary, ProjectSource } from '../../services/deploymentService';
import DeployTargetModal from './DeployTargetModal';
import DeployTargetBadge from './DeployTargetBadge';
import type { Project } from '../../types';
import { GitHubIcon } from '../projects/ImportRepoModal';
import AppShell from '../../components/AppShell';
import CustomDomains from './CustomDomains';
import RepairHistory from './RepairHistory';
import type { ProjectSection } from '../../components/AppShell';

/**
 * Vercel-style project page for repos imported from GitHub, inside the sidebar layout.
 * Sections: Overview (production card, Instant Rollback), Deployments (history + rollback),
 * Logs (runtime output of the production container), Settings (environment variables).
 */

type Tab = ProjectSection;

const STATUS_STYLE: Record<string, { dot: string; label: string; text: string }> = {
  running:  { dot: 'bg-green-400', label: 'Ready', text: 'text-green-400' },
  building: { dot: 'bg-yellow-400 animate-pulse', label: 'Building', text: 'text-yellow-400' },
  pending:  { dot: 'bg-yellow-400 animate-pulse', label: 'Queued', text: 'text-yellow-400' },
  failed:   { dot: 'bg-red-400', label: 'Error', text: 'text-red-400' },
  stopped:  { dot: 'bg-gray-500', label: 'Stopped', text: 'text-gray-400' },
};

function timeAgo(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export default function GitHubProjectView() {
  const { id: projectId } = useParams<{ id: string }>();
  const navigate = useNavigate();
  // Set by the dashboard when the automatic first deploy after import couldn't start.
  const initialError = (useLocation().state as { deployError?: string | null } | null)?.deployError ?? '';

  const [project, setProject] = useState<Project | null>(null);
  const [source, setSource] = useState<ProjectSource | null>(null);
  const [deployments, setDeployments] = useState<Deployment[]>([]);
  const [tab, setTab] = useState<Tab>('overview');
  const [deploying, setDeploying] = useState(false);
  const [logs, setLogs] = useState<string[]>([]);
  const [logsFor, setLogsFor] = useState<string | null>(null);
  const [error, setError] = useState(initialError);
  const [creator, setCreator] = useState<{ login: string | null; avatarUrl: string | null }>({ login: null, avatarUrl: null });
  const [showRollback, setShowRollback] = useState(false);
  const [rollingBack, setRollingBack] = useState(false);
  const [choosingTarget, setChoosingTarget] = useState(false);
  const stopStreamRef = useRef<(() => void) | null>(null);
  const logsRef = useRef<HTMLDivElement>(null);

  // "Created by": the GitHub account that imports and deploys this project.
  useEffect(() => {
    githubService.getStatus().then(s => setCreator({ login: s.login, avatarUrl: s.avatarUrl })).catch(() => {});
  }, []);

  const refresh = useCallback(async () => {
    if (!projectId) return;
    const [s, d] = await Promise.all([deploymentService.getSource(projectId), deploymentService.list(projectId)]);
    setSource(s);
    setDeployments(d);
  }, [projectId]);

  useEffect(() => {
    if (!projectId) return;
    projectService.getProject(projectId).then(setProject).catch(() => navigate('/dashboard'));
    // Initial load. If a build is in progress (e.g. right after import), stream its logs.
    Promise.all([deploymentService.getSource(projectId), deploymentService.list(projectId)])
      .then(([s, d]) => {
        setSource(s);
        setDeployments(d);
        const active = d[0];
        if (active && (active.status === 'building' || active.status === 'pending')) {
          setDeploying(true);
          setLogsFor(active.id);
          stopStreamRef.current?.();
          stopStreamRef.current = deploymentService.streamLogs(active.id,
            msg => setLogs(prev => [...prev, msg]),
            () => {
              setDeploying(false);
              Promise.all([deploymentService.getSource(projectId), deploymentService.list(projectId)])
                .then(([s2, d2]) => { setSource(s2); setDeployments(d2); })
                .catch(() => {});
            });
        }
      })
      .catch(() => {});
  }, [projectId, navigate]);

  useEffect(() => () => { stopStreamRef.current?.(); }, []);
  useEffect(() => { if (logsRef.current) logsRef.current.scrollTop = logsRef.current.scrollHeight; }, [logs]);

  /** Show logs for a deployment; streams live while it builds. */
  const openLogs = useCallback(async (deploymentId: string) => {
    stopStreamRef.current?.();
    setLogsFor(deploymentId);
    setLogs([]);
    const d = deployments.find(x => x.id === deploymentId);
    if (d && (d.status === 'building' || d.status === 'pending')) {
      stopStreamRef.current = deploymentService.streamLogs(deploymentId,
        msg => setLogs(prev => [...prev, msg]),
        () => { refresh().catch(() => {}); });
    } else {
      const r = await deploymentService.getLogs(deploymentId).catch(() => null);
      setLogs(r?.logs.map(l => l.message) ?? []);
    }
  }, [deployments, refresh]);

  /** Start a deployment (new build or rollback) and stream its logs on the Overview. */
  function followDeployment(d: Deployment) {
    setDeployments(prev => [d, ...prev]);
    setLogsFor(d.id);
    setLogs([]);
    stopStreamRef.current?.();
    stopStreamRef.current = deploymentService.streamLogs(d.id,
      msg => setLogs(prev => [...prev, msg]),
      () => { setDeploying(false); setRollingBack(false); refresh().catch(() => {}); });
  }

  async function handleRollback(target: Deployment) {
    if (!confirm(`Roll back production to v${target.version}${target.commitSha ? ` (${target.commitSha.slice(0, 7)})` : ''}? This reuses its image, so there is no rebuild.`)) return;
    setShowRollback(false);
    setRollingBack(true);
    setDeploying(true);
    setError('');
    setTab('overview');
    try {
      followDeployment(await deploymentService.rollback(target.id));
    } catch (err) {
      setError((err as Error).message);
      setRollingBack(false);
      setDeploying(false);
    }
  }

  async function handleDeploy(target: DeployTarget) {
    if (!projectId) return;
    setDeploying(true);
    setError('');
    setTab('overview');
    try {
      followDeployment(await deploymentService.deploy(projectId, target));
    } catch (err) {
      setError((err as Error).message);
      setDeploying(false);
    }
  }

  if (!project || !source) {
    return (
      <div className="min-h-screen bg-black flex items-center justify-center">
        <div className="w-6 h-6 border-2 border-gray-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const prod = source.production;
  const latest = deployments[0] ?? null;
  const building = deploying || latest?.status === 'building' || latest?.status === 'pending';
  // Earlier builds that finished (have an image on the VM) and aren't production.
  const rollbackTargets = deployments.filter(d => d.id !== prod?.id && d.url && d.status !== 'building' && d.status !== 'pending');

  return (
    <AppShell
      project={{ id: project.id, name: project.name, section: tab, onSection: setTab }}
      title={<span className="capitalize">{tab === 'domains' ? 'Custom domains' : tab}</span>}
      headerRight={
        <>
          {rollbackTargets.length > 0 && (
            <div className="relative">
              <button onClick={() => setShowRollback(v => !v)} disabled={building}
                className="text-sm border border-gray-700 text-gray-200 px-3 py-1.5 rounded-md hover:bg-gray-900 disabled:opacity-50 flex items-center gap-1.5">
                <span>↺</span> {rollingBack ? 'Rolling back…' : 'Instant Rollback'}
              </button>
              {showRollback && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setShowRollback(false)} />
                  <div className="absolute right-0 mt-2 w-80 bg-gray-950 border border-gray-800 rounded-md shadow-xl z-20 py-1 max-h-80 overflow-y-auto">
                    <p className="px-4 py-2 text-xs text-gray-500">Roll back production to:</p>
                    {rollbackTargets.map(d => (
                      <button key={d.id} onClick={() => handleRollback(d)}
                        className="w-full text-left px-4 py-2 text-sm hover:bg-gray-900">
                        <span className="font-medium">v{d.version}</span>
                        <DeployTargetBadge target={d.target} className="ml-2" />
                        {d.commitSha && <span className="font-mono text-gray-500 ml-2">{d.commitSha.slice(0, 7)}</span>}
                        <span className="block text-xs text-gray-500 truncate">{d.commitMessage ?? ''} · {timeAgo(d.createdAt)}</span>
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
          <button onClick={() => setChoosingTarget(true)} disabled={building}
            className="text-sm bg-white text-black font-medium px-4 py-1.5 rounded-md hover:bg-gray-200 disabled:opacity-50">
            {building && !rollingBack ? 'Deploying…' : prod ? 'Redeploy' : 'Deploy'}
          </button>
          {choosingTarget && (
            <DeployTargetModal
              onClose={() => setChoosingTarget(false)}
              onConfirm={(target) => { void handleDeploy(target); }}
            />
          )}
        </>
      }
    >
      <main className="max-w-6xl mx-auto px-6 py-8 space-y-6">
        {error && <div className="bg-red-950 border border-red-800 text-red-300 text-sm px-4 py-3 rounded-md">{error}</div>}

        {tab === 'overview' && (
          <>
            {/* Production deployment card */}
            <section className="border border-gray-800 rounded-lg">
              <div className="flex items-center justify-between px-5 py-4 border-b border-gray-800">
                <h2 className="font-medium">Production Deployment</h2>
                <div className="flex items-center gap-2">
                  {source.repo && (
                    <a href={`https://github.com/${source.repo}`} target="_blank" rel="noopener noreferrer"
                      className="border border-gray-700 rounded-md p-2 text-gray-300 hover:text-white" title="View repository">
                      <GitHubIcon size={16} />
                    </a>
                  )}
                  {prod?.url && (
                    <a href={prod.url} target="_blank" rel="noopener noreferrer"
                      className="bg-white text-black text-sm font-medium px-4 py-1.5 rounded-md hover:bg-gray-200">Visit</a>
                  )}
                </div>
              </div>

              <div className="grid md:grid-cols-[minmax(0,420px)_1fr] gap-6 p-5">
                {/* Preview */}
                <div className="aspect-video border border-gray-800 rounded-md overflow-hidden bg-gray-950 relative">
                  {prod?.url ? (
                    <iframe src={prod.url} title="Preview" sandbox="allow-scripts allow-same-origin" loading="lazy"
                      className="absolute top-0 left-0 border-0 pointer-events-none origin-top-left"
                      style={{ width: '400%', height: '400%', transform: 'scale(0.25)' }} />
                  ) : (
                    <div className="h-full flex items-center justify-center text-sm text-gray-600">
                      {building ? 'Building your first deployment…' : 'No production deployment yet'}
                    </div>
                  )}
                </div>

                {/* Details */}
                <div className="space-y-4 text-sm min-w-0">
                  <Detail label="Deployment">
                    {prod?.url
                      ? <a href={prod.url} target="_blank" rel="noopener noreferrer" className="hover:underline break-all">{prod.url.replace(/^https?:\/\//, '')}</a>
                      : <span className="text-gray-500">None</span>}
                  </Detail>
                  <div className="grid grid-cols-2 gap-4">
                    <Detail label="Status">
                      <span className="flex items-center gap-2">
                        <StatusBadge status={prod?.status ?? latest?.status ?? 'stopped'} />
                        {prod && <DeployTargetBadge target={prod.target} />}
                      </span>
                    </Detail>
                    <Detail label="Created">
                      {prod ? (
                        <span className="flex items-center gap-1.5 min-w-0">
                          <span className="flex-shrink-0">{timeAgo(prod.createdAt)}</span>
                          {creator.login && (
                            <>
                              <span className="text-gray-500 flex-shrink-0">by</span>
                              <span className="truncate">{creator.login}</span>
                              {creator.avatarUrl && <img src={creator.avatarUrl} alt="" className="w-5 h-5 rounded-full flex-shrink-0" />}
                            </>
                          )}
                        </span>
                      ) : <span className="text-gray-500">-</span>}
                    </Detail>
                  </div>
                  <Detail label="Source">
                    <div className="space-y-1">
                      <p className="flex items-center gap-1.5"><span className="text-gray-500">⑂</span> {prod?.branch ?? source.branch}</p>
                      {prod?.commitSha && (
                        <p className="flex items-center gap-1.5 truncate">
                          <span className="text-gray-500">⊸</span>
                          <a href={`https://github.com/${source.repo}/commit/${prod.commitSha}`} target="_blank" rel="noopener noreferrer"
                            className="font-mono text-gray-400 hover:text-white">{prod.commitSha.slice(0, 7)}</a>
                          <span className="truncate">{prod.commitMessage}</span>
                        </p>
                      )}
                    </div>
                  </Detail>
                  {source.framework && <Detail label="Framework">{source.framework}</Detail>}
                </div>
              </div>

              {/* Latest deployment strip (shows a failed/in-progress build that isn't production) */}
              {latest && latest.id !== prod?.id && (
                <button onClick={() => openLogs(latest.id)}
                  className="w-full flex items-center justify-between px-5 py-3 border-t border-gray-800 text-sm hover:bg-gray-950">
                  <span className="flex items-center gap-2 min-w-0">
                    <span className={`w-2 h-2 rounded-full ${STATUS_STYLE[latest.status]?.dot}`} />
                    <span className={STATUS_STYLE[latest.status]?.text}>{STATUS_STYLE[latest.status]?.label}</span>
                    <span className="text-gray-500 truncate">· {latest.commitMessage ?? `Deployment v${latest.version}`}</span>
                  </span>
                  <span className="text-gray-500 flex-shrink-0">{timeAgo(latest.createdAt)} · View logs</span>
                </button>
              )}
            </section>

            <AutoDeployCard projectId={project.id} productionTarget={prod?.target ?? null}
              refreshKey={`${latest?.id ?? ''}:${latest?.status ?? ''}`} />

            {logsFor && <LogsPanel logs={logs} logsRef={logsRef} onClose={() => { stopStreamRef.current?.(); setLogsFor(null); }} />}
          </>
        )}

        {tab === 'deployments' && (
          <>
            <section className="border border-gray-800 rounded-lg divide-y divide-gray-800">
              {deployments.length === 0 && <p className="px-5 py-10 text-center text-sm text-gray-500">No deployments yet. Click Deploy to create one.</p>}
              {deployments.map(d => (
                <div key={d.id} className="grid grid-cols-[1fr_auto] md:grid-cols-[200px_140px_1fr_auto] gap-4 items-center px-5 py-4 text-sm">
                  <div className="min-w-0">
                    <p className="font-medium truncate flex items-center gap-2">v{d.version} <DeployTargetBadge target={d.target} /></p>
                    <p className="text-xs text-gray-500">{d.id === prod?.id ? 'Production · Current' : 'Production'}</p>
                  </div>
                  <div className="hidden md:block"><StatusBadge status={d.status} /></div>
                  <div className="hidden md:block min-w-0 text-gray-400">
                    <p className="flex items-center gap-1.5 truncate"><span className="text-gray-600">⑂</span>{d.branch ?? source.branch}</p>
                    {d.commitSha && <p className="truncate"><span className="font-mono text-gray-500">{d.commitSha.slice(0, 7)}</span> {d.commitMessage}</p>}
                  </div>
                  <div className="flex items-center gap-3 justify-end">
                    <span className="text-xs text-gray-500 flex items-center gap-1.5">
                      {timeAgo(d.createdAt)}
                      {creator.avatarUrl && <img src={creator.avatarUrl} alt="" title={creator.login ?? ''} className="w-4 h-4 rounded-full" />}
                    </span>
                    {d.url && d.status === 'running' && (
                      <a href={d.url} target="_blank" rel="noopener noreferrer" className="text-xs text-gray-300 hover:text-white">Visit ↗</a>
                    )}
                    {rollbackTargets.some(r => r.id === d.id) && (
                      <button onClick={() => handleRollback(d)} disabled={building}
                        className="text-xs text-gray-400 hover:text-white disabled:opacity-50">Rollback</button>
                    )}
                    <button onClick={() => openLogs(d.id)} className="text-xs text-gray-400 hover:text-white">Build logs</button>
                  </div>
                </div>
              ))}
            </section>
            {logsFor && <LogsPanel logs={logs} logsRef={logsRef} onClose={() => { stopStreamRef.current?.(); setLogsFor(null); }} />}
          </>
        )}

        {tab === 'logs' && <RuntimeLogs production={prod} />}

        {(tab === 'domains' || tab === 'settings') && (
          <CustomDomains key={project.id} projectId={project.id} productionId={source?.production?.id} />
        )}
        {tab === 'settings' && <EnvVarsSettings projectId={project.id} />}
      </main>
    </AppShell>
  );
}

/** The production container's own output, refreshed every 5s while open. */
function RuntimeLogs({ production }: { production: Deployment | null }) {
  const [text, setText] = useState('');
  const [running, setRunning] = useState(true);
  const [error, setError] = useState('');
  const [live, setLive] = useState(true);
  const boxRef = useRef<HTMLDivElement>(null);
  const id = production?.id;

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    const load = () => deploymentService.getRuntimeLogs(id, 500)
      .then(r => { if (!cancelled) { setText(r.logs); setRunning(r.running); setError(''); } })
      .catch(e => { if (!cancelled) setError((e as Error).message); });
    load();
    const t = live ? setInterval(load, 5000) : null;
    return () => { cancelled = true; if (t) clearInterval(t); };
  }, [id, live]);

  useEffect(() => { if (boxRef.current) boxRef.current.scrollTop = boxRef.current.scrollHeight; }, [text]);

  if (!production) {
    return <section className="border border-gray-800 rounded-lg px-5 py-10 text-center text-sm text-gray-500">No production deployment yet. Deploy first to see runtime logs.</section>;
  }

  return (
    <section className="border border-gray-800 rounded-lg overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3 border-b border-gray-800 text-sm">
        <div>
          <span className="font-medium">Runtime Logs</span>
          <span className="text-gray-500 ml-2">v{production.version} · stdout and stderr of the running app</span>
        </div>
        <label className="flex items-center gap-2 text-gray-400 cursor-pointer">
          <input type="checkbox" checked={live} onChange={e => setLive(e.target.checked)} />
          Live
        </label>
      </div>
      {error && <div className="bg-red-950 border-b border-red-800 text-red-300 text-sm px-5 py-2">{error}</div>}
      <div ref={boxRef} className="h-[28rem] overflow-y-auto p-4 font-mono text-xs bg-black leading-relaxed">
        {!running && <p className="text-yellow-400">The production container isn't running {production.target === 'managed' ? 'on CloudOne hosting' : 'on the VM'}.</p>}
        {running && !text.trim() && <p className="text-gray-600">No output yet. Your app hasn't logged anything.</p>}
        {text.split('\n').filter(Boolean).map((line, i) => {
          // docker --timestamps prefix: 2026-12-03T10:00:00.123456789Z
          const m = line.match(/^(\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}:\d{2}))\S*\s(.*)$/);
          return (
            <div key={i} className={`whitespace-pre-wrap ${/\b(error|exception|fatal)\b/i.test(line) ? 'text-red-400' : 'text-gray-300'}`}>
              {m ? <><span className="text-gray-600 mr-3">{m[2]}</span>{m[3]}</> : line}
            </div>
          );
        })}
      </div>
    </section>
  );
}

/** GitHub push-to-deploy on/off. Re-reads its status when the latest deployment changes. */
function AutoDeployCard({ projectId, productionTarget, refreshKey }: {
  projectId: string; productionTarget: DeployTarget | null; refreshKey: string;
}) {
  const [status, setStatus] = useState<AutoDeployStatus | null>(null);
  const [saving, setSaving] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    deploymentService.getAutoDeploy(projectId)
      .then(s => { if (!cancelled) setStatus(s); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [projectId, refreshKey]);

  async function save(enabled: boolean, target?: DeployTarget) {
    setSaving(true);
    setError('');
    try {
      setStatus(await deploymentService.setAutoDeploy(projectId, enabled, target));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  function toggle() {
    if (!status) return;
    if (status.enabled) { void save(false); return; }
    const target = productionTarget ?? status.target;
    if (target) void save(true, target);
    else setChoosing(true);
  }

  if (!status) return null;
  const disabled = !status.available || saving;
  const branch = status.branch ?? 'the default branch';

  return (
    <section className="border border-gray-800 rounded-lg">
      <div className="flex items-center justify-between gap-4 px-5 py-4">
        <div className="min-w-0">
          <h2 className="font-medium flex items-center gap-2">
            Auto-deploy
            {status.enabled && status.target && <DeployTargetBadge target={status.target} />}
          </h2>
          <p className="text-sm text-gray-400 mt-1">
            Auto-deploy on push to <span className="font-mono text-gray-200">{branch}</span>
          </p>
          <p className="text-xs text-gray-500 mt-1">
            {status.available
              ? status.enabled
                ? 'Every push to this branch builds and promotes a new production deployment.'
                : 'Off. Deploy manually with Redeploy, or turn this on to deploy every push.'
              : status.reason ?? 'Auto-deploy is not available for this project.'}
          </p>
        </div>
        <button type="button" role="switch" aria-checked={status.enabled} aria-label="Auto-deploy on push"
          onClick={toggle} disabled={disabled}
          title={status.available ? undefined : status.reason ?? undefined}
          className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full border transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
            status.enabled ? 'bg-white border-white' : 'bg-gray-900 border-gray-700'}`}>
          <span className={`inline-block h-4 w-4 rounded-full transition-transform ${
            status.enabled ? 'translate-x-6 bg-black' : 'translate-x-1 bg-gray-500'}`} />
        </button>
      </div>
      {error && <div className="bg-red-950 border-t border-red-800 text-red-300 text-sm px-5 py-2 rounded-b-lg">{error}</div>}
      {choosing && (
        <DeployTargetModal
          onClose={() => setChoosing(false)}
          onConfirm={(target) => save(true, target)}
        />
      )}
    </section>
  );
}

// ── Pieces ────────────────────────────────────────────────────────────────────

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <p className="text-xs text-gray-500 mb-1">{label}</p>
      <div className="text-gray-200 min-w-0">{children}</div>
    </div>
  );
}

function StatusBadge({ status }: { status: string }) {
  const s = STATUS_STYLE[status] ?? STATUS_STYLE.stopped;
  return <span className="inline-flex items-center gap-1.5"><span className={`w-2 h-2 rounded-full ${s.dot}`} />{s.label}</span>;
}

function LogsPanel({ logs, logsRef, onClose }: { logs: string[]; logsRef: React.RefObject<HTMLDivElement | null>; onClose: () => void }) {
  return (
    <section className="border border-gray-800 rounded-lg overflow-hidden">
      <RepairHistory logs={logs} />
      <div className="flex items-center justify-between px-5 py-3 border-b border-gray-800 text-sm">
        <span className="font-medium">Build Logs</span>
        <button onClick={onClose} className="text-gray-500 hover:text-white">Close</button>
      </div>
      <div ref={logsRef} className="max-h-96 overflow-y-auto p-4 font-mono text-xs bg-black leading-relaxed">
        {logs.length === 0 && <p className="text-gray-600">Waiting for logs…</p>}
        {logs.filter(l => !l.startsWith('[repair] ')).map((l, i) => (
          <div key={i} className={`whitespace-pre-wrap ${
            l.startsWith('✓') || l.includes('🎉') ? 'text-green-400' :
            l.startsWith('✗') || /\berror\b/i.test(l) ? 'text-red-400' : 'text-gray-400'}`}>{l}</div>
        ))}
      </div>
    </section>
  );
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function EnvVarsSettings({ projectId }: { projectId: string }) {
  const [vars, setVars] = useState<EnvVarSummary[]>([]);
  const [key, setKey] = useState('');
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(() => deploymentService.listEnv(projectId).then(setVars).catch(e => setError((e as Error).message)), [projectId]);
  useEffect(() => {
    deploymentService.listEnv(projectId).then(setVars).catch(e => setError((e as Error).message));
  }, [projectId]);

  async function save() {
    setError('');
    if (!ENV_KEY_RE.test(key)) { setError('Name must use letters, digits and _ and not start with a digit'); return; }
    setSaving(true);
    try {
      await deploymentService.setEnv(projectId, key, value);
      setKey(''); setValue('');
      setNotice('Saved. Redeploy for the change to take effect.');
      await load();
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }

  async function remove(k: string) {
    if (!confirm(`Delete ${k}? Redeploy afterwards to remove it from the running app.`)) return;
    await deploymentService.deleteEnv(projectId, k).catch(e => setError((e as Error).message));
    setNotice('Deleted. Redeploy for the change to take effect.');
    await load();
  }

  return (
    <section className="border border-gray-800 rounded-lg">
      <div className="px-5 py-4 border-b border-gray-800">
        <h2 className="font-medium">Environment Variables</h2>
        <p className="text-sm text-gray-500 mt-1">Encrypted at rest and passed to your app when it starts. Values can't be viewed after saving.</p>
      </div>
      <div className="p-5 space-y-4">
        {error && <div className="bg-red-950 border border-red-800 text-red-300 text-sm px-3 py-2 rounded-md">{error}</div>}
        {notice && <div className="bg-gray-900 border border-gray-700 text-gray-300 text-sm px-3 py-2 rounded-md">{notice}</div>}

        <div className="flex gap-2">
          <input value={key} onChange={e => setKey(e.target.value)} placeholder="EXAMPLE_NAME"
            className="flex-1 bg-gray-950 border border-gray-800 rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:border-gray-600" />
          <input value={value} onChange={e => setValue(e.target.value)} placeholder="value" type="password"
            className="flex-1 bg-gray-950 border border-gray-800 rounded-md px-3 py-2 text-sm font-mono focus:outline-none focus:border-gray-600" />
          <button onClick={save} disabled={saving || !key}
            className="bg-white text-black text-sm font-medium px-4 rounded-md hover:bg-gray-200 disabled:opacity-50">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>

        <div className="border border-gray-800 rounded-md divide-y divide-gray-800">
          {vars.length === 0 && <p className="px-4 py-6 text-center text-sm text-gray-500">No environment variables</p>}
          {vars.map(v => (
            <div key={v.key} className="flex items-center justify-between px-4 py-3 text-sm">
              <span className="font-mono">{v.key}</span>
              <span className="flex items-center gap-4">
                <span className="font-mono text-gray-600">••••••••</span>
                <span className="text-xs text-gray-500">Updated {timeAgo(v.updatedAt)}</span>
                <button onClick={() => remove(v.key)} className="text-xs text-gray-500 hover:text-red-400">Delete</button>
              </span>
            </div>
          ))}
        </div>
      </div>
    </section>
  );
}

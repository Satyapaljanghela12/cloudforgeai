import { useState, useEffect, useRef } from 'react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import { projectService } from '../services/projectService';
import { vmService } from '../services/vmService';
import type { VMConnection, VmHealth } from '../services/vmService';
import { SUPPORTED_LANGUAGES } from '../types';
import type { Project } from '../types';
import CreateProjectModal from '../features/projects/CreateProjectModal';
import ImportRepoModal, { GitHubIcon } from '../features/projects/ImportRepoModal';
import { githubService } from '../services/githubService';
import { deploymentService } from '../services/deploymentService';
import type { DeployTarget, ProjectSource } from '../services/deploymentService';
import AppShell from '../components/AppShell';
import DeployTargetModal from '../features/deployments/DeployTargetModal';

type View = 'grid' | 'list';

function languageLabel(value: string) {
  return SUPPORTED_LANGUAGES.find((l) => l.value === value)?.label ?? value;
}

function shortDate(iso: string) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function stripProtocol(url: string) {
  return url.replace(/^https?:\/\//, '');
}

/** Status of the latest deployment, as a dot colour + label. */
function deployStatus(source?: ProjectSource): { dot: string; label: string } | null {
  const s = source?.latest?.status;
  if (!s) return null;
  if (s === 'running') return { dot: 'bg-emerald-500', label: 'Ready' };
  if (s === 'failed') return { dot: 'bg-red-500', label: 'Error' };
  if (s === 'building' || s === 'pending') return { dot: 'bg-amber-400', label: 'Building' };
  return { dot: 'bg-neutral-600', label: 'Stopped' };
}

export default function DashboardPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [projects, setProjects] = useState<Project[]>([]);
  const [sources, setSources] = useState<Record<string, ProjectSource>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [vm, setVm] = useState<VMConnection | null>(null);
  const [githubConnected, setGithubConnected] = useState(false);
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; ok: boolean } | null>(null);

  const [showCreate, setShowCreate] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [showNewMenu, setShowNewMenu] = useState(false);

  const [search, setSearch] = useState('');
  const [view, setView] = useState<View>(() => (localStorage.getItem('cf-dashboard-view') === 'list' ? 'list' : 'grid'));
  const searchRef = useRef<HTMLInputElement>(null);
  const importDeployStarted = useRef<Set<string>>(new Set());
  const [importDeployProject, setImportDeployProject] = useState<Project | null>(null);
  const importDeployChosen = useRef(false);

  // GitHub OAuth callback result
  useEffect(() => {
    const ok = searchParams.get('github_connected') === '1';
    const err = searchParams.get('github_error');
    if (!ok && !err) return;
    setSearchParams({});
    const t = setTimeout(() => setNotice(null), 4000);
    queueMicrotask(() => setNotice(ok ? { text: 'GitHub connected', ok: true } : { text: `GitHub error: ${err}`, ok: false }));
    return () => clearTimeout(t);
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    projectService.getProjects()
      .then((list) => {
        setProjects(list);
        list.forEach((p) => {
          deploymentService.getSource(p.id)
            .then((s) => setSources((prev) => ({ ...prev, [p.id]: s })))
            .catch(() => {});
        });
      })
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
    vmService.getStatus().then(setVm).catch(() => {});
    githubService.getStatus().then((s) => { setGithubConnected(s.connected); setGithubLogin(s.login); }).catch(() => {});
  }, []);

  // "/" focuses search
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const tag = (e.target as HTMLElement).tagName;
      if (e.key === '/' && tag !== 'INPUT' && tag !== 'TEXTAREA') {
        e.preventDefault();
        searchRef.current?.focus();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  function changeView(v: View) {
    setView(v);
    localStorage.setItem('cf-dashboard-view', v);
  }

  /** Import finished: start the first deployment, then open the project page. */
  async function handleImported(project: Project, alreadyImported: boolean) {
    setShowImport(false);
    // Already imported: open the existing project. No new card, no extra deploy.
    if (alreadyImported) { navigate(`/deployments/${project.id}`); return; }
    if (importDeployStarted.current.has(project.id)) return; // never start the first deploy twice
    importDeployStarted.current.add(project.id);
    setProjects((prev) => (prev.some((p) => p.id === project.id) ? prev : [project, ...prev]));
    // Ask where to deploy first; the deploy itself runs in handleImportDeploy.
    importDeployChosen.current = false;
    setImportDeployProject(project);
  }

  /** Deploy the just-imported project to the chosen target, then open its page. */
  async function handleImportDeploy(project: Project, target: DeployTarget) {
    importDeployChosen.current = true;
    let deployError: string | null = null;
    try { await deploymentService.deploy(project.id, target); }
    catch (err) { deployError = (err as Error).message; }
    navigate(`/deployments/${project.id}`, { state: { deployError } });
  }

  /** Target picker closed. Without a choice the project page opens with no deployment started. */
  function handleImportDeployClosed(project: Project) {
    setImportDeployProject(null);
    if (!importDeployChosen.current) navigate(`/deployments/${project.id}`);
  }

  function handleCreated(project: Project) {
    setProjects((prev) => [project, ...prev]);
    setShowCreate(false);
  }

  const q = search.trim().toLowerCase();
  const visible = q
    ? projects.filter((p) => {
        const s = sources[p.id];
        return [p.name, s?.repo ?? '', s?.production?.url ?? ''].some((v) => v.toLowerCase().includes(q));
      })
    : projects;

  const vmLabel = vm?.status === 'connected' ? 'VM connected' : vm?.status === 'failed' ? 'VM error' : 'Connect VM';
  const vmDot = vm?.status === 'connected' ? 'bg-emerald-500' : vm?.status === 'failed' ? 'bg-red-500' : 'bg-neutral-600';

  return (
    <AppShell
      title="Projects"
      headerRight={
        <>
          <GitHubMenu connected={githubConnected} login={githubLogin}
            onDisconnected={() => { setGithubConnected(false); setGithubLogin(null); }} />
          <Link to="/settings" className="flex items-center gap-2 h-8 px-3 rounded-md border border-neutral-800 text-sm text-neutral-300 hover:bg-neutral-900">
            <span className={`w-1.5 h-1.5 rounded-full ${vmDot}`} />
            {vmLabel}
          </Link>
        </>
      }
    >
      {notice && (
        <div className={`fixed top-4 right-4 z-50 px-3 py-2 rounded-md text-sm border bg-neutral-950 ${notice.ok ? 'border-neutral-800 text-neutral-200' : 'border-red-900 text-red-300'}`}>
          {notice.text}
        </div>
      )}

      <main className="max-w-6xl mx-auto px-6 py-8">
        {vm?.status === 'connected' && <VmHealthStrip />}

        {/* Toolbar */}
        <div className="flex items-center gap-2 mb-6">
          <div className="relative flex-1">
            <svg className="absolute left-3 top-1/2 -translate-y-1/2 text-neutral-500" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><circle cx="11" cy="11" r="7" /><path d="M21 21l-4.3-4.3" /></svg>
            <input
              ref={searchRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search projects"
              className="w-full h-9 bg-transparent border border-neutral-800 rounded-md pl-9 pr-8 text-sm placeholder:text-neutral-500 focus:outline-none focus:border-neutral-600"
            />
            <kbd className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[10px] text-neutral-500 border border-neutral-800 rounded px-1.5 py-px">/</kbd>
          </div>

          <div className="flex h-9 border border-neutral-800 rounded-md overflow-hidden">
            <ViewButton active={view === 'grid'} onClick={() => changeView('grid')} title="Grid">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="7" height="7" /><rect x="14" y="3" width="7" height="7" /><rect x="3" y="14" width="7" height="7" /><rect x="14" y="14" width="7" height="7" /></svg>
            </ViewButton>
            <ViewButton active={view === 'list'} onClick={() => changeView('list')} title="List">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M4 6h16M4 12h16M4 18h16" /></svg>
            </ViewButton>
          </div>

          <div className="relative">
            <button
              onClick={() => setShowNewMenu((v) => !v)}
              className="h-9 px-3 text-sm font-medium rounded-md bg-white text-black hover:bg-neutral-200"
            >
              Add New
            </button>
            {showNewMenu && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setShowNewMenu(false)} />
                <div className="absolute right-0 mt-1 w-52 bg-neutral-950 border border-neutral-800 rounded-md shadow-lg z-20 py-1 text-sm">
                  <button onClick={() => { setShowNewMenu(false); setShowCreate(true); }}
                    className="w-full text-left px-3 py-2 hover:bg-neutral-900">
                    Blank project
                  </button>
                  <button onClick={() => { setShowNewMenu(false); setShowImport(true); }}
                    className="w-full text-left px-3 py-2 hover:bg-neutral-900 flex items-center gap-2">
                    <GitHubIcon size={14} /> Import from GitHub
                  </button>
                </div>
              </>
            )}
          </div>
        </div>

        {error && <p className="text-sm text-red-400 mb-6">{error}</p>}

        {loading && (
          <div className="flex justify-center py-24">
            <div className="w-5 h-5 border-2 border-neutral-600 border-t-transparent rounded-full animate-spin" />
          </div>
        )}

        {!loading && !error && projects.length === 0 && (
          <div className="border border-neutral-800 rounded-lg py-20 text-center">
            <p className="text-sm text-neutral-300">No projects yet</p>
            <p className="text-sm text-neutral-500 mt-1">Create a blank project or import a repository.</p>
            <div className="flex justify-center gap-2 mt-5">
              <button onClick={() => setShowCreate(true)}
                className="h-8 px-3 text-sm rounded-md border border-neutral-800 text-neutral-200 hover:bg-neutral-900">
                Blank project
              </button>
              <button onClick={() => setShowImport(true)}
                className="h-8 px-3 text-sm rounded-md bg-white text-black hover:bg-neutral-200">
                Import from GitHub
              </button>
            </div>
          </div>
        )}

        {!loading && projects.length > 0 && visible.length === 0 && (
          <p className="text-sm text-neutral-500 py-16 text-center">No projects match “{search}”</p>
        )}

        {!loading && visible.length > 0 && view === 'grid' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {visible.map((p) => (
              <ProjectCard key={p.id} project={p} source={sources[p.id]}
                onOpen={() => navigate(`/deployments/${p.id}`)}
                onIde={() => navigate(`/projects/${p.id}`)} />
            ))}
          </div>
        )}

        {!loading && visible.length > 0 && view === 'list' && (
          <div className="border border-neutral-800 rounded-lg divide-y divide-neutral-800">
            {visible.map((p) => (
              <ProjectRow key={p.id} project={p} source={sources[p.id]}
                onOpen={() => navigate(`/deployments/${p.id}`)}
                onIde={() => navigate(`/projects/${p.id}`)} />
            ))}
          </div>
        )}
      </main>

      {showCreate && <CreateProjectModal onClose={() => setShowCreate(false)} onCreated={handleCreated} />}
      {showImport && (
        <ImportRepoModal githubConnected={githubConnected} onClose={() => setShowImport(false)} onImported={handleImported}
          onOpenExisting={(id) => { setShowImport(false); navigate(`/deployments/${id}`); }} />
      )}
      {importDeployProject && (
        <DeployTargetModal
          onClose={() => handleImportDeployClosed(importDeployProject)}
          onConfirm={(target) => handleImportDeploy(importDeployProject, target)}
        />
      )}
    </AppShell>
  );
}

// ── Pieces ────────────────────────────────────────────────────────────────────

/** Header control for the GitHub account: shows who's connected, with Reconnect / Disconnect. */
function GitHubMenu({ connected, login, onDisconnected }: {
  connected: boolean; login: string | null; onDisconnected: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!connected) {
    return (
      <button onClick={() => githubService.startOAuth()}
        className="flex items-center gap-2 h-8 px-3 rounded-md border border-neutral-800 text-sm text-neutral-300 hover:bg-neutral-900">
        <GitHubIcon size={14} /> Connect GitHub
      </button>
    );
  }

  async function disconnect() {
    if (!confirm('Disconnect GitHub? Imported projects stay, but you can\'t deploy them or import new repos until you reconnect.')) return;
    setBusy(true);
    try {
      await githubService.disconnect();
      setOpen(false);
      onDisconnected();
    } finally { setBusy(false); }
  }

  return (
    <div className="relative">
      <button onClick={() => setOpen((v) => !v)}
        className="flex items-center gap-2 h-8 px-3 rounded-md border border-neutral-800 text-sm text-neutral-300 hover:bg-neutral-900">
        <GitHubIcon size={14} />
        <span className="max-w-[9rem] truncate">{login ?? 'GitHub'}</span>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 mt-1 w-56 bg-neutral-950 border border-neutral-800 rounded-md shadow-lg z-20 py-1 text-sm">
            <p className="px-3 py-2 text-xs text-neutral-500">Connected as <span className="text-neutral-300">{login}</span></p>
            <button onClick={() => githubService.startOAuth({ switchAccount: true })} className="w-full text-left px-3 py-2 hover:bg-neutral-900">
              Reconnect or switch account
            </button>
            <button onClick={disconnect} disabled={busy} className="w-full text-left px-3 py-2 text-red-400 hover:bg-neutral-900 disabled:opacity-50">
              {busy ? 'Disconnecting…' : 'Disconnect'}
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** One-line VM summary above the projects: disk, memory, swap, and the top warning. */
function VmHealthStrip() {
  const [h, setH] = useState<VmHealth | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    vmService.getHealth().then(setH).catch(() => setFailed(true));
  }, []);

  if (failed) return null;
  const top = h?.warnings[0];
  const memPct = h && h.memory.totalMb ? Math.round((h.memory.usedMb / h.memory.totalMb) * 100) : 0;

  return (
    <Link to="/vm" className="mb-6 flex flex-wrap items-center gap-x-6 gap-y-2 border border-neutral-800 rounded-lg px-4 py-3 text-sm hover:border-neutral-600">
      <span className="text-neutral-300 font-medium">VM</span>
      {!h ? (
        <span className="text-neutral-500">Checking health…</span>
      ) : (
        <>
          <MiniMeter label="Disk" percent={h.disk.usedPercent} detail={`${h.disk.availableGb} GB free`} />
          <MiniMeter label="Memory" percent={memPct} detail={`${h.memory.availableMb} MB free`} />
          <span className="text-neutral-500">Swap {h.swap.totalMb ? `${h.swap.usedMb}/${h.swap.totalMb} MB` : 'none'}</span>
          <span className="ml-auto flex items-center gap-2 text-neutral-400 min-w-0">
            {top ? (
              <>
                <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${top.level === 'critical' ? 'bg-red-500' : 'bg-amber-400'}`} />
                <span className="truncate max-w-md">{top.message}</span>
                {h.warnings.length > 1 && <span className="text-neutral-600 flex-shrink-0">+{h.warnings.length - 1}</span>}
              </>
            ) : (
              <><span className="w-1.5 h-1.5 rounded-full bg-emerald-500" /> Healthy</>
            )}
          </span>
        </>
      )}
    </Link>
  );
}

function MiniMeter({ label, percent, detail }: { label: string; percent: number; detail: string }) {
  const bar = percent >= 90 ? 'bg-red-500' : percent >= 75 ? 'bg-amber-400' : 'bg-white';
  return (
    <span className="flex items-center gap-2 text-neutral-500">
      {label}
      <span className="w-16 h-1 rounded-full bg-neutral-900 overflow-hidden"><span className={`block h-full ${bar}`} style={{ width: `${percent}%` }} /></span>
      <span className="text-neutral-400 tabular-nums">{percent}%</span>
      <span className="hidden lg:inline text-neutral-600">{detail}</span>
    </span>
  );
}

function ViewButton({ active, onClick, title, children }: { active: boolean; onClick: () => void; title: string; children: React.ReactNode }) {
  return (
    <button onClick={onClick} title={title} aria-pressed={active}
      className={`w-9 flex items-center justify-center ${active ? 'bg-neutral-900 text-white' : 'text-neutral-500 hover:text-white'}`}>
      {children}
    </button>
  );
}

function Initial({ name }: { name: string }) {
  return (
    <span className="w-8 h-8 rounded-full border border-neutral-800 bg-neutral-900 flex items-center justify-center text-xs font-medium text-neutral-300 flex-shrink-0">
      {name.trim()[0]?.toUpperCase() ?? '?'}
    </span>
  );
}

interface ItemProps {
  project: Project;
  source?: ProjectSource;
  onOpen: () => void;
  onIde: () => void;
}

/** Secondary line under the name: live URL, else a short description. */
function subtitle(project: Project, source?: ProjectSource) {
  if (source?.production?.url) return stripProtocol(source.production.url);
  if (source?.source === 'github') return 'Not deployed';
  return languageLabel(project.language);
}

function ProjectCard({ project, source, onOpen, onIde }: ItemProps) {
  const status = deployStatus(source);
  const isGithub = source?.source === 'github';
  const latest = source?.production ?? source?.latest;

  return (
    <div onClick={onOpen}
      className="group border border-neutral-800 rounded-lg p-4 cursor-pointer hover:border-neutral-600 transition-colors flex flex-col">
      <div className="flex items-start gap-3">
        <Initial name={project.name} />
        <div className="min-w-0 flex-1">
          <p className="text-sm font-medium text-white truncate">{project.name}</p>
          <p className="text-sm text-neutral-500 truncate">{subtitle(project, source)}</p>
        </div>
        <button onClick={(e) => { e.stopPropagation(); onIde(); }}
          className="h-7 px-2.5 text-xs rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white flex-shrink-0">
          Open IDE
        </button>
      </div>

      <div className="mt-4 space-y-1.5 text-sm min-h-[2.75rem]">
        {isGithub && latest?.commitMessage && (
          <p className="text-neutral-300 truncate">{latest.commitMessage}</p>
        )}
        {!isGithub && project.description && (
          <p className="text-neutral-400 truncate">{project.description}</p>
        )}
        <p className="text-xs text-neutral-500 flex items-center gap-1.5 min-w-0">
          {status && <span className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${status.dot}`} title={status.label} />}
          {isGithub ? (
            <>
              <GitHubIcon size={12} />
              <span className="truncate">{source?.repo}</span>
              {source?.branch && <span className="flex-shrink-0">on {source.branch}</span>}
            </>
          ) : (
            <span>Updated {shortDate(project.updatedAt)}</span>
          )}
          {isGithub && latest && <span className="ml-auto flex-shrink-0">{shortDate(latest.createdAt)}</span>}
        </p>
      </div>
    </div>
  );
}

function ProjectRow({ project, source, onOpen, onIde }: ItemProps) {
  const status = deployStatus(source);
  const isGithub = source?.source === 'github';

  return (
    <div onClick={onOpen} className="flex items-center gap-4 px-4 py-3 cursor-pointer hover:bg-neutral-950">
      <Initial name={project.name} />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium truncate">{project.name}</p>
        <p className="text-xs text-neutral-500 truncate">{subtitle(project, source)}</p>
      </div>
      <p className="hidden md:flex w-64 items-center gap-1.5 text-xs text-neutral-500 min-w-0">
        {isGithub ? <><GitHubIcon size={12} /><span className="truncate">{source?.repo}</span></> : 'Created in IDE'}
      </p>
      <p className="hidden sm:flex w-24 items-center gap-1.5 text-xs text-neutral-500">
        {status && <><span className={`w-1.5 h-1.5 rounded-full ${status.dot}`} />{status.label}</>}
      </p>
      <span className="hidden sm:block w-16 text-xs text-neutral-500 text-right">{shortDate(project.updatedAt)}</span>
      <button onClick={(e) => { e.stopPropagation(); onIde(); }}
        className="h-7 px-2.5 text-xs rounded-md border border-neutral-800 text-neutral-300 hover:bg-neutral-900 hover:text-white">
        Open IDE
      </button>
    </div>
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { githubService } from '../../services/githubService';
import type { GitHubRepo, FrameworkInfo } from '../../services/githubService';
import type { Project } from '../../types';

interface Props {
  githubConnected: boolean;
  onClose: () => void;
  /** alreadyImported: the repo had a project already; open it instead of starting a deploy. */
  onImported: (project: Project, alreadyImported: boolean) => void;
  /** Open an existing project (repo already imported). */
  onOpenExisting: (projectId: string) => void;
}

type EnvRow = { key: string; value: string };
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function timeAgo(iso: string | null): string {
  if (!iso) return '';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  if (s < 86400 * 30) return `${Math.round(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

/** Parse pasted .env text ("KEY=value" lines) into rows. */
function parseEnvText(text: string): EnvRow[] {
  return text.split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#') && l.includes('='))
    .map(l => {
      const i = l.indexOf('=');
      let value = l.slice(i + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
      return { key: l.slice(0, i).trim().replace(/^export\s+/, ''), value };
    });
}

export default function ImportRepoModal({ githubConnected, onClose, onImported, onOpenExisting }: Props) {
  const [repos, setRepos] = useState<GitHubRepo[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(githubConnected);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<GitHubRepo | null>(null);

  const [name, setName] = useState('');
  const [branches, setBranches] = useState<string[]>([]);
  const [branch, setBranch] = useState('');
  const [rootDirectory, setRootDirectory] = useState('');
  const [framework, setFramework] = useState<FrameworkInfo | null>(null);
  const [detecting, setDetecting] = useState(false);
  const [envRows, setEnvRows] = useState<EnvRow[]>([{ key: '', value: '' }]);
  const [showEnv, setShowEnv] = useState(false);

  const [importing, setImporting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!githubConnected) return;
    githubService.listRepos()
      .then(setRepos)
      .catch(err => setError((err as Error).message))
      .finally(() => setLoadingRepos(false));
  }, [githubConnected]);

  // Debounced framework detection, triggered from the handlers below.
  const detectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (detectTimer.current) clearTimeout(detectTimer.current); }, []);

  function scheduleDetect(repo: GitHubRepo, br: string, root: string) {
    if (detectTimer.current) clearTimeout(detectTimer.current);
    setDetecting(true);
    detectTimer.current = setTimeout(() => {
      githubService.detect(repo.fullName, br, root)
        .then(setFramework)
        .catch(() => setFramework(null))
        .finally(() => setDetecting(false));
    }, 400);
  }

  function pickRepo(repo: GitHubRepo) {
    setSelected(repo);
    setName(repo.name);
    setBranch(repo.defaultBranch);
    setBranches([repo.defaultBranch]);
    setRootDirectory('');
    setFramework(null);
    githubService.listBranches(repo.fullName).then(b => setBranches(b.length ? b : [repo.defaultBranch])).catch(() => {});
    scheduleDetect(repo, repo.defaultBranch, '');
  }

  function changeBranch(br: string) {
    setBranch(br);
    if (selected) scheduleDetect(selected, br, rootDirectory);
  }

  function changeRoot(root: string) {
    setRootDirectory(root);
    if (selected) scheduleDetect(selected, branch, root);
  }

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return q ? repos.filter(r => r.fullName.toLowerCase().includes(q)) : repos;
  }, [repos, search]);

  const envErrors = envRows.filter(r => r.key && !ENV_KEY_RE.test(r.key)).map(r => r.key);

  async function handleImport() {
    if (!selected) return;
    setError('');
    if (envErrors.length) { setError(`Invalid variable name: ${envErrors[0]}`); return; }
    setImporting(true);
    try {
      const { project, alreadyImported } = await githubService.importRepo({
        repo: selected.fullName,
        branch,
        name: name.trim() || selected.name,
        rootDirectory: rootDirectory.trim(),
        envVars: envRows.filter(r => r.key.trim()).map(r => ({ key: r.key.trim(), value: r.value })),
      });
      onImported(project, alreadyImported);
    } catch (err) {
      setError((err as Error).message);
      setImporting(false);
    }
  }

  function updateEnv(i: number, patch: Partial<EnvRow>) {
    setEnvRows(rows => rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  }

  function handleEnvPaste(i: number, e: React.ClipboardEvent<HTMLInputElement>) {
    const text = e.clipboardData.getData('text');
    if (!text.includes('\n') && !text.includes('=')) return;
    const parsed = parseEnvText(text);
    if (parsed.length === 0) return;
    e.preventDefault();
    setEnvRows(rows => [...rows.slice(0, i), ...parsed, ...rows.slice(i + 1).filter(r => r.key || r.value)]);
  }

  return (
    <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50 p-4"
      onClick={e => e.target === e.currentTarget && !importing && onClose()}>
      <div className="bg-black border border-neutral-800 rounded-lg w-full max-w-2xl max-h-[90vh] flex flex-col">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-neutral-800">
          <div className="flex items-center gap-2">
            {selected && !importing && (
              <button onClick={() => { setSelected(null); setFramework(null); setError(''); }}
                className="text-neutral-500 hover:text-white text-sm mr-1">←</button>
            )}
            <h2 className="font-semibold">{selected ? 'Configure Project' : 'Import Git Repository'}</h2>
          </div>
          <button onClick={onClose} disabled={importing} className="text-neutral-500 hover:text-white text-xl leading-none">×</button>
        </div>

        <div className="overflow-y-auto px-6 py-5 space-y-4">
          {error && <div className="border border-red-900 text-red-300 text-sm px-4 py-3 rounded-md">{error}</div>}

          {/* Not connected */}
          {!githubConnected && (
            <div className="text-center py-10">
              <p className="text-neutral-400 text-sm mb-4">Connect GitHub to import a repository.</p>
              <button onClick={() => githubService.startOAuth()}
                className="inline-flex items-center gap-2 bg-white text-black text-sm font-medium px-4 py-2 rounded-md hover:bg-neutral-200">
                <GitHubIcon /> Continue with GitHub
              </button>
            </div>
          )}

          {/* Step 1: pick a repo */}
          {githubConnected && !selected && (
            <>
              <input value={search} onChange={e => setSearch(e.target.value)} autoFocus
                placeholder="Search repositories..."
                className="w-full bg-transparent border border-neutral-800 rounded-md px-3 py-2 text-sm placeholder:text-neutral-600 focus:outline-none focus:border-neutral-600" />
              <div className="border border-neutral-800 rounded-md divide-y divide-neutral-800">
                {loadingRepos && <div className="py-10 text-center text-sm text-neutral-500">Loading repositories…</div>}
                {!loadingRepos && filtered.length === 0 && <div className="py-10 text-center text-sm text-neutral-500">No repositories found</div>}
                {filtered.slice(0, 50).map(r => (
                  <div key={r.fullName} className="flex items-center justify-between px-4 py-3 hover:bg-neutral-950">
                    <div className="flex items-center gap-3 min-w-0">
                      <GitHubIcon />
                      <span className="text-sm truncate">{r.fullName}</span>
                      {r.private && <span className="text-[10px] text-neutral-500 border border-neutral-700 rounded px-1.5">Private</span>}
                      <span className="text-xs text-neutral-600 flex-shrink-0">· {timeAgo(r.pushedAt)}</span>
                    </div>
                    {r.importedProjectId ? (
                      <button onClick={() => onOpenExisting(r.importedProjectId!)}
                        className="flex-shrink-0 border border-neutral-700 text-neutral-200 text-xs font-medium px-3 py-1.5 rounded-md hover:bg-neutral-900">
                        Open
                      </button>
                    ) : (
                      <button onClick={() => pickRepo(r)}
                        className="flex-shrink-0 bg-white text-black text-xs font-medium px-3 py-1.5 rounded-md hover:bg-neutral-200">
                        Import
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </>
          )}

          {/* Step 2: configure */}
          {githubConnected && selected && (
            <>
              <div className="flex items-center gap-2 text-sm text-neutral-400">
                <GitHubIcon /> <span className="text-white">{selected.fullName}</span>
              </div>

              <Field label="Project Name">
                <input value={name} onChange={e => setName(e.target.value)} maxLength={100} className={inputCls} />
              </Field>

              <div className="grid grid-cols-2 gap-4">
                <Field label="Branch">
                  <select value={branch} onChange={e => changeBranch(e.target.value)} className={inputCls}>
                    {branches.map(b => <option key={b} value={b}>{b}</option>)}
                  </select>
                </Field>
                <Field label="Root Directory">
                  <input value={rootDirectory} onChange={e => changeRoot(e.target.value)} placeholder="./" className={inputCls} />
                </Field>
              </div>

              <Field label="Framework Preset">
                <div className={`${inputCls} flex items-center gap-2`}>
                  {detecting ? <span className="text-neutral-500">Detecting…</span>
                    : framework ? <><span>{framework.label}</span>{framework.usesOwnDockerfile && <span className="text-xs text-neutral-500">(builds with the repo's Dockerfile)</span>}</>
                    : <span className="text-neutral-500">Could not detect. Check the branch and root directory.</span>}
                </div>
              </Field>

              {/* Env vars */}
              <div className="border border-neutral-800 rounded-md">
                <button onClick={() => setShowEnv(v => !v)} className="w-full flex items-center justify-between px-4 py-3 text-sm">
                  <span>Environment Variables {envRows.filter(r => r.key).length > 0 && <span className="text-neutral-500">({envRows.filter(r => r.key).length})</span>}</span>
                  <span className="text-neutral-500">{showEnv ? '▾' : '▸'}</span>
                </button>
                {showEnv && (
                  <div className="px-4 pb-4 space-y-2">
                    <p className="text-xs text-neutral-500">Tip: paste a whole .env file into a Key field to fill every row.</p>
                    {envRows.map((r, i) => (
                      <div key={i} className="flex gap-2">
                        <input value={r.key} onChange={e => updateEnv(i, { key: e.target.value })} onPaste={e => handleEnvPaste(i, e)}
                          placeholder="EXAMPLE_NAME" className={`${inputCls} font-mono ${r.key && !ENV_KEY_RE.test(r.key) ? 'border-red-700' : ''}`} />
                        <input value={r.value} onChange={e => updateEnv(i, { value: e.target.value })} type="password"
                          placeholder="value" className={`${inputCls} font-mono`} />
                        <button onClick={() => setEnvRows(rows => rows.length > 1 ? rows.filter((_, j) => j !== i) : [{ key: '', value: '' }])}
                          className="text-neutral-500 hover:text-red-400 px-2">−</button>
                      </div>
                    ))}
                    <button onClick={() => setEnvRows(rows => [...rows, { key: '', value: '' }])}
                      className="text-xs text-neutral-400 hover:text-white">+ Add More</button>
                  </div>
                )}
              </div>
            </>
          )}
        </div>

        {githubConnected && selected && (
          <div className="px-6 py-4 border-t border-neutral-800 flex justify-end">
            <button onClick={handleImport} disabled={importing || !name.trim()}
              className="bg-white text-black text-sm font-medium px-5 py-2 rounded-md hover:bg-neutral-200 disabled:opacity-50 disabled:cursor-not-allowed">
              {importing ? 'Importing…' : 'Deploy'}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

const inputCls = 'w-full bg-black placeholder:text-neutral-600 border border-neutral-800 rounded-md px-3 py-2 text-sm text-white focus:outline-none focus:border-neutral-600';

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <label className="text-xs text-neutral-400">{label}</label>
      {children}
    </div>
  );
}

export function GitHubIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className="flex-shrink-0">
      <path d="M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0 0 24 12c0-6.63-5.37-12-12-12z"/>
    </svg>
  );
}

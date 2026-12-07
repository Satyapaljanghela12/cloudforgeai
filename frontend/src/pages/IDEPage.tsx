import { useEffect, useState, useCallback, useRef } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { projectService } from '../services/projectService';
import { fileService } from '../services/fileService';
import { authService } from '../services/authService';
import { ExecutionClient } from '../services/executionService';
import { ShellClient } from '../services/shellService';
import type { ExecutionStatus } from '../services/executionService';
import type { ShellStatus } from '../services/shellService';
import type { Project, ProjectFile } from '../types';
import FileExplorer from '../features/ide/FileExplorer';
import EditorTabs, { type OpenTab } from '../features/ide/EditorTabs';
import CodeEditor, { type Location, type Problem } from '../features/ide/CodeEditor';
import type { editor } from 'monaco-editor';
import MenuBar, { type MenuCommand, type Menus } from '../features/ide/MenuBar';
import QuickOpen from '../features/ide/QuickOpen';
import BrowserDebugPreview from '../features/ide/BrowserDebugPreview';
import { makeDebugDocument } from '../features/ide/debugDocument';
import '../features/ide/workbench.css';
import Terminal from '../features/ide/Terminal';
import type { TerminalApi } from '../features/ide/Terminal';
import AIPanel from '../features/ide/AIPanel';
import StatusBar from '../features/ide/StatusBar';
import NewFileDialog from '../features/ide/dialogs/NewFileDialog';
import RenameDialog from '../features/ide/dialogs/RenameDialog';
import DeleteConfirmDialog from '../features/ide/dialogs/DeleteConfirmDialog';

import GitPanel from '../features/ide/GitPanel';

type Dialog =
  | { type: 'newFile'; parentPath?: string }
  | { type: 'newFolder'; parentPath?: string }
  | { type: 'rename'; file: ProjectFile }
  | { type: 'delete'; file: ProjectFile }
  | null;

type SidePanel = 'explorer' | 'git' | null;

export default function IDEPage() {
  const { id: projectId } = useParams<{ id: string }>();
  return projectId ? <ProjectWorkbench key={projectId} projectId={projectId} /> : null;
}

const panels = ['Terminal', 'Output', 'Debug Console', 'Problems'] as const;
type Panel = typeof panels[number];
// Strip ANSI terminal control sequences from the read-only transcripts.
// eslint-disable-next-line no-control-regex
const plainText = (text: string) => text.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').replace(/\r\n?/g, '\n');

function ProjectWorkbench({ projectId }: { projectId: string }) {
  const navigate = useNavigate();

  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [openTabs, setOpenTabs] = useState<OpenTab[]>([]);
  const [activeFileId, setActiveFileId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [dialog, setDialog] = useState<Dialog>(null);
  const [actionError, setActionError] = useState('');
  const [sidePanel, setSidePanel] = useState<SidePanel>('explorer');

  const [executionStatus, setExecutionStatus] = useState<ExecutionStatus>('idle');
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [terminalVisible, setTerminalVisible] = useState(true);
  const terminalApiRef = useRef<TerminalApi | null>(null);
  const executionClientRef = useRef<ExecutionClient | null>(null);

  const [shellStatus, setShellStatus] = useState<ShellStatus>('disconnected');
  const shellClientRef = useRef<ShellClient | null>(null);
  const shellConnectedRef = useRef(false);

  const [editorInstance, setEditorInstance] = useState<editor.IStandaloneCodeEditor | null>(null);
  const [panel, setPanel] = useState<Panel>('Terminal');
  const [quickOpen, setQuickOpen] = useState(false);
  const [wordWrap, setWordWrap] = useState(false);
  const [minimap, setMinimap] = useState(true);
  const [aiVisible, setAiVisible] = useState(true);
  const [output, setOutput] = useState('');
  const [debugText, setDebugText] = useState('');
  const [input, setInput] = useState('');
  const [debugHtml, setDebugHtml] = useState<string | null>(null);
  const [debugFile, setDebugFile] = useState('');
  const [starting, setStarting] = useState(false);
  const startingRef = useRef(false);
  const alive = useRef(true);
  const browserPort = useRef<MessagePort | null>(null);
  const [markers, setMarkers] = useState<Problem[]>([]);
  const [location, setLocation] = useState<Location | null>(null);
  const problems = markers.filter(m => openTabs.some(t => t.file.id === m.fileId && t.file.path === m.path));
  const appendOutput = useCallback((text: string) => setOutput(old => (old + plainText(text)).slice(-150000)), []);
  const debugLine = useCallback((line: string) => setDebugText(old => (old + line + '\n').slice(-150000)), []);
  const logEnd = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = logEnd.current;
    if (el && terminalVisible) el.scrollTop = el.scrollHeight;
  }, [output, debugText, panel, terminalVisible]);

  function showPanel(next: Panel) { setPanel(next); setTerminalVisible(true); }

  const openTab = useCallback((file: ProjectFile) => {
    setOpenTabs((prev) => {
      if (prev.find((t) => t.file.id === file.id)) return prev;
      return [...prev, { file, isDirty: false, editedContent: file.content }];
    });
    setActiveFileId(file.id);
  }, []);

  useEffect(() => {
    if (!projectId) return;
    Promise.all([projectService.getProject(projectId), fileService.getFiles(projectId)])
      .then(([proj, fileList]) => {
        setProject(proj);
        setFiles(fileList);
        const firstFile = fileList.find((f) => !f.isDirectory);
        if (firstFile) openTab(firstFile);
      })
      .catch((err: Error) => {
        if (err.message === 'Project not found') navigate('/dashboard');
        else setLoadError(err.message);
      });
  }, [projectId, openTab, navigate]);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      executionClientRef.current?.close();
      shellClientRef.current?.disconnect();
    };
  }, []);

  const connectShell = useCallback(async () => {
    if (!projectId || shellConnectedRef.current || shellClientRef.current?.isConnected()) return;
    shellConnectedRef.current = true;
    let token: string;
    try { token = await authService.getToken(); }
    catch (err) { shellConnectedRef.current = false; setShellStatus('error'); appendOutput('Shell: ' + (err as Error).message + '\n'); return; }
    if (!alive.current) return;
    const dims = terminalApiRef.current?.getDimensions() ?? { cols: 120, rows: 30 };
    const client = new ShellClient(
      (data) => terminalApiRef.current?.write(data),
      (status) => {
        setShellStatus(status);
        appendOutput('Shell ' + status + '\n');
        if (status === 'exited' || status === 'error' || status === 'disconnected') {
          shellClientRef.current = null;
          shellConnectedRef.current = false;
        }
      }
    );
    shellClientRef.current = client;
    client.connect(projectId, token, dims.cols, dims.rows);
  }, [projectId, appendOutput]);

  function closeTab(fileId: string) {
    const tab = openTabs.find(t => t.file.id === fileId);
    if (tab?.isDirty && !window.confirm('Discard unsaved changes to ' + tab.file.path + '?')) return;
    setOpenTabs((prev) => {
      const idx = prev.findIndex((t) => t.file.id === fileId);
      const next = prev.filter((t) => t.file.id !== fileId);
      if (fileId === activeFileId) setActiveFileId(next[Math.min(idx, next.length - 1)]?.file.id ?? null);
      return next;
    });
  }

  function handleEditorChange(content: string) {
    setOpenTabs((prev) =>
      prev.map((t) => t.file.id === activeFileId
        ? { ...t, editedContent: content, isDirty: content !== t.file.content }
        : t)
    );
  }

  const saveTabs = useCallback(async (tabs: OpenTab[]) => {
    setSaving(true);
    try {
      for (const tab of tabs.filter(t => t.isDirty)) {
        const updated = await fileService.updateContent(tab.file.id, tab.editedContent);
        setFiles(prev => prev.map(f => f.id === updated.id ? updated : f));
        setOpenTabs(prev => prev.map(t => t.file.id === updated.id
          ? { ...t, file: updated, isDirty: t.editedContent !== updated.content } : t));
        appendOutput('Saved ' + updated.path + '\n');
      }
      return true;
    } catch (err) {
      const message = 'Save failed: ' + (err as Error).message;
      setActionError(message);
      appendOutput(message + '\n');
      return false;
    } finally { setSaving(false); }
  }, [appendOutput]);

  const handleSave = () => saveTabs(openTabs.filter(t => t.file.id === activeFileId));

  const refreshFiles = useCallback(async () => {
    if (!projectId) return;
    try {
      const fileList = await fileService.getFiles(projectId);
      setFiles(fileList);
      setOpenTabs((prev) => prev.map((tab) => {
        const updated = fileList.find((f) => f.id === tab.file.id);
        if (!updated || updated.content === tab.file.content) return tab;
        if (!tab.isDirty) return { ...tab, file: updated, editedContent: updated.content };
        return { ...tab, file: updated };
      }));
    } catch { /* non-fatal */ }
  }, [projectId]);

  const activeTab = openTabs.find(t => t.file.id === activeFileId) ?? null;
  const isRunning = executionStatus === 'running' || debugHtml !== null;
  const browserEntry = activeTab?.file.path.match(/\.html?$/i) ? activeTab.file :
    project?.language === 'html' && !/\.py$/i.test(activeTab?.file.path ?? '') ?
      files.find(f => !f.isDirectory && f.path === 'index.html') ?? files.find(f => !f.isDirectory && /\.html?$/i.test(f.path)) : undefined;
  const scriptEntry = activeTab && /\.(?:py|[cm]?[jt]s)$/i.test(activeTab.file.path) ? activeTab.file : undefined;
  async function launch(debug = false) {
    if (startingRef.current || isRunning || saving) return;
    if (debug && !browserEntry && !scriptEntry) {
      setActionError('Open an HTML, JavaScript, TypeScript or Python file to debug.');
      return;
    }
    startingRef.current = true;
    setStarting(true);
    try {
      if (!await saveTabs(openTabs) || !alive.current) return;
      showPanel(debug ? 'Debug Console' : 'Terminal');
      setPreviewUrl(null);
      if (debug) { setDebugText(''); setInput(''); }
      if (debug && browserEntry) {
        const snapshot = files.map(f => ({ ...f, content: openTabs.find(t => t.file.id === f.id)?.editedContent ?? f.content }));
        const html = snapshot.find(f => f.id === browserEntry.id)!;
        setDebugHtml(makeDebugDocument(html, snapshot));
        appendOutput('Started browser debugger for ' + html.path + '\n');
        return;
      }
      const file = debug ? scriptEntry?.path : undefined;
      const token = await authService.getToken();
      if (!alive.current) return;
      const term = terminalApiRef.current;
      if (file) {
        debugLine(/\.py$/i.test(file) ? 'Python debugger: use n to step, p expression to inspect, c to continue.' :
          'Node debugger: use next to step, exec expression to inspect, cont to continue.');
      } else { term?.writeln('\r\n$ Running…'); term?.focus(); }
      appendOutput((file ? 'Debugging ' + file : 'Running project') + '\n');
      setDebugFile(file ?? '');
      const client = new ExecutionClient(msg => {
        if (msg.type === 'output') {
          appendOutput(msg.data);
          if (file) setDebugText(old => (old + plainText(msg.data)).slice(-150000));
          else terminalApiRef.current?.write(msg.data);
        } else if (msg.type === 'preview') {
          setPreviewUrl(msg.url);
        } else {
          const line = msg.type === 'error' ? msg.message : 'Process exited with code ' + msg.code;
          appendOutput(line + '\n');
          if (file) debugLine(line); else terminalApiRef.current?.writeln(line);
        }
      }, status => {
        setExecutionStatus(status);
        if (status !== 'running') { setPreviewUrl(null); setDebugFile(''); }
      });
      executionClientRef.current = client;
      const dims = term?.getDimensions() ?? { cols: 80, rows: 24 };
      client.run(projectId, token, dims.cols, dims.rows, file);
    } catch (err) {
      const line = (err as Error).message;
      setActionError(line); appendOutput(line + '\n');
      if (debug) debugLine(line);
      setDebugFile('');
    } finally {
      startingRef.current = false;
      if (alive.current) setStarting(false);
    }
  }
  function handleStop() {
    if (debugHtml !== null) {
      setDebugHtml(null); debugLine('Browser debug session ended.'); appendOutput('Browser debugger stopped.\n');
    } else executionClientRef.current?.stop();
  }
  function sendDebugCommand() {
    if (!input.trim()) return;
    if (debugHtml !== null && browserPort.current) {
      debugLine('> ' + input);
      browserPort.current.postMessage(input);
    } else if (debugFile && executionStatus === 'running') {
      executionClientRef.current?.sendInput(input + '\r');
    } else return;
    setInput('');
  }

  const handleTerminalData = useCallback((data: string) => {
    if (executionStatus === 'running' && !debugFile) executionClientRef.current?.sendInput(data);
    else shellClientRef.current?.sendInput(data);
  }, [executionStatus, debugFile]);

  const handleTerminalResize = useCallback((cols: number, rows: number) => {
    executionClientRef.current?.sendResize(cols, rows);
    shellClientRef.current?.sendResize(cols, rows);
  }, []);

  async function handleCreateFile(fullPath: string, isDirectory = false) {
    if (!projectId) return;
    setDialog(null); setActionError('');
    try {
      const file = await fileService.createFile(projectId, { path: fullPath, isDirectory });
      setFiles((prev) => [...prev, file]);
      if (!isDirectory) openTab(file);
    } catch (err) { setActionError((err as Error).message); }
  }

  async function handleRename(file: ProjectFile, newPath: string) {
    setDialog(null); setActionError('');
    try {
      const updated = await fileService.renameFile(file.id, newPath);
      setFiles((prev) => prev.map((f) => (f.id === updated.id ? updated : f)));
      setOpenTabs((prev) => prev.map((t) => (t.file.id === updated.id ? { ...t, file: updated } : t)));
    } catch (err) { setActionError((err as Error).message); }
  }

  async function handleDelete(file: ProjectFile) {
    setDialog(null); setActionError('');
    try {
      await fileService.deleteFile(file.id);
      setFiles((prev) => prev.filter((f) => f.id !== file.id && !f.path.startsWith(file.path + '/')));
      setOpenTabs((prev) => {
        const remaining = prev.filter((t) => t.file.id !== file.id && !t.file.path.startsWith(file.path + '/'));
        if (!remaining.find((t) => t.file.id === activeFileId))
          setActiveFileId(remaining[remaining.length - 1]?.file.id ?? null);
        return remaining;
      });
    } catch (err) { setActionError((err as Error).message); }
  }

  const editorCommand = (label: string, id: string, shortcut?: string): MenuCommand => ({
    label, shortcut, disabled: !editorInstance, run: () => {
      editorInstance?.focus();
      editorInstance?.trigger('menu', id, {});
    },
  });
  async function paste() {
    const editor = editorInstance;
    if (!editor) return;
    const model = editor.getModel();
    editor.focus();
    try {
      const text = await navigator.clipboard.readText();
      if (editor.getModel() === model) editor.trigger('keyboard', 'type', { text });
    } catch { setActionError('Clipboard access is unavailable. Focus the editor and use Ctrl+V or ⌘V to paste.'); }
  }
  function switchEditor(offset: number) {
    const current = openTabs.findIndex(t => t.file.id === activeFileId);
    setActiveFileId(openTabs[(current + offset + openTabs.length) % openTabs.length].file.id);
    editorInstance?.focus();
  }
  const openFile = { label: 'Open File…', shortcut: 'Ctrl+P', run: () => setQuickOpen(true) };
  const launchBlocked = starting || saving || isRunning;
  const menus: Menus = {
    File: [
      { label: 'New File…', run: () => setDialog({ type: 'newFile' }) },
      { label: 'New Folder…', run: () => setDialog({ type: 'newFolder' }) },
      openFile,
      { label: 'Save', shortcut: 'Ctrl+S', disabled: !activeTab?.isDirty || saving, run: handleSave },
      { label: 'Save All', disabled: saving || !openTabs.some(t => t.isDirty), run: () => void saveTabs(openTabs) },
      { label: 'Close Editor', disabled: !activeTab, run: () => activeTab && closeTab(activeTab.file.id) },
    ],
    Edit: [
      editorCommand('Undo', 'undo', 'Ctrl+Z'), editorCommand('Redo', 'redo', 'Ctrl+Y'),
      editorCommand('Cut', 'editor.action.clipboardCutAction', 'Ctrl+X'),
      editorCommand('Copy', 'editor.action.clipboardCopyAction', 'Ctrl+C'),
      { label: 'Paste', shortcut: 'Ctrl+V', run: paste, disabled: !activeTab },
      editorCommand('Find', 'actions.find', 'Ctrl+F'), editorCommand('Replace', 'editor.action.startFindReplaceAction', 'Ctrl+H'),
      editorCommand('Toggle Line Comment', 'editor.action.commentLine', 'Ctrl+/'),
    ],
    Selection: [
      editorCommand('Select All', 'editor.action.selectAll', 'Ctrl+A'), editorCommand('Select Line', 'expandLineSelection', 'Ctrl+L'),
      editorCommand('Add Next Occurrence', 'editor.action.addSelectionToNextFindMatch', 'Ctrl+D'),
      editorCommand('Expand Selection', 'editor.action.smartSelect.expand'), editorCommand('Shrink Selection', 'editor.action.smartSelect.shrink'),
      editorCommand('Copy Line Down', 'editor.action.copyLinesDownAction'),
    ],
    View: [
      { label: 'Explorer', run: () => setSidePanel('explorer') }, { label: 'Source Control', run: () => setSidePanel('git') },
      { label: sidePanel ? 'Hide Side Bar' : 'Show Side Bar', shortcut: 'Ctrl+B', run: () => setSidePanel(sidePanel ? null : 'explorer') },
      { label: aiVisible ? 'Hide AI Agent' : 'Show AI Agent', run: () => setAiVisible(!aiVisible) },
      { label: wordWrap ? 'Disable Word Wrap' : 'Enable Word Wrap', run: () => setWordWrap(!wordWrap) },
      { label: minimap ? 'Hide Minimap' : 'Show Minimap', run: () => setMinimap(!minimap) },
      ...panels.map(name => ({ label: name, run: () => showPanel(name) })),
    ],
    Go: [
      { ...openFile, label: 'Go to File…' },
      editorCommand('Go to Line/Column…', 'editor.action.gotoLine', 'Ctrl+G'),
      editorCommand('Go to Symbol in Editor…', 'editor.action.quickOutline', 'Ctrl+Shift+O'),
      { label: 'Next Editor', disabled: openTabs.length < 2, run: () => switchEditor(1) },
      { label: 'Previous Editor', disabled: openTabs.length < 2, run: () => switchEditor(-1) },
    ],
    Run: [
      { label: 'Start Debugging', shortcut: 'F5', disabled: launchBlocked || !(scriptEntry || browserEntry), run: () => void launch(true) },
      { label: 'Run Without Debugging', shortcut: 'Ctrl+F5', disabled: launchBlocked, run: () => void launch() },
      { label: 'Stop', shortcut: 'Shift+F5', disabled: !isRunning, run: handleStop },
      { label: 'Show Debug Console', run: () => showPanel('Debug Console') },
    ],
  };

  useEffect(() => {
    function keydown(e: KeyboardEvent) {
      if (e.defaultPrevented || !project || dialog || quickOpen || e.isComposing || e.altKey) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (key === 'f5') {
        e.preventDefault();
        if (e.repeat) return;
        if (e.shiftKey) { if (isRunning) handleStop(); }
        else if (!launchBlocked) void launch(!mod);
      } else if (mod && !e.shiftKey && key === 's') {
        e.preventDefault(); if (!saving) void handleSave();
      } else if (mod && !e.shiftKey && key === 'p') {
        e.preventDefault(); setQuickOpen(true);
      } else if (mod && !e.shiftKey && key === 'b') {
        e.preventDefault(); setSidePanel(sidePanel ? null : 'explorer');
      } else if (mod && key === '`') {
        e.preventDefault();
        if (panel === 'Terminal' && terminalVisible) setTerminalVisible(false);
        else { showPanel('Terminal'); requestAnimationFrame(() => terminalApiRef.current?.focus()); }
      } else if (mod && e.shiftKey && ['m','u','y'].includes(key)) {
        e.preventDefault(); showPanel(key === 'm' ? 'Problems' : key === 'u' ? 'Output' : 'Debug Console');
      }
    }
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  });
  if (loadError) {
    return <div className="min-h-screen flex items-center justify-center" style={{ background: '#1e1e1e', color: '#f48771' }}>{loadError}</div>;
  }
  if (!project) {
    return <div className="min-h-screen flex items-center justify-center" style={{ background: '#1e1e1e' }}>
      <div className="w-6 h-6 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: '#007acc', borderTopColor: 'transparent' }} />
    </div>;
  }

  return (
    <div className="h-screen flex flex-col overflow-hidden" style={{ background: '#1e1e1e', color: '#cccccc', fontFamily: '"Segoe UI", system-ui, sans-serif' }}>

      {/* ── Title bar ──────────────────────────────────────────────────────── */}
      <div className="relative flex items-center justify-between flex-shrink-0 px-4" style={{ height: 30, background: '#323233', borderBottom: '1px solid #252526' }}>
        <div className="flex items-center gap-4">
          <span className="text-xs font-bold tracking-wider" style={{ color: '#007acc' }}>
            ⬡ CLOUDONE AI
          </span>
          <MenuBar menus={menus} />
        </div>

        <span className="text-xs" style={{ color: '#cccccc', pointerEvents: 'none', position: 'absolute', left: '50%', transform: 'translateX(-50%)' }}>
          {project.name}
        </span>

        <Link to="/dashboard" className="text-xs px-2 py-0.5 rounded transition-colors"
          style={{ color: '#cccccc' }}
          onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = '#4f4f4f'}
          onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = 'transparent'}>
          ← Dashboard
        </Link>
      </div>

      {/* ── Main body ──────────────────────────────────────────────────────── */}
      <div className="flex flex-1 overflow-hidden">

        {/* Activity bar */}
        <div className="flex flex-col items-center py-2 gap-1 flex-shrink-0"
          style={{ width: 48, background: '#333333', borderRight: '1px solid #252526' }}>
          <ActivityIcon title="Explorer" active={sidePanel === 'explorer'}
            onClick={() => setSidePanel(p => p === 'explorer' ? null : 'explorer')}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
              <path d="M17.5 0H8L6 2H2a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V4.5L17.5 0zm-.5 1.4L19.1 4H17V1.4zM2 20V4h4l2-2h8v4h4v14H2z"/>
            </svg>
          </ActivityIcon>

          <ActivityIcon title="Search project files" active={quickOpen} onClick={() => setQuickOpen(true)}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5">
              <circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/>
            </svg>
          </ActivityIcon>

          <ActivityIcon title="Source Control" active={sidePanel === 'git'}
            onClick={() => setSidePanel(p => p === 'git' ? null : 'git')}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor">
              <path d="M7 5C7 3.343 8.343 2 10 2s3 1.343 3 3-1.343 3-3 3a2.990 2.990 0 0 1-2.134-.887L5.5 8.48A3.494 3.494 0 0 1 6 10a3.494 3.494 0 0 1-.5 1.52l2.366 1.367A2.990 2.990 0 0 1 10 12c1.657 0 3 1.343 3 3s-1.343 3-3 3-3-1.343-3-3c0-.601.177-1.16.482-1.629L5.116 12.01A3.994 3.994 0 0 1 3 10a3.994 3.994 0 0 1 2.116-3.01L7.482 5.63A2.982 2.982 0 0 1 7 5zm3 1a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm0 12a1 1 0 1 0 0-2 1 1 0 0 0 0 2zm7-7a4 4 0 0 1-4 4v-2a2 2 0 1 0 0-4v-2a4 4 0 0 1 4 4z"/>
            </svg>
          </ActivityIcon>

          <div className="flex-1" />
        </div>

        {sidePanel === 'explorer' && (
          <div className="flex-shrink-0 overflow-hidden" style={{ width: 250, borderRight: '1px solid #252526' }}>
            <FileExplorer
              projectName={project.name}
              files={files}
              activeFileId={activeFileId}
              onFileSelect={openTab}
              onCreateFile={(parentPath) => setDialog({ type: 'newFile', parentPath })}
              onCreateFolder={(parentPath) => setDialog({ type: 'newFolder', parentPath })}
              onDeleteFile={(file) => setDialog({ type: 'delete', file })}
              onRenameFile={(file) => setDialog({ type: 'rename', file })}
            />
          </div>
        )}
        {sidePanel === 'git' && (
          <div className="flex-shrink-0 overflow-hidden" style={{ width: 280, borderRight: '1px solid #252526' }}>
            <GitPanel projectId={projectId!} projectName={project.name} />
          </div>
        )}

        {/* Editor + Terminal column */}
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden" style={{ background: '#1e1e1e' }}>

          {actionError && (
            <div className="flex items-center justify-between px-4 py-1.5 flex-shrink-0 text-xs"
              style={{ background: '#5a1d1d', borderBottom: '1px solid #be1100', color: '#f48771' }}>
              <span>{actionError}</span>
              <button onClick={() => setActionError('')} style={{ color: '#f48771' }}>✕</button>
            </div>
          )}

          {/* Toolbar */}
          <div className="flex items-center justify-between flex-shrink-0 px-3"
            style={{ height: 30, background: '#2d2d2d', borderBottom: '1px solid #252526' }}>
            <div className="flex items-center gap-2">
              <ToolbarBtn onClick={handleSave} disabled={!activeTab?.isDirty || saving} title="Save (Ctrl+S)">
                {saving ? (
                  <span className="w-2 h-2 border border-current border-t-transparent rounded-full animate-spin" />
                ) : (
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
                    <path d="M11.5 1H2.5A1.5 1.5 0 0 0 1 2.5v11A1.5 1.5 0 0 0 2.5 15h11A1.5 1.5 0 0 0 15 13.5v-9L11.5 1zm0 1l2.5 2.5H11V2h.5zM2.5 14A.5.5 0 0 1 2 13.5v-11A.5.5 0 0 1 2.5 2H10v4h4v7.5a.5.5 0 0 1-.5.5H2.5zM5 10h6v1H5v-1zm0-2h6v1H5V8zm0-2h3v1H5V6z"/>
                  </svg>
                )}
              </ToolbarBtn>
            </div>

            <div className="flex items-center gap-1.5">
              {isRunning && previewUrl && (
                <a href={previewUrl} target="_blank" rel="noopener noreferrer"
                  title={`Open ${previewUrl}`}
                  className="flex items-center gap-1.5 px-3 text-xs font-medium rounded"
                  style={{ height: 22, background: '#0e639c', color: '#ffffff', textDecoration: 'none' }}>
                  <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                    <path d="M9 2h5v5M14 2 7 9M12 9v4a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h4"/>
                  </svg>
                  {previewUrl.replace('http://', '')}
                </a>
              )}

              {!isRunning ? (
                <button onClick={() => void launch()} disabled={starting || saving}
                  className="flex items-center gap-1.5 px-3 text-xs font-medium rounded"
                  style={{ height: 22, background: '#0e7a0d', color: '#ffffff' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = '#1b9e1a'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = '#0e7a0d'}>
                  <svg width="9" height="10" viewBox="0 0 9 10" fill="currentColor"><polygon points="0,0 9,5 0,10"/></svg>
                  Run
                </button>
              ) : (
                <button onClick={handleStop}
                  className="flex items-center gap-1.5 px-3 text-xs font-medium rounded"
                  style={{ height: 22, background: '#c72e0f', color: '#ffffff' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.background = '#e0350f'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.background = '#c72e0f'}>
                  <svg width="9" height="9" viewBox="0 0 9 9" fill="currentColor"><rect x="0.5" y="0.5" width="8" height="8" rx="1"/></svg>
                  Stop
                </button>
              )}

              <ToolbarBtn onClick={() => setTerminalVisible(v => !v)} title="Toggle Terminal" active={terminalVisible}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
                  <rect x="1" y="2" width="14" height="12" rx="1" fill="none"/>
                  <path d="M4 6l3 2.5L4 11m5 0h4"/>
                </svg>
              </ToolbarBtn>
            </div>
          </div>

          <EditorTabs
            tabs={openTabs}
            activeFileId={activeFileId}
            onTabSelect={setActiveFileId}
            onTabClose={closeTab}
          />

          <div className={`overflow-hidden ${terminalVisible ? 'flex-[3]' : 'flex-1'} min-h-0`}>
            <CodeEditor activeTab={activeTab} tabs={openTabs} onChange={handleEditorChange} onEditor={setEditorInstance}
              onProblems={setMarkers} location={location} wordWrap={wordWrap} minimap={minimap} />
          </div>

          {/* Terminal panel */}
          <div
            className="flex flex-col overflow-hidden flex-shrink-0 transition-all"
            style={{
              height: terminalVisible ? undefined : 0,
              flex: terminalVisible ? '0 0 220px' : undefined,
              minHeight: terminalVisible ? 140 : 0,
              maxHeight: terminalVisible ? '45vh' : 0,
              borderTop: terminalVisible ? '1px solid #3c3c3c' : 'none',
            }}
          >
            <div className="flex items-center flex-shrink-0 px-3"
              style={{ height: 30, background: '#1e1e1e' }}>
              <div className="flex items-center gap-0 flex-1 h-full overflow-x-auto">
                {panels.map(name => <button key={name} type="button" aria-pressed={panel === name}
                  className="px-2 h-full text-[11px] uppercase tracking-wide whitespace-nowrap"
                  style={{ color: panel === name ? '#eee' : '#aaa', borderBottom: panel === name ? '1px solid #eee' : undefined }}
                  onClick={() => showPanel(name)}>{name}{name === 'Problems' && problems.length ? ' (' + problems.length + ')' : ''}</button>)}
              </div>

              <div className="flex items-center gap-2 ml-2">
                {isRunning && (
                  <span className="flex items-center gap-1 text-xs" style={{ color: '#89d185' }}>
                    <span className="w-1.5 h-1.5 rounded-full animate-pulse" style={{ background: '#89d185' }}/>
                    Running
                  </span>
                )}
                {!isRunning && shellStatus === 'ready' && (
                  <span className="flex items-center gap-1 text-xs" style={{ color: '#75beff' }}>
                    <span className="w-1.5 h-1.5 rounded-full" style={{ background: '#75beff' }}/>
                    Shell
                  </span>
                )}
                {panel === 'Terminal' && !isRunning && (shellStatus === 'disconnected' || shellStatus === 'exited' || shellStatus === 'error') && (
                  <button onClick={connectShell} className="text-xs" style={{ color: '#75beff' }}>
                    ↺ Connect
                  </button>
                )}
                <button disabled={panel === 'Problems'} onClick={() => {
                  if (panel === 'Terminal') terminalApiRef.current?.clear();
                  if (panel === 'Output') setOutput('');
                  if (panel === 'Debug Console') setDebugText('');
                }} title={'Clear ' + panel}
                  className="text-xs px-1" style={{ color: '#858585' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.color = '#cccccc'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.color = '#858585'}>
                  ⊘
                </button>
                <button onClick={() => setTerminalVisible(false)} title="Close"
                  className="text-xs" style={{ color: '#858585' }}
                  onMouseEnter={e => (e.currentTarget as HTMLElement).style.color = '#cccccc'}
                  onMouseLeave={e => (e.currentTarget as HTMLElement).style.color = '#858585'}>
                  ✕
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-hidden" style={{ display: panel === 'Terminal' ? undefined : 'none', background: '#1e1e1e', padding: '2px 4px 2px 12px' }}>
              <Terminal
                onReady={(api) => { terminalApiRef.current = api; void connectShell(); }}
                onData={handleTerminalData}
                onResize={handleTerminalResize}
              />
            </div>
            {panel === 'Output' && <div className="ide-panel-content" ref={logEnd} aria-label="Run output"><pre>{output || 'Project and runner output will appear here.'}</pre></div>}
            {panel === 'Problems' && <div className="ide-panel-content">
              {problems.length ? problems.map((p, i) => <button key={i} className="ide-problem" onClick={() => {
                setActiveFileId(p.fileId); setLocation({ ...p });
              }}><span style={{ color: p.severity === 'Error' ? '#f48771' : '#e5c07b' }}>{p.severity}</span> {p.message} — {p.path}:{p.line}:{p.column}</button>) :
                'No diagnostics reported for open files.'}
            </div>}
            <div style={{ display: panel === 'Debug Console' ? 'flex' : 'none', flex: 1, minHeight: 0 }}>
              <div className="flex flex-col min-w-0 flex-1">
                <div className="ide-panel-content" ref={panel === 'Debug Console' ? logEnd : undefined}>
                  <pre>{debugText || 'Choose Run → Start Debugging to inspect a project file.'}</pre>
                </div>
                <form onSubmit={e => { e.preventDefault(); sendDebugCommand(); }}>
                  <input className="ide-debug-input" aria-label="Debug console input" disabled={!debugHtml && !debugFile}
                    placeholder={debugHtml ? 'Evaluate a JavaScript expression…' : debugFile ? 'Enter a debugger command…' : 'No active debug session'}
                    value={input} onChange={e => setInput(e.target.value)} />
                </form>
              </div>
              {debugHtml !== null && <BrowserDebugPreview html={debugHtml} portRef={browserPort} onLine={debugLine} />}
            </div>
          </div>
        </div>

        {/* ── AI Agent panel — right column ──────────────────────────────── */}
        <div className="flex-shrink-0 overflow-hidden" style={{ display: aiVisible ? undefined : 'none', width: 300, borderLeft: '1px solid #252526' }}>
          <AIPanel
            projectId={projectId!}
            activeFile={activeTab?.file ?? null}
            onFilesChanged={refreshFiles}
          />
        </div>
      </div>

      <StatusBar
        activeTab={activeTab}
        saving={saving}
        shellStatus={shellStatus}
        executionStatus={executionStatus}
        projectName={project.name}
      />

      {quickOpen && <QuickOpen files={files} onClose={() => { setQuickOpen(false); editorInstance?.focus(); }}
        onOpen={file => { openTab(file); setQuickOpen(false); requestAnimationFrame(() => editorInstance?.focus()); }} />}

      {dialog?.type === 'newFile' && (
        <NewFileDialog parentPath={dialog.parentPath} isFolder={false}
          onConfirm={(p) => handleCreateFile(p, false)} onCancel={() => setDialog(null)} />
      )}
      {dialog?.type === 'newFolder' && (
        <NewFileDialog parentPath={dialog.parentPath} isFolder={true}
          onConfirm={(p) => handleCreateFile(p, true)} onCancel={() => setDialog(null)} />
      )}
      {dialog?.type === 'rename' && (
        <RenameDialog file={dialog.file}
          onConfirm={(newPath) => handleRename(dialog.file, newPath)} onCancel={() => setDialog(null)} />
      )}
      {dialog?.type === 'delete' && (
        <DeleteConfirmDialog file={dialog.file}
          onConfirm={() => handleDelete(dialog.file)} onCancel={() => setDialog(null)} />
      )}
    </div>
  );
}

// ── Small UI components ───────────────────────────────────────────────────────

function ActivityIcon({ title, active, onClick, children }: {
  title: string; active: boolean; onClick: () => void; children: React.ReactNode;
}) {
  return (
    <button
      title={title}
      onClick={onClick}
      className="flex items-center justify-center"
      style={{
        width: 48, height: 48,
        color: active ? '#ffffff' : '#858585',
        borderLeft: active ? '2px solid #ffffff' : '2px solid transparent',
        background: 'transparent',
      }}
      onMouseEnter={e => { if (!active) (e.currentTarget as HTMLElement).style.color = '#cccccc'; }}
      onMouseLeave={e => { if (!active) (e.currentTarget as HTMLElement).style.color = '#858585'; }}
    >
      {children}
    </button>
  );
}

function ToolbarBtn({ onClick, disabled = false, title, active = false, children }: {
  onClick: () => void; disabled?: boolean; title?: string; active?: boolean; children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      disabled={disabled}
      title={title}
      className="flex items-center justify-center rounded"
      style={{
        width: 24, height: 22,
        color: disabled ? '#555555' : (active ? '#ffffff' : '#cccccc'),
        background: active ? '#4f4f4f' : 'transparent',
        cursor: disabled ? 'not-allowed' : 'pointer',
      }}
      onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = '#4f4f4f'; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = active ? '#4f4f4f' : 'transparent'; }}
    >
      {children}
    </button>
  );
}

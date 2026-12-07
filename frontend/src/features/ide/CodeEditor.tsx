import Editor from '@monaco-editor/react';
import type { editor } from 'monaco-editor';
import { useEffect, useRef } from 'react';
import { getMonacoLanguage } from '../../utils/language';
import type { OpenTab } from './EditorTabs';

export interface Problem {
  fileId: string;
  path: string;
  line: number;
  column: number;
  message: string;
  severity: string;
}
export type Location = { fileId: string; line: number; column: number };
type Monaco = typeof import('monaco-editor');
function modelPath(tab: OpenTab) {
  return 'file:///cloudforge/' + encodeURIComponent(tab.file.projectId) + '/' + tab.file.path.split('/').map(encodeURIComponent).join('/');
}

interface Props {
  activeTab: OpenTab | null;
  tabs: OpenTab[];
  onChange: (content: string) => void;
  onEditor: (ed: editor.IStandaloneCodeEditor | null) => void;
  onProblems: (markers: Problem[]) => void;
  location: Location | null;
  wordWrap: boolean;
  minimap: boolean;
}

export default function CodeEditor({ activeTab, tabs, onChange, onEditor, onProblems, location, wordWrap, minimap }: Props) {
  const editorRef = useRef<editor.IStandaloneCodeEditor | null>(null);
  const monacoRef = useRef<Monaco | null>(null);
  const tabsRef = useRef(tabs);
  const revealRef = useRef(location);
  const owned = useRef(new Set<string>());

  function refreshProblems(monaco: Monaco) {
    const problems: Problem[] = [];
    for (const tab of tabsRef.current) {
      const resource = monaco.Uri.parse(modelPath(tab));
      for (const m of monaco.editor.getModelMarkers({ resource })) {
        if (m.severity === monaco.MarkerSeverity.Hint) continue;
        problems.push({ fileId: tab.file.id, path: tab.file.path, line: m.startLineNumber, column: m.startColumn,
          message: m.message, severity: m.severity === monaco.MarkerSeverity.Error ? 'Error' : m.severity === monaco.MarkerSeverity.Warning ? 'Warning' : 'Info' });
      }
    }
    onProblems(problems);
  }
  function reveal() {
    const ed = editorRef.current;
    const point = revealRef.current;
    const tab = tabsRef.current.find(t => t.file.id === point?.fileId);
    if (!ed || !tab || !point || ed.getModel()?.uri.path !== monacoRef.current?.Uri.parse(modelPath(tab)).path) return;
    const pos = { lineNumber: point.line, column: point.column };
    ed.setPosition(pos);
    ed.revealPositionInCenterIfOutsideViewport(pos);
    ed.focus();
    revealRef.current = null;
  }
  useEffect(() => {
    tabsRef.current = tabs;
    const monaco = monacoRef.current;
    if (!monaco) return;
    const paths = new Set(tabs.map(tab => monaco.Uri.parse(modelPath(tab)).toString()));
    for (const path of owned.current) {
      if (!paths.has(path)) {
        monaco.editor.getModel(monaco.Uri.parse(path))?.dispose();
        owned.current.delete(path);
      }
    }
  }, [tabs]);

  useEffect(() => {
    revealRef.current = location;
    reveal();
    // Model changes also deliver a pending navigation in onMount.
  }, [location]);

  useEffect(() => {
    const paths = owned.current;
    return () => {
      const monaco = monacoRef.current;
      if (monaco) for (const path of paths) monaco.editor.getModel(monaco.Uri.parse(path))?.dispose();
    };
  }, []);

  function mount(ed: editor.IStandaloneCodeEditor, monaco: Monaco) {
    editorRef.current = ed;
    onEditor(ed);
    monacoRef.current = monaco;
    function modelChanged() {
      const path = ed.getModel()?.uri.toString();
      if (path) owned.current.add(path);
      reveal();
    }
    modelChanged();
    const change = ed.onDidChangeModel(modelChanged);
    const markers = monaco.editor.onDidChangeMarkers(() => refreshProblems(monaco));
    refreshProblems(monaco);
    ed.onDidDispose(() => {
      change.dispose();
      markers.dispose();
      if (editorRef.current === ed) { editorRef.current = null; onEditor(null); }
    });
  }

  if (!activeTab) return <div className="h-full grid place-items-center text-xs text-neutral-400">Open a project file to edit it.</div>;
  return <Editor height="100%" path={modelPath(activeTab)} keepCurrentModel
    language={getMonacoLanguage(activeTab.file.name)} value={activeTab.editedContent} theme="vs-dark"
    onChange={value => onChange(value ?? '')} onMount={mount}
    options={{ fontSize: 14, fontFamily: 'Consolas, monospace', fontLigatures: true, minimap: { enabled: minimap, scale: 1 },
      scrollBeyondLastLine: false, wordWrap: wordWrap ? 'on' : 'off', tabSize: 2, insertSpaces: true, automaticLayout: true,
      padding: { top: 8 }, smoothScrolling: true, bracketPairColorization: { enabled: true } }} />;
}

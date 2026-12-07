import type { OpenTab } from './EditorTabs';
import { getFileLanguage } from '../../utils/language';

interface Props {
  activeTab: OpenTab | null;
  saving: boolean;
  shellStatus?: string;
  executionStatus?: string;
  projectName?: string;
  branch?: string;
}

/** VS Code status bar: blue strip, white text, items highlight on hover. */
export default function StatusBar({ activeTab, saving, shellStatus, executionStatus, branch = 'main' }: Props) {
  const language = activeTab ? getFileLanguage(activeTab.file.name) : null;
  const running = executionStatus === 'running';

  return (
    <footer className="flex items-center justify-between flex-shrink-0"
      style={{ height: 22, background: '#007acc', color: '#ffffff', fontSize: 12 }}>
      <div className="flex items-center h-full">
        <Item>
          <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor">
            <path d="M11.750 2.500a.750.750 0 100 1.500.750.750 0 000-1.500zm-2.250.750a2.250 2.250 0 113 2.122V6A2.500 2.500 0 019 8.500H7A1 1 0 006 9.500v1.128a2.251 2.251 0 11-1.500 0V5.372a2.250 2.250 0 111.500 0v1.836A2.492 2.492 0 017 7h2A1 1 0 0010 6V5.372A2.250 2.250 0 019.500 3.250zM4.250 12a.750.750 0 100 1.500.750.750 0 000-1.500zM3.500 3.250a.750.750 0 111.500 0 .750.750 0 01-1.500 0z"/>
          </svg>
          {branch}
        </Item>
        {running ? (
          <Item><span className="w-1.5 h-1.5 rounded-full bg-white animate-pulse" />Running</Item>
        ) : shellStatus === 'ready' ? (
          <Item>Shell connected</Item>
        ) : (
          <Item>Shell offline</Item>
        )}
      </div>

      <div className="flex items-center h-full">
        {saving && <Item>Saving…</Item>}
        {activeTab?.isDirty && !saving && <Item>Unsaved</Item>}
        {activeTab && <Item>Spaces: 2</Item>}
        {activeTab && <Item>UTF-8</Item>}
        {language && <Item>{language.label}</Item>}
      </div>
    </footer>
  );
}

function Item({ children }: { children: React.ReactNode }) {
  return <span className="h-full flex items-center gap-1 px-2 cursor-default hover:bg-[#ffffff1f]">{children}</span>;
}

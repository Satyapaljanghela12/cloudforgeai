import type { ProjectFile } from '../../types';
import { getFileIcon } from '../../utils/language';

export interface OpenTab {
  file: ProjectFile;
  isDirty: boolean;
  editedContent: string;
}

interface Props {
  tabs: OpenTab[];
  activeFileId: string | null;
  onTabSelect: (fileId: string) => void;
  onTabClose: (fileId: string) => void;
}

/** VS Code-style tab strip with breadcrumbs underneath. */
export default function EditorTabs({ tabs, activeFileId, onTabSelect, onTabClose }: Props) {
  const activeTab = tabs.find(t => t.file.id === activeFileId) ?? null;

  return (
    <div className="flex flex-col flex-shrink-0">
      {/* Tab strip */}
      <div className="flex items-stretch overflow-x-auto" style={{ background: '#252526', height: 35 }}>
        {tabs.map((tab) => {
          const isActive = tab.file.id === activeFileId;
          return (
            <div
              key={tab.file.id}
              title={tab.file.path}
              onClick={() => onTabSelect(tab.file.id)}
              className={`group relative flex items-center gap-1.5 flex-shrink-0 cursor-pointer ${isActive ? '' : 'hover:bg-[#2b2b2b]'}`}
              style={{
                padding: '0 6px 0 10px',
                minWidth: 100,
                maxWidth: 200,
                background: isActive ? '#1e1e1e' : '#2d2d2d',
                color: isActive ? '#ffffff' : '#969696',
                borderRight: '1px solid #252526',
              }}
            >
              {isActive && <span className="absolute left-0 right-0 top-0" style={{ height: 1, background: '#007acc' }} />}
              <span className="text-[13px] leading-none flex-shrink-0">{getFileIcon(tab.file.name, false)}</span>
              <span className="truncate flex-1 text-[13px]">{tab.file.name}</span>
              <button
                onClick={e => { e.stopPropagation(); onTabClose(tab.file.id); }}
                title={tab.isDirty ? 'Unsaved changes' : 'Close (Ctrl+F4)'}
                className={`w-5 h-5 flex-shrink-0 flex items-center justify-center rounded hover:bg-[#ffffff1f] ${
                  tab.isDirty || isActive ? '' : 'opacity-0 group-hover:opacity-100'}`}
                style={{ color: isActive ? '#ffffff' : '#969696' }}
              >
                {tab.isDirty ? (
                  <>
                    <span className="w-2 h-2 rounded-full bg-current group-hover:hidden" />
                    <CloseIcon className="hidden group-hover:block" />
                  </>
                ) : <CloseIcon />}
              </button>
            </div>
          );
        })}
      </div>

      {/* Breadcrumbs */}
      {activeTab && (
        <div className="flex items-center gap-0.5 px-4 flex-shrink-0 overflow-hidden"
          style={{ height: 22, background: '#1e1e1e', color: '#a9a9a9', fontSize: 12 }}>
          {activeTab.file.path.split('/').map((segment, i, arr) => (
            <span key={i} className="flex items-center gap-0.5">
              {i > 0 && (
                <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" style={{ opacity: 0.7 }}>
                  <path d="M10.072 8.024L5.715 12.380l-.618-.620L8.837 8.024l-3.740-3.737.618-.620z" />
                </svg>
              )}
              <span className="truncate" style={{ color: i === arr.length - 1 ? '#cccccc' : undefined }}>{segment}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 16 16" fill="currentColor">
      <path d="M8 8.707l3.646 3.647.708-.707L8.707 8l3.647-3.646-.707-.708L8 7.293 4.354 3.646l-.707.708L7.293 8l-3.646 3.646.707.708L8 8.707z" />
    </svg>
  );
}

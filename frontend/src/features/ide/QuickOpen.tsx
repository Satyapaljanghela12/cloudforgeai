import { useState } from 'react';
import type { ProjectFile } from '../../types';

export default function QuickOpen({ files, onOpen, onClose }: {
  files: ProjectFile[]; onOpen: (file: ProjectFile) => void; onClose: () => void;
}) {
  const [filter, setFilter] = useState('');
  const [index, setIndex] = useState(0);
  const matches = files.filter(f => !f.isDirectory && f.path.toLowerCase().includes(filter.trim().toLowerCase()));
  return <div className="ide-picker-overlay" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="ide-picker" role="dialog" aria-label="Go to file" aria-modal="true" onKeyDown={e => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowDown') setIndex(i => Math.min(i + 1, matches.length - 1));
      else if (e.key === 'ArrowUp') setIndex(i => Math.max(0, i - 1));
      else if (e.key === 'Enter' && matches[index]) onOpen(matches[index]);
      else if (e.key !== 'Tab') return;
      e.preventDefault();
      if (e.key.startsWith('Arrow')) requestAnimationFrame(() => document.querySelector('.ide-picker [aria-selected="true"]')?.scrollIntoView({block:'nearest'}));
    }}>
      <input autoFocus aria-label="Find a project file" role="combobox" aria-controls="ide-file-matches" aria-expanded="true"
        aria-activedescendant={matches[index] ? 'match-' + matches[index].id : undefined}
        placeholder="Search project files by name or path…" value={filter} onChange={e => { setFilter(e.target.value); setIndex(0); }} />
      <div id="ide-file-matches" role="listbox">{matches.map((file, i) =>
        <button key={file.id} id={'match-' + file.id} tabIndex={-1} role="option" aria-selected={i === index} onClick={() => onOpen(file)}>{file.path}</button>)}
        {!matches.length && <p>No matching files.</p>}
      </div>
    </div>
  </div>;
}

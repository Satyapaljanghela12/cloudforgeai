import { useState, useRef, useEffect } from 'react';
import type { FormEvent } from 'react';

interface Props {
  parentPath?: string;
  isFolder?: boolean;
  onConfirm: (name: string) => void;
  onCancel: () => void;
}

export default function NewFileDialog({ parentPath, isFolder = false, onConfirm, onCancel }: Props) {
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => { inputRef.current?.focus(); }, []);

  function handleSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    const fullPath = parentPath ? `${parentPath}/${trimmed}` : trimmed;
    onConfirm(fullPath);
  }

  return (
    <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4">
      <div className="bg-[#252526] border border-[#3c3c3c] rounded-lg w-full max-w-sm">
        <div className="px-5 py-4 border-b border-[#3c3c3c]">
          <h2 className="text-sm font-medium">
            {isFolder ? 'New folder' : 'New file'}
            {parentPath && <span className="text-[#858585]"> in {parentPath}</span>}
          </h2>
        </div>
        <form onSubmit={handleSubmit} className="px-5 py-4 space-y-4">
          <input
            ref={inputRef}
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={isFolder ? 'folder-name' : 'filename.ts'}
            className="w-full bg-[#3c3c3c] border border-[#3c3c3c] rounded px-3 py-2 text-sm text-white placeholder-[#8b8b8b] focus:outline-none focus:border-[#007fd4]"
          />
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onCancel}
              className="flex-1 border border-[#3c3c3c] text-[#cccccc] text-sm py-1.5 rounded hover:border-[#6b6b6b] transition-colors"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={!name.trim()}
              className="flex-1 bg-[#0e639c] hover:bg-[#1177bb] disabled:bg-[#0e639c80] disabled:cursor-not-allowed text-white text-sm py-1.5 rounded transition-colors"
            >
              Create
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

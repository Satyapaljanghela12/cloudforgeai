/**
 * Reference copy of the original (unfixed) `MessageBubble` and `ToolIcon` from
 * `frontend/src/features/ide/AIPanel.tsx`, kept verbatim for preservation tests.
 * Do not change this file when fixing `MessageBubble`.
 */
import { useState } from 'react';
import type { ChatMessage } from '../types/ai';

export function LegacyMessageBubble({ message }: { message: ChatMessage }) {
  const [expanded, setExpanded] = useState<Set<number>>(new Set());

  if (message.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] bg-[#0e639c] rounded-lg px-3 py-2 text-xs text-white whitespace-pre-wrap">
          {message.content}
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1.5">
      {/* Tool call indicators */}
      {message.toolCalls && message.toolCalls.length > 0 && (
        <div className="space-y-1">
          {message.toolCalls.map((tc, i) => (
            <div key={i} className="text-xs">
              <button
                onClick={() => setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(i)) next.delete(i);
                  else next.add(i);
                  return next;
                })}
                className="flex items-center gap-1.5 text-[#858585] hover:text-[#cccccc] transition-colors"
              >
                <ToolIcon name={tc.name} />
                <span className="font-mono">{tc.name}</span>
                {tc.args.path && (
                  <span className="text-[#6b6b6b]">{tc.args.path}</span>
                )}
                {tc.result ? (
                  <span className="text-[#89d185]">✓</span>
                ) : (
                  <span className="text-[#cca700] animate-pulse">…</span>
                )}
              </button>
              {expanded.has(i) && tc.result && (
                <div className="mt-1 ml-5 bg-[#1e1e1e] border border-[#3c3c3c] rounded px-2 py-1.5 font-mono text-[#bbbbbb] text-xs max-h-32 overflow-y-auto whitespace-pre-wrap">
                  {tc.result.length > 500 ? tc.result.slice(0, 500) + '…' : tc.result}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Assistant text */}
      {(message.content || message.streaming) && (
        <div className="text-xs text-[#cccccc] whitespace-pre-wrap leading-relaxed">
          {message.content}
          {message.streaming && (
            <span className="inline-block w-1.5 h-3 bg-[#007acc] animate-pulse ml-0.5 align-middle" />
          )}
        </div>
      )}
    </div>
  );
}

function ToolIcon({ name }: { name: string }) {
  if (name === 'read_file') return <span>📖</span>;
  if (name === 'write_file') return <span>✏️</span>;
  if (name === 'create_file') return <span>📄</span>;
  if (name === 'delete_file') return <span>🗑️</span>;
  if (name === 'list_files') return <span>📁</span>;
  return <span>⚙️</span>;
}

import { useEffect, useRef, useState } from 'react';

export interface MenuCommand {
  label: string;
  run: () => void;
  shortcut?: string;
  disabled?: boolean;
}
export type Menus = Record<string, MenuCommand[]>;

export default function MenuBar({ menus }: { menus: Menus }) {
  const [open, setOpen] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const triggers = useRef(new Map<string, HTMLButtonElement>());
  const names = Object.keys(menus);
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')?.focus();
    const outside = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen('');
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  return <div ref={root} className="ide-menu-bar" aria-label="Editor commands"
    onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(''); }}
    onKeyDown={e => {
      if (!open) return;
      if (e.key === 'Escape') { setOpen(''); triggers.current.get(open)?.focus(); }
      else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        setOpen(names[(names.indexOf(open) + (e.key === 'ArrowRight' ? 1 : -1) + names.length) % names.length]);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role=menuitem]:not(:disabled)'));
        const i = items.indexOf(document.activeElement as HTMLButtonElement);
        const dest = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
        items[dest]?.focus();
      } else return;
      e.stopPropagation(); e.preventDefault();
    }}>
    {names.map(name => <div className="ide-menu-group" key={name}>
      <button ref={el => { if (el) triggers.current.set(name, el); else triggers.current.delete(name); }}
        aria-haspopup="menu" aria-expanded={open === name}
        onKeyDown={e => { if (!open && e.key === 'ArrowDown') { e.preventDefault(); setOpen(name); } }}
        onClick={() => setOpen(open === name ? '' : name)}
        onMouseEnter={() => { if (open && open !== name) setOpen(name); }}>{name}</button>
      {open === name && <div className="ide-menu-list" role="menu" aria-label={name}>
        {menus[name].map(command => <button key={command.label} role="menuitem" disabled={command.disabled}
          onClick={() => { setOpen(''); triggers.current.get(name)?.focus(); command.run(); }}>
          <span>{command.label}</span>{command.shortcut && <kbd>{command.shortcut}</kbd>}
        </button>)}
      </div>}
    </div>)}
  </div>;
}

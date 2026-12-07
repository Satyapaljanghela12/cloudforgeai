import { useEffect, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../features/auth/AuthContext';
import { githubService } from '../services/githubService';

/**
 * Vercel-style layout: fixed left sidebar + main area.
 *
 * Two sidebar modes:
 *  - account (dashboard): Projects, Settings
 *  - project (a project page): Overview, Deployments, Logs, Settings, plus "Open IDE"
 *
 * The sidebar footer shows the signed-in user, with the GitHub avatar when connected.
 */

export type ProjectSection = 'overview' | 'deployments' | 'logs' | 'domains' | 'settings';

interface Props {
  children: React.ReactNode;
  /** Set on project pages to switch the sidebar into project mode. */
  project?: {
    id: string;
    name: string;
    section: ProjectSection;
    onSection: (s: ProjectSection) => void;
  };
  /** Optional right-aligned header content (e.g. Deploy button). */
  headerRight?: React.ReactNode;
  title?: React.ReactNode;
}

export default function AppShell({ children, project, headerRight, title }: Props) {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const [avatar, setAvatar] = useState<string | null>(null);
  const [login, setLogin] = useState<string | null>(null);

  useEffect(() => {
    githubService.getStatus().then(s => { setAvatar(s.avatarUrl); setLogin(s.login); }).catch(() => {});
  }, []);

  async function handleLogout() {
    await logout();
    navigate('/');
  }

  const projectItems: Array<{ id: ProjectSection; label: string; icon: React.ReactNode }> = [
    { id: 'overview', label: 'Overview', icon: <IconOverview /> },
    { id: 'deployments', label: 'Deployments', icon: <IconDeploy /> },
    { id: 'logs', label: 'Logs', icon: <IconLogs /> },
    { id: 'domains', label: 'Custom domains', icon: <IconDomains /> },
    { id: 'settings', label: 'Settings', icon: <IconSettings /> },
  ];

  return (
    <div className="min-h-screen bg-black text-white flex">
      {/* Sidebar */}
      <aside className="w-60 flex-shrink-0 border-r border-neutral-800 flex flex-col h-screen sticky top-0">
        <Link to="/dashboard" className="h-14 px-4 flex items-center gap-2 border-b border-neutral-800 font-semibold">
          <span className="w-6 h-6 rounded bg-white text-black flex items-center justify-center text-xs font-bold">C1</span>
          <span className="truncate">{project ? project.name : 'CloudOne'}</span>
        </Link>

        <nav className="flex-1 overflow-y-auto p-2 space-y-0.5 text-sm">
          {project ? (
            <>
              {projectItems.map(item => (
                <button key={item.id} onClick={() => project.onSection(item.id)}
                  aria-current={project.section === item.id ? 'page' : undefined}
                  className={`w-full flex items-center gap-3 px-3 py-2 rounded-md text-left ${
                    project.section === item.id ? 'bg-neutral-900 text-white' : 'text-neutral-400 hover:text-white hover:bg-neutral-950'}`}>
                  {item.icon}{item.label}
                </button>
              ))}
              <div className="pt-3 mt-3 border-t border-neutral-800 space-y-0.5">
                <Link to={`/projects/${project.id}`} className="flex items-center gap-3 px-3 py-2 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-950">
                  <IconCode />Open IDE
                </Link>
                <Link to="/dashboard" className="flex items-center gap-3 px-3 py-2 rounded-md text-neutral-400 hover:text-white hover:bg-neutral-950">
                  <IconBack />All Projects
                </Link>
              </div>
            </>
          ) : (
            <>
              <SideLink to="/dashboard" icon={<IconProjects />} label="Projects" />
              <SideLink to="/vm" icon={<IconServer />} label="VM Health" />
              <SideLink to="/settings" icon={<IconSettings />} label="Settings" />
            </>
          )}
        </nav>

        {/* User */}
        <div className="border-t border-neutral-800 p-3 flex items-center gap-2">
          {avatar
            ? <img src={avatar} alt="" className="w-7 h-7 rounded-full flex-shrink-0" />
            : <span className="w-7 h-7 rounded-full bg-neutral-800 flex items-center justify-center text-xs flex-shrink-0">{user?.name?.[0]?.toUpperCase() ?? '?'}</span>}
          <div className="min-w-0 flex-1">
            <p className="text-sm truncate">{login ?? user?.name}</p>
            {login && <p className="text-xs text-neutral-500 truncate">{user?.name}</p>}
          </div>
          <button onClick={handleLogout} title="Sign out" className="text-neutral-500 hover:text-white p-1"><IconLogout /></button>
        </div>
      </aside>

      {/* Main */}
      <div className="flex-1 min-w-0 flex flex-col">
        {(title || headerRight) && (
          <header className="h-14 border-b border-neutral-800 px-6 flex items-center justify-between flex-shrink-0">
            <div className="text-sm font-medium min-w-0 truncate">{title}</div>
            <div className="flex items-center gap-2">{headerRight}</div>
          </header>
        )}
        <div className="flex-1 min-w-0">{children}</div>
      </div>
    </div>
  );
}

function SideLink({ to, icon, label }: { to: string; icon: React.ReactNode; label: string }) {
  return (
    <NavLink to={to} end
      className={({ isActive }) => `flex items-center gap-3 px-3 py-2 rounded-md ${isActive ? 'bg-neutral-900 text-white' : 'text-neutral-400 hover:text-white hover:bg-neutral-950'}`}>
      {icon}{label}
    </NavLink>
  );
}

// ── Icons (16px, stroke) ──────────────────────────────────────────────────────

const svg = (d: React.ReactNode) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className="flex-shrink-0">{d}</svg>
);
function IconProjects() { return svg(<><rect x="3" y="3" width="7" height="7" rx="1" /><rect x="14" y="3" width="7" height="7" rx="1" /><rect x="3" y="14" width="7" height="7" rx="1" /><rect x="14" y="14" width="7" height="7" rx="1" /></>); }
function IconOverview() { return svg(<><path d="M3 12l9-9 9 9" /><path d="M5 10v10h14V10" /></>); }
function IconDeploy() { return svg(<><path d="M12 2l9 5v10l-9 5-9-5V7z" /><path d="M12 22V12M3 7l9 5 9-5" /></>); }
function IconLogs() { return svg(<><path d="M4 6h16M4 12h16M4 18h10" /></>); }
function IconDomains() { return svg(<><circle cx="12" cy="12" r="9" /><ellipse cx="12" cy="12" rx="4" ry="9" /><path d="M3 12h18" /></>); }
function IconSettings() { return svg(<><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" /></>); }
function IconCode() { return svg(<><path d="M16 18l6-6-6-6M8 6l-6 6 6 6" /></>); }
function IconBack() { return svg(<><path d="M19 12H5M12 19l-7-7 7-7" /></>); }
function IconServer() { return svg(<><rect x="3" y="4" width="18" height="7" rx="1" /><rect x="3" y="13" width="18" height="7" rx="1" /><path d="M7 7.5h.01M7 16.5h.01" /></>); }
function IconLogout() { return svg(<><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9" /></>); }

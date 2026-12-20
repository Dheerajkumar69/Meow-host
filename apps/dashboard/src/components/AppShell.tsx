import { useEffect, useState, type ReactNode } from 'react';
import { NavLink, Link } from 'react-router-dom';
import {
  Activity,
  Boxes,
  Clock,
  Cpu,
  Database,
  FolderKanban,
  Gauge,
  Globe,
  LayoutDashboard,
  LogOut,
  Menu,
  Moon,
  Network,
  Rocket,
  Settings,
  Sun,
  X,
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { useTheme } from '../context/ThemeContext';
import { useWs } from '../context/WsContext';
import { SidebarVitals } from './SidebarVitals';

const WS_LABELS: Record<string, string> = {
  connected: 'Live',
  connecting: 'Connecting',
  reconnecting: 'Reconnecting',
  disconnected: 'Offline',
  unauthorized: 'Signed out',
};

export function AppShell({ children }: { children: ReactNode }) {
  const { user, platformName, can, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { connectionState } = useWs();
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen]);

  const closeDrawer = () => setDrawerOpen(false);

  const showOperations = can('domains:read') || can('settings:read') || can('runtimes:read');

  return (
    <div className="shell">
      <div
        className={`drawer-backdrop${drawerOpen ? ' open' : ''}`}
        onClick={closeDrawer}
        aria-hidden="true"
      />
      <aside
        className={`sidebar${drawerOpen ? ' open' : ''}`}
        aria-label="Main navigation"
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Link to="/" className="sidebar-brand" onClick={closeDrawer}>
            <span className="sidebar-brand-mark" aria-hidden="true">
              <Rocket size={15} strokeWidth={2.2} />
            </span>
            <span>{platformName}</span>
          </Link>
          <button
            type="button"
            className="btn btn-ghost btn-icon btn-sm mobile-menu-btn"
            aria-label="Close navigation menu"
            onClick={closeDrawer}
          >
            <X size={16} />
          </button>
        </div>

        <nav className="sidebar-nav">
          <div className="sidebar-section">
            <NavLink to="/" end className="nav-link" onClick={closeDrawer}>
              <LayoutDashboard size={16} aria-hidden="true" />
              Overview
            </NavLink>
            <NavLink to="/projects" className="nav-link" onClick={closeDrawer}>
              <FolderKanban size={16} aria-hidden="true" />
              Projects
            </NavLink>
            <NavLink to="/apps" className="nav-link" onClick={closeDrawer}>
              <Boxes size={16} aria-hidden="true" />
              Applications
            </NavLink>
            <NavLink to="/deployments" className="nav-link" onClick={closeDrawer}>
              <Rocket size={16} aria-hidden="true" />
              Deployments
            </NavLink>
          </div>

          {showOperations && (
            <div className="sidebar-section">
              <span className="sidebar-section-label">Operations</span>
              {can('domains:read') && (
                <NavLink to="/domains" className="nav-link" onClick={closeDrawer}>
                  <Globe size={16} aria-hidden="true" />
                  Domains & TLS
                </NavLink>
              )}
              {can('settings:read') && (
                <NavLink to="/ingress" className="nav-link" onClick={closeDrawer}>
                  <Network size={16} aria-hidden="true" />
                  Ingress
                </NavLink>
              )}
              {can('runtimes:read') && (
                <NavLink to="/runtimes" className="nav-link" onClick={closeDrawer}>
                  <Cpu size={16} aria-hidden="true" />
                  Runtimes
                </NavLink>
              )}
              {can('apps:read') && (
                <NavLink to="/services" className="nav-link" onClick={closeDrawer}>
                  <Database size={16} aria-hidden="true" />
                  Services
                </NavLink>
              )}
              {can('jobs:read') && (
                <NavLink to="/jobs" className="nav-link" onClick={closeDrawer}>
                  <Clock size={16} aria-hidden="true" />
                  Jobs
                </NavLink>
              )}
              {can('apps:read') && (
                <NavLink to="/metrics" className="nav-link" onClick={closeDrawer}>
                  <Gauge size={16} aria-hidden="true" />
                  Metrics
                </NavLink>
              )}
            </div>
          )}

          <div className="sidebar-section">
            <span className="sidebar-section-label">System</span>
            {(can('audit:read') || can('logs:read')) && (
              <NavLink to="/activity" className="nav-link" onClick={closeDrawer}>
                <Activity size={16} aria-hidden="true" />
                Activity
              </NavLink>
            )}
            <NavLink to="/settings" className="nav-link" onClick={closeDrawer}>
              <Settings size={16} aria-hidden="true" />
              Settings
            </NavLink>
          </div>
        </nav>

        <div className="sidebar-footer">
          {can('apps:read') && <SidebarVitals onNavigate={closeDrawer} />}
          <span className="sidebar-footer-note">No-sudo, user-space runtime</span>
        </div>
      </aside>

      <div className="main-column">
        <header className="topbar">
          <div className="topbar-left">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm mobile-menu-btn"
              aria-label="Open navigation menu"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen(true)}
            >
              <Menu size={18} />
            </button>
            <span
              className="ws-indicator"
              title={`Real-time stream: ${WS_LABELS[connectionState] ?? connectionState}`}
            >
              <span className={`ws-dot ${connectionState}`} aria-hidden="true" />
              <span>{WS_LABELS[connectionState] ?? connectionState}</span>
            </span>
          </div>

          <div className="topbar-right">
            <button
              type="button"
              className="btn btn-ghost btn-icon btn-sm"
              aria-label={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
              onClick={toggleTheme}
            >
              {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
            </button>

            {user && (
              <div className="user-chip">
                <span className="user-name-text truncate">{user.displayName}</span>
                <span className="user-role">{user.role.replace('_', ' ')}</span>
              </div>
            )}

            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void logout()}
            >
              <LogOut size={14} aria-hidden="true" />
              <span>Sign out</span>
            </button>
          </div>
        </header>

        <main id="main-content" className="content">
          {children}
        </main>
      </div>
    </div>
  );
}

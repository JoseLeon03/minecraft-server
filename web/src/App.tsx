import { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  CalendarClock,
  LayoutDashboard,
  LogOut,
  Package,
  RefreshCw,
  Server,
  ShieldAlert,
  Terminal,
  Wrench,
} from 'lucide-react';
import { apiFetch, ApiError } from './api';
import type { DashboardData } from './types';
import { LoginView } from './components/LoginView';
import { ToastStack, type ToastItem } from './components/Toast';
import { DashboardView } from './views/DashboardView';
import { ConsoleView } from './views/ConsoleView';
import { BackupsView } from './views/BackupsView';
import { CoreVersionsView } from './views/CoreVersionsView';
import { PluginsView } from './views/PluginsView';
import { SchedulerView } from './views/SchedulerView';

type TabKey = 'dashboard' | 'console' | 'backups' | 'core' | 'plugins' | 'scheduler';

const TAB_TITLES: Record<TabKey, string> = {
  dashboard: 'Dashboard en vivo',
  console: 'Consola y diagnostico de logs',
  backups: 'Backups y restauracion',
  core: 'Versiones del nucleo (Purpur / Paper)',
  plugins: 'Plugins y compatibilidad cross-play',
  scheduler: 'Actualizacion automatica e incidentes',
};

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [dryRunHint, setDryRunHint] = useState(false);
  const [tab, setTab] = useState<TabKey>('dashboard');
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const notify = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev, { id, kind, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5200);
  }, []);

  const loadDashboard = useCallback(async () => {
    setLoadingDash(true);
    try {
      const data = await apiFetch<DashboardData>('/dashboard');
      setDashboard(data);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUsername(null);
      } else {
        notify('err', err instanceof Error ? err.message : 'Error cargando dashboard');
      }
    } finally {
      setLoadingDash(false);
    }
  }, [notify]);

  useEffect(() => {
    apiFetch<{ authenticated: boolean; username?: string; dryRun?: boolean }>('/auth/me')
      .then((res) => {
        setDryRunHint(Boolean(res.dryRun));
        if (res.authenticated && res.username) {
          setUsername(res.username);
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true));
  }, []);

  useEffect(() => {
    if (!username) return;
    loadDashboard();
    const timer = setInterval(loadDashboard, 10_000);
    return () => clearInterval(timer);
  }, [username, loadDashboard]);

  const handleLogout = async () => {
    await apiFetch('/auth/logout', { method: 'POST' }).catch(() => {});
    setUsername(null);
    setDashboard(null);
  };

  if (!authChecked) {
    return (
      <div className="login-page">
        <div className="muted">Cargando CraftOps Panel...</div>
      </div>
    );
  }

  if (!username) {
    return <LoginView dryRun={dryRunHint} onSuccess={(user) => setUsername(user)} />;
  }

  const activeState = dashboard?.service.activeState ?? 'unknown';
  const critCount = dashboard?.diagnostics.filter((d) => d.severity === 'critical').length ?? 0;
  const unresolvedCount = dashboard?.counts.unresolvedIncidents ?? 0;

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand">
          <div className="brand-icon">
            <Server size={18} />
          </div>
          <div>
            <div className="brand-title">CraftOps Panel</div>
            <div className="brand-sub">Java + Bedrock · systemd</div>
          </div>
        </div>

        <nav className="nav-list">
          <button className={`nav-btn ${tab === 'dashboard' ? 'active' : ''}`} onClick={() => setTab('dashboard')}>
            <span className="nav-btn-left"><LayoutDashboard size={16} /> Dashboard</span>
          </button>
          <button className={`nav-btn ${tab === 'console' ? 'active' : ''}`} onClick={() => setTab('console')}>
            <span className="nav-btn-left"><Terminal size={16} /> Consola y logs</span>
            {critCount > 0 && <span className="nav-badge">{critCount}</span>}
          </button>
          <button className={`nav-btn ${tab === 'backups' ? 'active' : ''}`} onClick={() => setTab('backups')}>
            <span className="nav-btn-left"><Archive size={16} /> Backups</span>
            {dashboard && <span className="nav-badge warn">{dashboard.counts.backups}</span>}
          </button>
          <button className={`nav-btn ${tab === 'core' ? 'active' : ''}`} onClick={() => setTab('core')}>
            <span className="nav-btn-left"><Wrench size={16} /> Nucleo</span>
          </button>
          <button className={`nav-btn ${tab === 'plugins' ? 'active' : ''}`} onClick={() => setTab('plugins')}>
            <span className="nav-btn-left"><Package size={16} /> Plugins</span>
            {(dashboard?.failedJarFiles.length ?? 0) > 0 && (
              <span className="nav-badge">{dashboard?.failedJarFiles.length}</span>
            )}
          </button>
          <button className={`nav-btn ${tab === 'scheduler' ? 'active' : ''}`} onClick={() => setTab('scheduler')}>
            <span className="nav-btn-left"><CalendarClock size={16} /> Auto-Update</span>
            {unresolvedCount > 0 && <span className="nav-badge">{unresolvedCount}</span>}
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="flex-between">
            <span>Unidad</span>
            <span className="mono">{dashboard?.service.serviceName ?? 'minecraft.service'}</span>
          </div>
          <div className="flex-between">
            <span>Sesion</span>
            <span style={{ color: 'var(--text)' }}>{username}</span>
          </div>
          <button className="btn btn-sm" onClick={handleLogout} style={{ width: '100%' }}>
            <LogOut size={13} /> Cerrar sesion
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <h1 className="topbar-title" style={{ margin: 0 }}>{TAB_TITLES[tab]}</h1>
            {dashboard?.dryRun && (
              <span className="badge badge-warn">
                <ShieldAlert size={12} /> DRY-RUN
              </span>
            )}
          </div>
          <div className="topbar-right">
            <span
              className={`badge ${
                activeState === 'active'
                  ? 'badge-ok'
                  : activeState === 'failed'
                    ? 'badge-err'
                    : 'badge-muted'
              }`}
            >
              <span className="pulse-dot" />
              {activeState === 'active' ? 'Activo' : activeState === 'inactive' ? 'Detenido' : activeState}
            </span>
            <button className="btn btn-sm" onClick={loadDashboard} disabled={loadingDash}>
              <RefreshCw size={13} /> Actualizar
            </button>
          </div>
        </header>

        <main className="content">
          {tab === 'dashboard' && (
            <DashboardView
              data={dashboard}
              onRefresh={loadDashboard}
              onNavigate={(t) => setTab(t)}
              notify={notify}
            />
          )}
          {tab === 'console' && <ConsoleView notify={notify} onRefreshDash={loadDashboard} />}
          {tab === 'backups' && <BackupsView notify={notify} onRefreshDash={loadDashboard} />}
          {tab === 'core' && (
            <CoreVersionsView
              dryRun={Boolean(dashboard?.dryRun)}
              notify={notify}
              onRefreshDash={loadDashboard}
            />
          )}
          {tab === 'plugins' && (
            <PluginsView
              dryRun={Boolean(dashboard?.dryRun)}
              notify={notify}
              onRefreshDash={loadDashboard}
            />
          )}
          {tab === 'scheduler' && (
            <SchedulerView
              dryRun={Boolean(dashboard?.dryRun)}
              notify={notify}
              onRefreshDash={loadDashboard}
            />
          )}
        </main>
      </div>

      <ToastStack
        items={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))}
      />
    </div>
  );
}

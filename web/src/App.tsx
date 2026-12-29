import { useCallback, useEffect, useState } from 'react';
import {
  Archive,
  Globe,
  LayoutDashboard,
  LogOut,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Users,
} from 'lucide-react';
import { apiFetch, ApiError } from './api';
import type { DashboardData } from './types';
import { LoginView } from './components/LoginView';
import { ToastStack, type ToastItem } from './components/Toast';
import { DashboardView } from './views/DashboardView';
import { UpdatesView } from './views/UpdatesView';
import { WorldView } from './views/WorldView';
import { PlayersView } from './views/PlayersView';
import { BackupsLogsView } from './views/BackupsLogsView';

type TabKey = 'summary' | 'updates' | 'world' | 'players' | 'backups';

const TAB_TITLES: Record<TabKey, string> = {
  summary: 'Resumen del servidor',
  updates: 'Actualizaciones',
  world: 'Mundo y semilla',
  players: 'Jugadores (Java + Bedrock)',
  backups: 'Backups / Logs',
};

export default function App() {
  const [authChecked, setAuthChecked] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [dryRunHint, setDryRunHint] = useState(false);
  const [tab, setTab] = useState<TabKey>('summary');
  const [backupsSubSection, setBackupsSubSection] = useState<'backups' | 'logs' | 'audit'>('backups');
  const [dashboard, setDashboard] = useState<DashboardData | null>(null);
  const [loadingDash, setLoadingDash] = useState(false);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const notify = useCallback((kind: ToastItem['kind'], message: string) => {
    const id = Date.now() + Math.floor(Math.random() * 1000);
    setToasts((prev) => [...prev, { id, kind, message }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5500);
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
        notify('err', err instanceof Error ? err.message : 'Error cargando resumen');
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

  const openLogsSection = () => {
    setBackupsSubSection('logs');
    setTab('backups');
  };

  const openBackupsSection = () => {
    setBackupsSubSection('backups');
    setTab('backups');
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

  const isDryRun = dashboard?.dryRun ?? dryRunHint;
  const activeState = dashboard?.service.activeState ?? 'unknown';
  const critCount = dashboard?.diagnostics.filter((d) => d.severity === 'critical').length ?? 0;

  const statusLabel =
    activeState === 'active'
      ? 'Online'
      : activeState === 'activating' || activeState === 'deactivating'
        ? 'Reiniciando'
        : activeState === 'inactive'
          ? 'Offline'
          : activeState === 'failed'
            ? 'Error'
            : activeState;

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
          <button
            className={`nav-btn ${tab === 'summary' ? 'active' : ''}`}
            onClick={() => setTab('summary')}
          >
            <span className="nav-btn-left"><LayoutDashboard size={16} /> Resumen</span>
          </button>

          <button
            className={`nav-btn ${tab === 'updates' ? 'active' : ''}`}
            onClick={() => setTab('updates')}
          >
            <span className="nav-btn-left"><RefreshCw size={16} /> Actualizaciones</span>
          </button>

          <button
            className={`nav-btn ${tab === 'world' ? 'active' : ''}`}
            onClick={() => setTab('world')}
          >
            <span className="nav-btn-left"><Globe size={16} /> Mundo</span>
          </button>

          <button
            className={`nav-btn ${tab === 'players' ? 'active' : ''}`}
            onClick={() => setTab('players')}
          >
            <span className="nav-btn-left"><Users size={16} /> Jugadores</span>
          </button>

          <button
            className={`nav-btn ${tab === 'backups' ? 'active' : ''}`}
            onClick={openBackupsSection}
          >
            <span className="nav-btn-left"><Archive size={16} /> Backups / Logs</span>
            {critCount > 0 ? (
              <span className="nav-badge">{critCount}</span>
            ) : dashboard ? (
              <span className="nav-badge warn">{dashboard.counts.backups}</span>
            ) : null}
          </button>
        </nav>

        <div className="sidebar-footer">
          <div className="flex-between">
            <span>Servicio</span>
            <span className="mono">{dashboard?.service.serviceName ?? 'minecraft.service'}</span>
          </div>
          <div className="flex-between">
            <span>Sesión</span>
            <span style={{ color: 'var(--text)' }}>{username}</span>
          </div>
          <button className="btn btn-sm" onClick={handleLogout} style={{ width: '100%' }}>
            <LogOut size={13} /> Cerrar sesión
          </button>
        </div>
      </aside>

      <div className="main-area">
        <header className="topbar">
          <div className="topbar-left">
            <h1 className="topbar-title" style={{ margin: 0 }}>{TAB_TITLES[tab]}</h1>
            {isDryRun ? (
              <span className="badge badge-warn">
                <ShieldAlert size={12} /> SIMULACIÓN (DRY-RUN)
              </span>
            ) : (
              <span className="badge badge-ok">
                <ShieldCheck size={12} /> PRODUCCIÓN (servidor real)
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
                    : activeState === 'activating' || activeState === 'deactivating'
                      ? 'badge-warn'
                      : 'badge-muted'
              }`}
            >
              <span className="pulse-dot" />
              {statusLabel}
            </span>
            <button className="btn btn-sm" onClick={loadDashboard} disabled={loadingDash}>
              <RefreshCw size={13} /> Refrescar
            </button>
          </div>
        </header>

        <main className="content">
          {tab === 'summary' && (
            <DashboardView
              data={dashboard}
              onRefresh={loadDashboard}
              onNavigate={(target) => {
                if (target === 'console') openLogsSection();
                else if (target === 'backups') openBackupsSection();
                else if (target === 'core' || target === 'plugins' || target === 'scheduler') setTab('updates');
              }}
              notify={notify}
            />
          )}
          {tab === 'updates' && (
            <UpdatesView
              dryRun={isDryRun}
              notify={notify}
              onRefreshDash={loadDashboard}
              onOpenLogs={openLogsSection}
              onOpenBackups={openBackupsSection}
            />
          )}
          {tab === 'world' && (
            <WorldView
              notify={notify}
              onRefreshDash={loadDashboard}
              onOpenLogs={openLogsSection}
              onOpenBackups={openBackupsSection}
            />
          )}
          {tab === 'players' && (
            <PlayersView
              notify={notify}
              onOpenLogs={openLogsSection}
              onOpenBackups={openBackupsSection}
            />
          )}
          {tab === 'backups' && (
            <BackupsLogsView
              notify={notify}
              onRefreshDash={loadDashboard}
              initialSection={backupsSubSection}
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

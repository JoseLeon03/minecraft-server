import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  RefreshCw,
  ShieldAlert,
} from 'lucide-react';
import { apiFetch, extractAlert, formatDateShort } from '../api';
import type {
  ErrorAlertPayload,
  UnifiedUpdateItem,
  UpdateStatusSnapshot,
} from '../types';
import { AlertBanner } from '../components/AlertBanner';
import { ConfirmModal } from '../components/ConfirmModal';

interface CheckResponse {
  ok: true;
  checkedAt: string;
  dryRun: boolean;
  core: UnifiedUpdateItem;
  plugins: UnifiedUpdateItem[];
  items: UnifiedUpdateItem[];
  warnings: string[];
}

interface Props {
  dryRun: boolean;
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
  onOpenLogs: () => void;
  onOpenBackups: () => void;
}

const STATUS_BADGE: Record<
  UnifiedUpdateItem['status'],
  { label: string; cls: string }
> = {
  'up-to-date': { label: 'Al día', cls: 'badge-ok' },
  'update-available': { label: 'Actualización disponible', cls: 'badge-info' },
  incompatible: { label: 'Incompatible / Revisar', cls: 'badge-warn' },
  updating: { label: 'En progreso', cls: 'badge-info' },
  error: { label: 'Error', cls: 'badge-err' },
};

export function UpdatesView({
  dryRun,
  notify,
  onRefreshDash,
  onOpenLogs,
  onOpenBackups,
}: Props) {
  const [items, setItems] = useState<UnifiedUpdateItem[]>([]);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [status, setStatus] = useState<UpdateStatusSnapshot | null>(null);
  const [selected, setSelected] = useState<UnifiedUpdateItem | null>(null);
  const [alert, setAlert] = useState<ErrorAlertPayload | null>(null);
  const [simulateFail, setSimulateFail] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch<{ ok: true } & UpdateStatusSnapshot>('/updates/status');
      setStatus(res);
    } catch {
      // non-fatal background poll
    }
  }, []);

  const checkUpdates = useCallback(async () => {
    setChecking(true);
    setAlert(null);
    try {
      const res = await apiFetch<CheckResponse>('/updates/check');
      setItems(res.items);
      setCheckedAt(res.checkedAt);
      setWarnings(res.warnings ?? []);
      const pending = res.items.filter((i) => i.hasUpdate).length;
      notify(
        pending > 0 ? 'warn' : 'ok',
        pending > 0
          ? `Se encontraron ${pending} actualización(es) disponible(s).`
          : 'Todo está al día.',
      );
    } catch (err) {
      setAlert(extractAlert(err, 'No se pudieron comprobar las actualizaciones'));
    } finally {
      setChecking(false);
      loadStatus();
    }
  }, [notify, loadStatus]);

  useEffect(() => {
    checkUpdates();
  }, [checkUpdates]);

  // Poll live step progress while an update is running
  useEffect(() => {
    if (!applying && !status?.isUpdating) return;
    const timer = setInterval(loadStatus, 1000);
    return () => clearInterval(timer);
  }, [applying, status?.isUpdating, loadStatus]);

  const handleConfirmApply = async () => {
    if (!selected) return;
    const targetItem = selected;
    setSelected(null);
    setApplying(true);
    setAlert(null);

    try {
      const res = await apiFetch<{
        ok: true;
        message: string;
        backupDir: string;
        steps: UpdateStatusSnapshot['steps'];
      }>('/updates/apply', {
        method: 'POST',
        body: JSON.stringify({
          target: targetItem.target,
          name: targetItem.name,
          version: targetItem.latestVersion ?? undefined,
          confirm: true,
          simulateFailure: dryRun && simulateFail,
        }),
      });
      notify('ok', res.message);
      await loadStatus();
      await checkUpdates();
      onRefreshDash();
    } catch (err) {
      setAlert(extractAlert(err, `No se pudo actualizar ${targetItem.name}`));
      await loadStatus();
    } finally {
      setApplying(false);
    }
  };

  const displaySteps = status?.steps ?? [
    { step: 1, label: 'Creando backup', status: 'pending', detail: 'En espera' },
    { step: 2, label: 'Descargando y validando .jar', status: 'pending', detail: 'En espera' },
    { step: 3, label: 'Instalando', status: 'pending', detail: 'En espera' },
    { step: 4, label: 'Reiniciando y verificando', status: 'pending', detail: 'En espera' },
  ];

  const isBusy = applying || Boolean(status?.isUpdating);

  return (
    <div className="stack">
      <div className="hero-card">
        <div className="stack-sm">
          <div className="card-title" style={{ fontSize: 18 }}>
            <RefreshCw size={18} color="#38bdf8" /> Centro de actualizaciones (Núcleo + Plugins)
          </div>
          <div className="dim">
            Última revisión: <strong style={{ color: 'var(--text)' }}>{checkedAt ? formatDateShort(checkedAt) : 'Nunca'}</strong>
            {' · '}Cada actualización crea un respaldo automático en <span className="mono">BACKUP_DIR/updates/</span> y revierte si el servidor no inicia bien.
          </div>
        </div>

        <button
          className="btn btn-primary"
          style={{ padding: '11px 20px', fontSize: 14 }}
          onClick={checkUpdates}
          disabled={checking || isBusy}
        >
          <RefreshCw size={16} className={checking ? 'spin' : undefined} />
          {checking ? 'Buscando...' : 'Buscar actualizaciones'}
        </button>
      </div>

      <AlertBanner
        alert={alert}
        onDismiss={() => setAlert(null)}
        onRetry={checkUpdates}
        onOpenLogs={onOpenLogs}
        onOpenBackups={onOpenBackups}
      />

      {warnings.map((w, i) => (
        <div key={i} className="banner banner-warn" style={{ fontSize: 12.5 }}>
          <div className="flex-row">
            <ShieldAlert size={15} />
            <span>{w}</span>
          </div>
        </div>
      ))}

      {/* 4-step progress tracker */}
      <div className="card stack">
        <div className="flex-between">
          <div>
            <div className="card-title">Progreso de actualización paso a paso</div>
            <div className="card-sub">
              1. Creando backup → 2. Descargando → 3. Instalando → 4. Reiniciando y verificando
            </div>
          </div>
          {status?.outcome && status.outcome !== 'idle' && (
            <span
              className={`badge ${
                status.outcome === 'success'
                  ? 'badge-ok'
                  : status.outcome === 'running'
                    ? 'badge-info'
                    : 'badge-err'
              }`}
            >
              {status.outcome === 'success'
                ? 'Al día / Completado'
                : status.outcome === 'running'
                  ? 'En progreso'
                  : status.outcome === 'rolled_back'
                    ? 'Revertido automáticamente'
                    : 'Error'}
            </span>
          )}
        </div>

        <div className="grid-4">
          {displaySteps.map((st) => (
            <div key={st.step} className={`step-row ${st.status}`} style={{ flexDirection: 'column', gap: 6 }}>
              <div className="flex-between" style={{ width: '100%' }}>
                <div className="flex-row" style={{ gap: 8 }}>
                  <div className="step-num">{st.step}</div>
                  <strong style={{ fontSize: 12.5 }}>{st.label}</strong>
                </div>
              </div>
              <div className="dim" style={{ fontSize: 11.5 }}>{st.detail}</div>
            </div>
          ))}
        </div>

        {dryRun && (
          <label className="flex-row dim" style={{ fontSize: 12, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={simulateFail}
              onChange={(e) => setSimulateFail(e.target.checked)}
            />
            En modo SIMULACIÓN: forzar un fallo al verificar arranque para comprobar el rollback automático y la alerta explicativa.
          </label>
        )}
      </div>

      {/* Unified component table */}
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-title">Componentes instalados ({items.length})</div>
            <div className="card-sub">
              Pulsa <strong>Actualizar</strong> en cualquier fila para abrir la confirmación guiada en 3 puntos.
            </div>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Nombre</th>
                <th>Versión actual → Versión nueva</th>
                <th>Estado</th>
                <th style={{ textAlign: 'right' }}>Acción</th>
              </tr>
            </thead>
            <tbody>
              {items.length === 0 && !checking && (
                <tr>
                  <td colSpan={4} className="dim" style={{ padding: 20 }}>
                    Pulsa "Buscar actualizaciones" para analizar tu núcleo Purpur/Paper y plugins.
                  </td>
                </tr>
              )}
              {items.map((item) => {
                const effStatus: UnifiedUpdateItem['status'] =
                  isBusy && status?.activeTarget === `${item.target}:${item.name}`
                    ? 'updating'
                    : item.status;
                const badge = STATUS_BADGE[effStatus];

                return (
                  <tr key={`${item.target}-${item.fileName}`}>
                    <td>
                      <div className="flex-row" style={{ gap: 6 }}>
                        <strong>{item.name}</strong>
                        <span className="badge badge-muted">
                          {item.target === 'core' ? 'Núcleo' : 'Plugin'}
                        </span>
                        {item.isCriticalCrossplay && item.target === 'plugin' && (
                          <span className="badge badge-info">Cross-Play</span>
                        )}
                      </div>
                      <div className="dim mono">{item.fileName} · fuente: {item.source}</div>
                      {item.compatibilityWarning && (
                        <div className="flex-row" style={{ color: '#fbbf24', fontSize: 12, marginTop: 4 }}>
                          <AlertTriangle size={13} /> {item.compatibilityWarning}
                        </div>
                      )}
                    </td>

                    <td className="mono">
                      <span>{item.currentVersion}</span>
                      <span className="dim"> → </span>
                      <strong style={{ color: item.hasUpdate ? '#38bdf8' : 'var(--text-muted)' }}>
                        {item.latestVersion ?? 'Sin datos'}
                      </strong>
                    </td>

                    <td>
                      <span className={`badge ${badge.cls}`}>{badge.label}</span>
                    </td>

                    <td style={{ textAlign: 'right' }}>
                      {item.hasUpdate || (dryRun && item.latestVersion) ? (
                        <button
                          className={`btn btn-sm ${item.compatibilityWarning ? 'btn-warn' : 'btn-primary'}`}
                          disabled={isBusy}
                          onClick={() => setSelected(item)}
                        >
                          <Download size={13} />
                          {item.compatibilityWarning ? 'Revisar y actualizar' : 'Actualizar'}
                        </button>
                      ) : (
                        <span className="badge badge-ok">
                          <CheckCircle2 size={12} /> Al día
                        </span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 3-point confirmation modal */}
      <ConfirmModal
        open={selected !== null}
        title={selected ? `Confirmar actualización de ${selected.name}` : ''}
        description={
          selected
            ? `1) Se instalará la versión ${selected.latestVersion ?? 'más reciente'} (actual: ${selected.currentVersion}).\n\n2) Se creará un respaldo automático previo en BACKUP_DIR/updates/ antes de tocar ningún archivo.\n\n3) El servidor minecraft.service se detendrá y reiniciará automáticamente para aplicar el cambio (si falla, se revertirá al respaldo).${selected.compatibilityWarning ? `\n\n⚠ Aviso: ${selected.compatibilityWarning}` : ''}`
            : ''
        }
        confirmLabel="Confirmar y actualizar"
        loading={applying}
        danger={Boolean(selected?.compatibilityWarning)}
        onConfirm={handleConfirmApply}
        onCancel={() => setSelected(null)}
      />
    </div>
  );
}

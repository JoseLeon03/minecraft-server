import { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  Play,
  Save,
  ShieldCheck,
  Unlock,
} from 'lucide-react';
import { apiFetch, formatDateShort } from '../api';
import type { AuditLogEntry, IncidentEntry, SchedulerState } from '../types';

interface SchedulerResponse {
  scheduler: SchedulerState;
  inWindowNow: boolean;
  incidents: IncidentEntry[];
  auditLog: AuditLogEntry[];
  dryRun: boolean;
}

interface Props {
  dryRun: boolean;
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
}

const MODES: Array<{ value: SchedulerState['mode']; label: string; desc: string }> = [
  { value: 'manual', label: 'Manual', desc: 'Nunca aplica cambios sin intervencion directa.' },
  { value: 'notify-only', label: 'Solo notificar', desc: 'Comprueba y registra novedades sin tocar archivos.' },
  { value: 'auto-plugins', label: 'Auto-update plugins', desc: 'Actualiza plugins compatibles con backup previo.' },
  { value: 'auto-core', label: 'Auto-update nucleo', desc: 'Actualiza Purpur/Paper con flujo de 5 pasos y rollback.' },
  { value: 'auto-all', label: 'Auto-update completo', desc: 'Aplica plugins y nucleo dentro de la ventana segura.' },
];

export function SchedulerView({ notify, onRefreshDash }: Props) {
  const [data, setData] = useState<SchedulerResponse | null>(null);
  const [form, setForm] = useState<SchedulerState | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastCheckMsg, setLastCheckMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<SchedulerResponse>('/scheduler');
      setData(res);
      setForm(res.scheduler);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error cargando scheduler');
    }
  }, [notify]);

  useEffect(() => {
    load();
  }, [load]);

  const handleSave = async () => {
    if (!form) return;
    setSaving(true);
    try {
      await apiFetch('/scheduler', {
        method: 'PUT',
        body: JSON.stringify(form),
      });
      notify('ok', 'Politicas del scheduler guardadas.');
      await load();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error guardando scheduler');
    } finally {
      setSaving(false);
    }
  };

  const handleDryRunCheck = async () => {
    setRunning(true);
    try {
      const res = await apiFetch<{ summary: { actionTaken: string; playersOnline: number | null; pluginUpdatesAvailable: unknown[]; coreUpdateAvailable: unknown } }>(
        '/scheduler/run',
        { method: 'POST', body: JSON.stringify({ dryRun: true }) },
      );
      setLastCheckMsg(
        `Resultado dry-run: ${res.summary.actionTaken} · Jugadores: ${res.summary.playersOnline ?? '?'} · Plugins con update: ${res.summary.pluginUpdatesAvailable.length}`,
      );
      notify('ok', 'Verificacion dry-run ejecutada.');
      await load();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error ejecutando verificacion');
    } finally {
      setRunning(false);
    }
  };

  const handleUnlock = async () => {
    try {
      await apiFetch('/scheduler', { method: 'PUT', body: JSON.stringify({ lockedOut: false }) });
      notify('ok', 'Contador de reintentos reiniciado y scheduler desbloqueado.');
      await load();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error desbloqueando scheduler');
    }
  };

  const handleResolveIncident = async (id: string) => {
    try {
      await apiFetch(`/incidents/${encodeURIComponent(id)}/resolve`, { method: 'POST' });
      notify('ok', 'Incidente marcado como resuelto.');
      await load();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error actualizando incidente');
    }
  };

  if (!data || !form) return <div className="card muted">Cargando configuracion de auto-update...</div>;

  return (
    <div className="stack">
      {form.lockedOut && (
        <div className="banner banner-err">
          <div className="flex-row">
            <AlertTriangle size={16} />
            <span>
              <strong>Scheduler pausado por seguridad</strong>: alcanzo el limite de reintentos ({form.retryCount}/{form.maxRetries}).
            </span>
          </div>
          <button className="btn btn-warn btn-sm" onClick={handleUnlock}>
            <Unlock size={13} /> Reiniciar contador y desbloquear
          </button>
        </div>
      )}

      {lastCheckMsg && (
        <div className="banner banner-info">
          <span>{lastCheckMsg}</span>
        </div>
      )}

      <div className="grid-2">
        <div className="card stack">
          <div className="flex-between">
            <div className="card-title"><CalendarClock size={16} color="#38bdf8" /> Politica de actualizacion automatica</div>
            <span className={`badge ${data.inWindowNow ? 'badge-ok' : 'badge-muted'}`}>
              {data.inWindowNow ? 'En ventana activa' : 'Fuera de ventana'}
            </span>
          </div>

          <div className="stack-sm">
            <label className="dim">Modo operativo</label>
            <select
              className="select"
              value={form.mode}
              onChange={(e) => setForm({ ...form, mode: e.target.value as SchedulerState['mode'] })}
            >
              {MODES.map((m) => (
                <option key={m.value} value={m.value}>{m.label} — {m.desc}</option>
              ))}
            </select>
          </div>

          <div className="grid-2">
            <div className="stack-sm">
              <label className="dim">Inicio ventana (HH:MM)</label>
              <input
                className="input mono"
                type="time"
                value={form.windowStart}
                onChange={(e) => setForm({ ...form, windowStart: e.target.value })}
              />
            </div>
            <div className="stack-sm">
              <label className="dim">Fin ventana (HH:MM)</label>
              <input
                className="input mono"
                type="time"
                value={form.windowEnd}
                onChange={(e) => setForm({ ...form, windowEnd: e.target.value })}
              />
            </div>
          </div>

          <div className="grid-2">
            <div className="stack-sm">
              <label className="dim">Zona horaria</label>
              <input
                className="input mono"
                value={form.timezone}
                onChange={(e) => setForm({ ...form, timezone: e.target.value })}
              />
            </div>
            <div className="stack-sm">
              <label className="dim">Max reintentos antes de bloqueo</label>
              <input
                className="input mono"
                type="number"
                min={0}
                max={10}
                value={form.maxRetries}
                onChange={(e) => setForm({ ...form, maxRetries: Number(e.target.value) })}
              />
            </div>
          </div>

          <label className="flex-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.requireEmptyServer}
              onChange={(e) => setForm({ ...form, requireEmptyServer: e.target.checked })}
            />
            <span>Exigir 0 jugadores conectados antes de reiniciar o actualizar</span>
          </label>

          <label className="flex-row" style={{ cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={form.backupScheduleEnabled}
              onChange={(e) => setForm({ ...form, backupScheduleEnabled: e.target.checked })}
            />
            <span>
              Backup automatico programado cada{' '}
              <input
                className="input mono"
                type="number"
                min={1}
                max={168}
                style={{ width: 64, padding: '3px 6px' }}
                value={form.backupIntervalHours}
                onChange={(e) => setForm({ ...form, backupIntervalHours: Number(e.target.value) })}
              />{' '}
              hora(s)
            </span>
          </label>

          <div className="flex-row" style={{ justifyContent: 'flex-end', paddingTop: 6 }}>
            <button className="btn" onClick={handleDryRunCheck} disabled={running}>
              <Play size={14} /> {running ? 'Comprobando...' : 'Probar ahora (dry-run)'}
            </button>
            <button className="btn btn-primary" onClick={handleSave} disabled={saving}>
              <Save size={14} /> {saving ? 'Guardando...' : 'Guardar politicas'}
            </button>
          </div>
        </div>

        <div className="card stack">
          <div className="card-title"><ShieldCheck size={16} color="#34d399" /> Guardarrailes obligatorios activos</div>
          <div className="stack-sm">
            <div className="banner banner-ok" style={{ fontSize: 12.5 }}>
              <span>1. <strong>Backup previo automatico</strong> obligatorio antes de tocar nucleo o plugins.</span>
            </div>
            <div className="banner banner-ok" style={{ fontSize: 12.5 }}>
              <span>2. <strong>Dry-run y validacion ZIP/JAR/SHA-256</strong> antes de cualquier swap.</span>
            </div>
            <div className="banner banner-ok" style={{ fontSize: 12.5 }}>
              <span>3. <strong>Limite de reintentos ({form.retryCount}/{form.maxRetries})</strong> para evitar bucles de reinicio.</span>
            </div>
            <div className="banner banner-ok" style={{ fontSize: 12.5 }}>
              <span>4. <strong>Rollback automatico</strong> si falla "Done" o se deshabilita Geyser/Floodgate, limpiando <span className="mono">*.jar.failed</span> huerfanos.</span>
            </div>
          </div>
          <div className="dim" style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <div>Ultima comprobacion: <span className="mono">{formatDateShort(data.scheduler.lastCheckAt)}</span></div>
            <div>Ultimo resultado: {data.scheduler.lastResult ?? '—'}</div>
          </div>
        </div>
      </div>

      {/* Incidents */}
      <div className="card">
        <div className="card-header">
          <div className="card-title">Registro de incidentes ({data.incidents.length})</div>
        </div>
        {data.incidents.length === 0 ? (
          <div className="dim">Sin incidentes registrados.</div>
        ) : (
          <div className="stack-sm">
            {data.incidents.map((inc) => (
              <div
                key={inc.id}
                className={`banner ${inc.resolved ? 'banner-info' : inc.severity === 'critical' ? 'banner-err' : 'banner-warn'}`}
                style={{ alignItems: 'center' }}
              >
                <div className="stack-sm" style={{ gap: 2 }}>
                  <div className="flex-row">
                    <strong>{inc.title}</strong>
                    <span className="badge badge-muted">{inc.category}</span>
                    <span className="dim">{formatDateShort(inc.timestamp)}</span>
                  </div>
                  <div style={{ fontSize: 12.5 }}>{inc.detail}</div>
                  <div className="dim">Accion: {inc.actionTaken}</div>
                </div>
                {!inc.resolved ? (
                  <button className="btn btn-sm" onClick={() => handleResolveIncident(inc.id)}>
                    <CheckCircle2 size={13} /> Marcar resuelto
                  </button>
                ) : (
                  <span className="badge badge-ok">Resuelto</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Audit log */}
      <div className="card">
        <div className="card-header">
          <div className="card-title">Auditoria reciente</div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Actor</th>
                <th>Accion</th>
                <th>Destino</th>
                <th>Resultado</th>
                <th>Detalle</th>
              </tr>
            </thead>
            <tbody>
              {data.auditLog.slice(0, 20).map((a) => (
                <tr key={a.id}>
                  <td className="dim">{formatDateShort(a.timestamp)}</td>
                  <td className="mono">{a.actor}</td>
                  <td className="mono">{a.action}</td>
                  <td className="mono dim">{a.target}</td>
                  <td>
                    <span className={`badge ${a.result === 'ok' || a.result === 'dry_run' ? 'badge-ok' : a.result === 'blocked' ? 'badge-warn' : 'badge-err'}`}>
                      {a.result}
                    </span>
                  </td>
                  <td className="dim">{a.detail ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

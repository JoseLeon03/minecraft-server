import { useCallback, useEffect, useState } from 'react';
import { Archive, History, RefreshCw, Terminal } from 'lucide-react';
import { apiFetch, formatDateShort } from '../api';
import type { AuditLogEntry, IncidentEntry } from '../types';
import { BackupsView } from './BackupsView';
import { ConsoleView } from './ConsoleView';

interface Props {
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
  initialSection?: 'backups' | 'logs' | 'audit';
}

export function BackupsLogsView({ notify, onRefreshDash, initialSection = 'backups' }: Props) {
  const [section, setSection] = useState<'backups' | 'logs' | 'audit'>(initialSection);
  const [auditLog, setAuditLog] = useState<AuditLogEntry[]>([]);
  const [incidents, setIncidents] = useState<IncidentEntry[]>([]);
  const [loadingAudit, setLoadingAudit] = useState(false);

  useEffect(() => {
    setSection(initialSection);
  }, [initialSection]);

  const loadAudit = useCallback(async () => {
    setLoadingAudit(true);
    try {
      const res = await apiFetch<{ ok: true; auditLog: AuditLogEntry[]; incidents: IncidentEntry[] }>('/audit');
      setAuditLog(res.auditLog);
      setIncidents(res.incidents);
    } catch {
      // handled silently
    } finally {
      setLoadingAudit(false);
    }
  }, []);

  useEffect(() => {
    if (section === 'audit') loadAudit();
  }, [section, loadAudit]);

  return (
    <div className="stack">
      <div className="flex-row">
        <button
          className={`filter-chip ${section === 'backups' ? 'active' : ''}`}
          onClick={() => setSection('backups')}
        >
          <span className="flex-row" style={{ gap: 6 }}><Archive size={13} /> Respaldos</span>
        </button>
        <button
          className={`filter-chip ${section === 'logs' ? 'active' : ''}`}
          onClick={() => setSection('logs')}
        >
          <span className="flex-row" style={{ gap: 6 }}><Terminal size={13} /> Logs en vivo (SSE)</span>
        </button>
        <button
          className={`filter-chip ${section === 'audit' ? 'active' : ''}`}
          onClick={() => setSection('audit')}
        >
          <span className="flex-row" style={{ gap: 6 }}><History size={13} /> Historial / Auditoría</span>
        </button>
      </div>

      {section === 'backups' && (
        <BackupsView notify={notify} onRefreshDash={onRefreshDash} />
      )}

      {section === 'logs' && (
        <ConsoleView notify={notify} onRefreshDash={onRefreshDash} />
      )}

      {section === 'audit' && (
        <div className="stack">
          <div className="card">
            <div className="card-header">
              <div>
                <div className="card-title">Incidentes y rollbacks ({incidents.length})</div>
                <div className="card-sub">Registro visible de fallos recuperados automáticamente y avisos críticos.</div>
              </div>
              <button className="btn btn-sm" onClick={loadAudit} disabled={loadingAudit}>
                <RefreshCw size={13} /> Actualizar
              </button>
            </div>
            {incidents.length === 0 ? (
              <div className="dim">No hay incidentes registrados.</div>
            ) : (
              <div className="stack-sm">
                {incidents.map((inc) => (
                  <div
                    key={inc.id}
                    className={`banner ${inc.resolved ? 'banner-info' : inc.severity === 'critical' ? 'banner-err' : 'banner-warn'}`}
                    style={{ flexDirection: 'column', gap: 3 }}
                  >
                    <div className="flex-between" style={{ width: '100%' }}>
                      <strong>{inc.title}</strong>
                      <span className="dim">{formatDateShort(inc.timestamp)}</span>
                    </div>
                    <div style={{ fontSize: 12.5 }}>{inc.detail}</div>
                    <div className="dim">Acción tomada: {inc.actionTaken}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <div className="card-header">
              <div className="card-title">Historial de acciones del panel ({auditLog.length})</div>
            </div>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Fecha</th>
                    <th>Usuario</th>
                    <th>Acción</th>
                    <th>Objetivo</th>
                    <th>Resultado</th>
                    <th>Detalle</th>
                  </tr>
                </thead>
                <tbody>
                  {auditLog.length === 0 ? (
                    <tr><td colSpan={6} className="dim">Aún no hay eventos registrados.</td></tr>
                  ) : (
                    auditLog.map((a) => (
                      <tr key={a.id}>
                        <td className="dim">{formatDateShort(a.timestamp)}</td>
                        <td className="mono">{a.actor}</td>
                        <td className="mono">{a.action}</td>
                        <td className="mono dim">{a.target}</td>
                        <td>
                          <span
                            className={`badge ${
                              a.result === 'ok' || a.result === 'dry_run'
                                ? 'badge-ok'
                                : a.result === 'blocked'
                                  ? 'badge-warn'
                                  : 'badge-err'
                            }`}
                          >
                            {a.result === 'ok'
                              ? 'OK'
                              : a.result === 'dry_run'
                                ? 'Simulación'
                                : a.result === 'blocked'
                                  ? 'Revertido / Bloqueado'
                                  : 'Error'}
                          </span>
                        </td>
                        <td className="dim">{a.detail ?? '—'}</td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

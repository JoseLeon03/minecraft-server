import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  RefreshCw,
  Search,
  Shield,
  ShieldOff,
  UserCheck,
  UserPlus,
  Users,
  UserX,
} from 'lucide-react';
import { apiFetch, extractAlert } from '../api';
import type { ErrorAlertPayload, PlayerRecord, PlayersOverview } from '../types';
import { AlertBanner } from '../components/AlertBanner';

type ActionKey =
  | 'op'
  | 'deop'
  | 'kick'
  | 'ban'
  | 'pardon'
  | 'whitelist-add'
  | 'whitelist-remove';

interface Props {
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onOpenLogs: () => void;
  onOpenBackups: () => void;
}

export function PlayersView({ notify, onOpenLogs, onOpenBackups }: Props) {
  const [data, setData] = useState<PlayersOverview | null>(null);
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [newAction, setNewAction] = useState<ActionKey>('whitelist-add');
  const [reason, setReason] = useState('');
  const [loading, setLoading] = useState(false);
  const [busyTarget, setBusyTarget] = useState<string | null>(null);
  const [alert, setAlert] = useState<ErrorAlertPayload | null>(null);

  const loadPlayers = useCallback(async () => {
    setLoading(true);
    setAlert(null);
    try {
      const res = await apiFetch<PlayersOverview>('/players');
      setData(res);
    } catch (err) {
      setAlert(extractAlert(err, 'No se pudo cargar la lista de jugadores'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadPlayers();
  }, [loadPlayers]);

  const runAction = async (action: ActionKey, target: string, actionReason?: string) => {
    setBusyTarget(`${target}:${action}`);
    setAlert(null);
    try {
      const res = await apiFetch<{ ok: true; message: string }>('/players/action', {
        method: 'POST',
        body: JSON.stringify({ action, target, reason: actionReason }),
      });
      notify('ok', res.message);
      await loadPlayers();
    } catch (err) {
      setAlert(extractAlert(err, `No se pudo ejecutar "${action}" sobre ${target}`));
    } finally {
      setBusyTarget(null);
    }
  };

  const handleAddSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim()) return;
    await runAction(newAction, newName.trim(), reason.trim() || undefined);
    setNewName('');
    setReason('');
  };

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (data?.players ?? []).filter((p: PlayerRecord) => {
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.platform.toLowerCase().includes(q) ||
        (p.uuid ?? '').toLowerCase().includes(q)
      );
    });
  }, [data, search]);

  return (
    <div className="stack">
      <AlertBanner
        alert={alert}
        onDismiss={() => setAlert(null)}
        onRetry={loadPlayers}
        onOpenLogs={onOpenLogs}
        onOpenBackups={onOpenBackups}
      />

      {data?.warning && (
        <div className="banner banner-warn" style={{ fontSize: 12.5 }}>
          <span>{data.warning}</span>
        </div>
      )}

      {/* KPIs */}
      <div className="grid-4">
        <div className="card">
          <div className="stat-label"><Users size={14} color="#34d399" /> Total conocidos</div>
          <div className="stat-value">{data?.counts.total ?? 0}</div>
          <div className="stat-foot">
            Java: {data?.counts.java ?? 0} · Bedrock: {data?.counts.bedrock ?? 0}
          </div>
        </div>
        <div className="card">
          <div className="stat-label"><Shield size={14} color="#fbbf24" /> Operadores (OP)</div>
          <div className="stat-value">{data?.counts.ops ?? 0}</div>
          <div className="stat-foot">Desde ops.json</div>
        </div>
        <div className="card">
          <div className="stat-label"><UserCheck size={14} color="#38bdf8" /> Whitelist</div>
          <div className="stat-value">{data?.counts.whitelisted ?? 0}</div>
          <div className="stat-foot">{data?.whitelistEnabled ? 'Activada' : 'Desactivada'}</div>
        </div>
        <div className="card">
          <div className="stat-label"><Ban size={14} color="#fb7185" /> Baneados</div>
          <div className="stat-value">{data?.counts.banned ?? 0}</div>
          <div className="stat-foot">
            RCON: {data?.rconEnabled ? 'Activo (en vivo)' : 'Inactivo (modo JSON)'}
          </div>
        </div>
      </div>

      {/* Add / Quick Action Form */}
      <form className="card stack" onSubmit={handleAddSubmit}>
        <div className="card-title"><UserPlus size={16} color="#34d399" /> Añadir o gestionar jugador (Java y Bedrock / Floodgate)</div>
        <div className="flex-row">
          <input
            className="input mono"
            style={{ minWidth: 210, flex: 1 }}
            placeholder="Java: SteveJava | Bedrock: .JoseBedrock"
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            required
          />
          <select
            className="select"
            value={newAction}
            onChange={(e) => setNewAction(e.target.value as ActionKey)}
          >
            <option value="whitelist-add">Añadir a Whitelist</option>
            <option value="op">Dar OP</option>
            <option value="deop">Quitar OP</option>
            <option value="kick">Expulsar (requiere RCON)</option>
            <option value="ban">Banear</option>
            <option value="pardon">Desbanear</option>
            <option value="whitelist-remove">Quitar de Whitelist</option>
          </select>
          <input
            className="input"
            style={{ minWidth: 180 }}
            placeholder="Motivo opcional (kick/ban)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <button className="btn btn-primary" type="submit" disabled={busyTarget !== null}>
            Aplicar acción
          </button>
        </div>
        <div className="dim">
          Las cuentas de Bedrock que entran por Floodgate llevan punto inicial (por ejemplo <span className="mono">.JoseBedrock</span>). Todos los cambios sobre archivos JSON crean un respaldo previo automático.
        </div>
      </form>

      {/* Players Table */}
      <div className="card">
        <div className="card-header">
          <div className="card-title">Lista de jugadores ({filtered.length})</div>
          <div className="flex-row">
            <div style={{ position: 'relative' }}>
              <Search size={14} color="#64748b" style={{ position: 'absolute', left: 10, top: 9 }} />
              <input
                className="input"
                style={{ paddingLeft: 30, width: 220 }}
                placeholder="Buscar jugador..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <button className="btn btn-sm" onClick={loadPlayers} disabled={loading}>
              <RefreshCw size={13} /> Actualizar
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Jugador</th>
                <th>Plataforma</th>
                <th>Estado</th>
                <th style={{ textAlign: 'right' }}>Acciones rápidas</th>
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={4} className="dim">No hay jugadores que coincidan con la búsqueda.</td>
                </tr>
              ) : (
                filtered.map((p) => (
                  <tr key={p.name}>
                    <td>
                      <div className="flex-row" style={{ gap: 7 }}>
                        <strong className="mono">{p.name}</strong>
                        {p.online && <span className="badge badge-ok">Online</span>}
                      </div>
                      {p.uuid && <div className="dim mono" style={{ fontSize: 11 }}>{p.uuid}</div>}
                    </td>
                    <td>
                      <span className={`badge ${p.platform === 'Bedrock' ? 'badge-info' : 'badge-muted'}`}>
                        {p.platform}
                      </span>
                    </td>
                    <td>
                      <div className="flex-row" style={{ gap: 5 }}>
                        {p.isOp && <span className="badge badge-warn">OP</span>}
                        {p.isWhitelisted && <span className="badge badge-ok">Whitelist</span>}
                        {p.isBanned && <span className="badge badge-err">Baneado</span>}
                        {!p.isOp && !p.isWhitelisted && !p.isBanned && (
                          <span className="dim">Jugador estándar</span>
                        )}
                      </div>
                    </td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="flex-row" style={{ justifyContent: 'flex-end', gap: 5 }}>
                        <button
                          className="btn btn-sm"
                          disabled={busyTarget !== null}
                          onClick={() => runAction(p.isOp ? 'deop' : 'op', p.name)}
                        >
                          {p.isOp ? <ShieldOff size={12} /> : <Shield size={12} />}
                          {p.isOp ? 'Quitar OP' : 'Dar OP'}
                        </button>
                        <button
                          className="btn btn-sm"
                          disabled={busyTarget !== null}
                          onClick={() =>
                            runAction(p.isWhitelisted ? 'whitelist-remove' : 'whitelist-add', p.name)
                          }
                        >
                          <UserCheck size={12} /> Whitelist
                        </button>
                        <button
                          className="btn btn-warn btn-sm"
                          disabled={busyTarget !== null}
                          onClick={() => runAction('kick', p.name, 'Expulsado desde panel')}
                        >
                          <UserX size={12} /> Expulsar
                        </button>
                        <button
                          className={`btn btn-sm ${p.isBanned ? 'btn-primary' : 'btn-danger'}`}
                          disabled={busyTarget !== null}
                          onClick={() => runAction(p.isBanned ? 'pardon' : 'ban', p.name)}
                        >
                          <Ban size={12} /> {p.isBanned ? 'Desbanear' : 'Banear'}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

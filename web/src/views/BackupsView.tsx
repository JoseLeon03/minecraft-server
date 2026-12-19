import { useCallback, useEffect, useState } from 'react';
import { Archive, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from 'lucide-react';
import { apiFetch, formatBytes, formatDateShort } from '../api';
import type { BackupMetadata } from '../types';
import { ConfirmModal } from '../components/ConfirmModal';

interface Props {
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
}

export function BackupsView({ notify, onRefreshDash }: Props) {
  const [backups, setBackups] = useState<BackupMetadata[]>([]);
  const [backupsDir, setBackupsDir] = useState('');
  const [note, setNote] = useState('');
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [busyFile, setBusyFile] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState<BackupMetadata | null>(null);
  const [confirmRestore, setConfirmRestore] = useState<BackupMetadata | null>(null);

  const loadBackups = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ backups: BackupMetadata[]; backupsDir: string }>('/backups');
      setBackups(res.backups);
      setBackupsDir(res.backupsDir);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error listando backups');
    } finally {
      setLoading(false);
    }
  }, [notify]);

  useEffect(() => {
    loadBackups();
  }, [loadBackups]);

  const handleCreate = async () => {
    setCreating(true);
    try {
      const res = await apiFetch<{ backup: BackupMetadata }>('/backups', {
        method: 'POST',
        body: JSON.stringify({ note: note.trim() || undefined }),
      });
      notify('ok', `Snapshot creado: ${res.backup.fileName}`);
      setNote('');
      await loadBackups();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error creando backup');
    } finally {
      setCreating(false);
    }
  };

  const handleDelete = async () => {
    if (!confirmDelete) return;
    setBusyFile(true);
    try {
      await apiFetch(`/backups/${encodeURIComponent(confirmDelete.fileName)}`, { method: 'DELETE' });
      notify('ok', `Backup eliminado: ${confirmDelete.fileName}`);
      setConfirmDelete(null);
      await loadBackups();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error eliminando backup');
    } finally {
      setBusyFile(false);
    }
  };

  const handleRestore = async () => {
    if (!confirmRestore) return;
    setBusyFile(true);
    try {
      const res = await apiFetch<{ message: string }>(
        `/backups/${encodeURIComponent(confirmRestore.fileName)}/restore`,
        { method: 'POST', body: JSON.stringify({ createPreRestoreSnapshot: true, restartAfter: true }) },
      );
      notify('ok', res.message);
      setConfirmRestore(null);
      await loadBackups();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error restaurando backup');
    } finally {
      setBusyFile(false);
    }
  };

  return (
    <div className="stack">
      <div className="card stack">
        <div className="flex-between">
          <div>
            <div className="card-title"><Archive size={16} color="#34d399" /> Crear snapshot completo</div>
            <div className="card-sub">
              Incluye <span className="mono">world*</span>, <span className="mono">DIM-1</span>,{' '}
              <span className="mono">DIM1</span>, <span className="mono">config/</span>,{' '}
              <span className="mono">plugins/</span>, <span className="mono">server.properties</span> y{' '}
              <span className="mono">paper.jar</span> en <span className="mono">{backupsDir || '/root/backups'}</span>.
            </div>
          </div>
          <button className="btn btn-sm" onClick={loadBackups} disabled={loading}>
            <RefreshCw size={13} /> Actualizar
          </button>
        </div>

        <div className="flex-row">
          <input
            className="input"
            style={{ flex: 1, minWidth: 220 }}
            placeholder="Nota opcional (ej. antes de probar Geyser 2.13)..."
            value={note}
            onChange={(e) => setNote(e.target.value)}
          />
          <button className="btn btn-primary" onClick={handleCreate} disabled={creating}>
            <Plus size={15} /> {creating ? 'Empaquetando...' : 'Crear backup ahora'}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div className="card-title">Snapshots disponibles ({backups.length})</div>
          <span className="badge badge-ok"><ShieldCheck size={12} /> Validacion anti Zip-Slip</span>
        </div>

        {backups.length === 0 ? (
          <div className="dim" style={{ padding: '16px 0' }}>
            Aun no hay snapshots en {backupsDir || '/root/backups'}. Crea uno manual arriba o activa backups programados en Auto-Update.
          </div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Archivo</th>
                  <th>Tipo</th>
                  <th>Fecha</th>
                  <th>Tamano</th>
                  <th>Nucleo</th>
                  <th>SHA-256</th>
                  <th style={{ textAlign: 'right' }}>Acciones</th>
                </tr>
              </thead>
              <tbody>
                {backups.map((b) => (
                  <tr key={b.fileName}>
                    <td>
                      <div className="mono" style={{ fontWeight: 600 }}>{b.fileName}</div>
                      <div className="dim">{b.note}</div>
                    </td>
                    <td>
                      <span className={`badge ${b.kind.startsWith('pre-') ? 'badge-warn' : b.kind === 'scheduled' ? 'badge-info' : 'badge-ok'}`}>
                        {b.kind}
                      </span>
                    </td>
                    <td className="dim">{formatDateShort(b.createdAt)}</td>
                    <td className="mono">{formatBytes(b.sizeBytes)}</td>
                    <td className="mono dim">{b.coreVersion ?? '—'}</td>
                    <td className="mono dim">{b.sha256.slice(0, 12)}…</td>
                    <td style={{ textAlign: 'right' }}>
                      <div className="flex-row" style={{ justifyContent: 'flex-end' }}>
                        <button className="btn btn-warn btn-sm" onClick={() => setConfirmRestore(b)}>
                          <RotateCcw size={13} /> Restaurar
                        </button>
                        <button className="btn btn-danger btn-sm" onClick={() => setConfirmDelete(b)}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <ConfirmModal
        open={confirmRestore !== null}
        title="Restaurar snapshot (detendra el servidor)"
        description={
          confirmRestore
            ? `Se detendra minecraft.service, se creara un snapshot de seguridad previo (pre-restore), se extraera ${confirmRestore.fileName} validando integridad y se reiniciara el servicio.`
            : ''
        }
        confirmLabel="Detener y restaurar"
        danger
        loading={busyFile}
        onConfirm={handleRestore}
        onCancel={() => setConfirmRestore(null)}
      />

      <ConfirmModal
        open={confirmDelete !== null}
        title="Eliminar backup permanentemente"
        description={
          confirmDelete
            ? `¿Seguro que deseas borrar ${confirmDelete.fileName}? Esta accion no se puede deshacer.`
            : ''
        }
        confirmLabel="Eliminar archivo"
        danger
        loading={busyFile}
        onConfirm={handleDelete}
        onCancel={() => setConfirmDelete(null)}
      />
    </div>
  );
}

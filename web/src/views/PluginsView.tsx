import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  AlertTriangle,
  Download,
  Power,
  RefreshCw,
  ShieldAlert,
  Trash2,
  Upload,
} from 'lucide-react';
import { apiFetch, ApiError, formatBytes } from '../api';
import type { CompatibilityReport, InstalledPlugin } from '../types';

interface Props {
  dryRun: boolean;
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
}

export function PluginsView({ dryRun, notify, onRefreshDash }: Props) {
  const [plugins, setPlugins] = useState<InstalledPlugin[]>([]);
  const [failedFiles, setFailedFiles] = useState<string[]>([]);
  const [checking, setChecking] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyJar, setBusyJar] = useState<string | null>(null);
  const [blockedReport, setBlockedReport] = useState<{ plugin: string; report: CompatibilityReport } | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const loadPlugins = useCallback(async () => {
    try {
      const res = await apiFetch<{ plugins: InstalledPlugin[]; failedFiles: string[] }>('/plugins');
      setPlugins(res.plugins);
      setFailedFiles(res.failedFiles);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error listando plugins');
    }
  }, [notify]);

  useEffect(() => {
    loadPlugins();
  }, [loadPlugins]);

  const handleCheckUpdates = async () => {
    setChecking(true);
    try {
      const res = await apiFetch<{ plugins: InstalledPlugin[]; failedFiles: string[] }>('/plugins/check-updates', {
        method: 'POST',
      });
      setPlugins(res.plugins);
      setFailedFiles(res.failedFiles);
      notify('ok', 'Comprobacion de actualizaciones completada (GeyserMC / Hangar / Modrinth).');
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error comprobando actualizaciones');
    } finally {
      setChecking(false);
    }
  };

  const handleToggle = async (p: InstalledPlugin) => {
    setBusyJar(p.fileName);
    try {
      await apiFetch(`/plugins/${encodeURIComponent(p.fileName)}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ enable: !p.enabled }),
      });
      notify('ok', `${p.name} ${!p.enabled ? 'habilitado' : 'movido a plugins-disabled/'}.`);
      await loadPlugins();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error cambiando estado');
    } finally {
      setBusyJar(null);
    }
  };

  const handleUpdatePlugin = async (p: InstalledPlugin, simIncompatible = false) => {
    setBusyJar(p.fileName);
    setBlockedReport(null);
    try {
      const res = await apiFetch<{ message: string }>(`/plugins/${encodeURIComponent(p.fileName)}/update`, {
        method: 'POST',
        body: JSON.stringify({
          targetVersion: simIncompatible ? '2.13.0-SNAPSHOT' : (p.latest?.latestVersion ?? undefined),
          simulatedRequiresMcMin: simIncompatible ? '26.3' : undefined,
          simulatedRequiresProtocol: simIncompatible ? 777 : undefined,
        }),
      });
      notify('ok', res.message);
      await loadPlugins();
      onRefreshDash();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) {
        const report = (err.data as { compatibility?: CompatibilityReport })?.compatibility;
        if (report) {
          setBlockedReport({ plugin: p.name, report });
        }
        notify('warn', err.message);
      } else {
        notify('err', err instanceof Error ? err.message : 'Error actualizando plugin');
      }
    } finally {
      setBusyJar(null);
    }
  };

  const handleUploadChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    try {
      const fd = new FormData();
      fd.append('jar', file);
      const res = await apiFetch<{ fileName: string; inspection: { descriptor?: { name?: string; version?: string } } }>(
        '/plugins/upload',
        { method: 'POST', body: fd },
      );
      notify(
        'ok',
        `JAR validado e instalado: ${res.fileName} (${res.inspection.descriptor?.name ?? ''} ${res.inspection.descriptor?.version ?? ''})`,
      );
      await loadPlugins();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error subiendo JAR');
    } finally {
      setUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleCleanupFailed = async () => {
    try {
      const res = await apiFetch<{ moved: string[] }>('/plugins/cleanup-failed', { method: 'POST' });
      notify('ok', res.moved.length ? `Movidos a cuarentena: ${res.moved.join(', ')}` : 'No habia archivos fallidos.');
      await loadPlugins();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error limpiando *.jar.failed');
    }
  };

  return (
    <div className="stack">
      <div className="card flex-between">
        <div>
          <div className="card-title">Gestor de plugins cross-play y terceros</div>
          <div className="card-sub">
            Comprueba GeyserMC API, Hangar y Modrinth · Bloqueo preventivo si Geyser exige un protocolo superior al nucleo o ViaVersion.
          </div>
        </div>
        <div className="flex-row">
          <input
            ref={fileInputRef}
            type="file"
            accept=".jar"
            style={{ display: 'none' }}
            onChange={handleUploadChange}
          />
          <button className="btn" onClick={() => fileInputRef.current?.click()} disabled={uploading}>
            <Upload size={14} /> {uploading ? 'Validando JAR...' : 'Subir .jar validado'}
          </button>
          <button className="btn btn-primary" onClick={handleCheckUpdates} disabled={checking}>
            <RefreshCw size={14} /> {checking ? 'Comprobando...' : 'Buscar actualizaciones'}
          </button>
        </div>
      </div>

      {failedFiles.length > 0 && (
        <div className="banner banner-err">
          <div className="flex-row">
            <AlertTriangle size={16} />
            <span>
              Detectados <strong>{failedFiles.length}</strong> archivo(s) <span className="mono">*.jar.failed</span> huerfanos:{' '}
              <span className="mono">{failedFiles.join(', ')}</span>
            </span>
          </div>
          <button className="btn btn-warn btn-sm" onClick={handleCleanupFailed}>
            <Trash2 size={13} /> Mover a cuarentena
          </button>
        </div>
      )}

      {blockedReport && (
        <div className="banner banner-err" style={{ flexDirection: 'column', gap: 6 }}>
          <div className="flex-between" style={{ width: '100%' }}>
            <strong className="flex-row"><ShieldAlert size={16} /> Bloqueo preventivo en {blockedReport.plugin}</strong>
            <button className="btn btn-ghost btn-sm" onClick={() => setBlockedReport(null)}>Cerrar</button>
          </div>
          <div>{blockedReport.report.summary}</div>
          {blockedReport.report.checks.map((c, i) => (
            <div key={i} className="dim" style={{ color: '#fecdd3' }}>
              • <strong>{c.component}</strong>: {c.reason}
            </div>
          ))}
        </div>
      )}

      <div className="card">
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Plugin / Mod</th>
                <th>Instalada</th>
                <th>Fuente / Ultima</th>
                <th>Compatibilidad</th>
                <th>Estado</th>
                <th style={{ textAlign: 'right' }}>Acciones</th>
              </tr>
            </thead>
            <tbody>
              {plugins.map((p) => (
                <tr key={`${p.enabled}-${p.fileName}`}>
                  <td>
                    <div className="flex-row" style={{ gap: 6 }}>
                      <strong>{p.name}</strong>
                      {p.isCriticalCrossplay && <span className="badge badge-info">critico</span>}
                    </div>
                    <div className="dim mono">{p.fileName} · {formatBytes(p.sizeBytes)}</div>
                    {p.transport && (
                      <div className="dim">transport: <span className="mono">{p.transport}</span> · config v{p.configVersion ?? '?'}</div>
                    )}
                  </td>
                  <td className="mono">{p.version}</td>
                  <td>
                    <div className="dim">{p.pin.sourceType}{p.pin.sourceProject ? `: ${p.pin.sourceProject}` : ''}</div>
                    {p.latest?.latestVersion ? (
                      <div className="mono" style={{ color: p.latest.latestVersion !== p.version ? '#38bdf8' : '#93a4b8' }}>
                        {p.latest.latestVersion}
                      </div>
                    ) : (
                      <div className="dim">—</div>
                    )}
                  </td>
                  <td>
                    {p.compatibility ? (
                      <span
                        className={`badge ${
                          p.compatibility.overall === 'blocked'
                            ? 'badge-err'
                            : p.compatibility.overall === 'warning'
                              ? 'badge-warn'
                              : 'badge-ok'
                        }`}
                      >
                        {p.compatibility.overall}
                      </span>
                    ) : (
                      <span className="dim">Sin verificar</span>
                    )}
                  </td>
                  <td>
                    <span className={`badge ${p.enabled ? 'badge-ok' : 'badge-muted'}`}>
                      {p.enabled ? 'plugins/' : 'plugins-disabled/'}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div className="flex-row" style={{ justifyContent: 'flex-end' }}>
                      {dryRun && p.name.toLowerCase().includes('geyser') && (
                        <button
                          className="btn btn-warn btn-sm"
                          disabled={busyJar === p.fileName}
                          onClick={() => handleUpdatePlugin(p, true)}
                          title="Prueba que el panel bloquea una build de Geyser que requiere MC 26.3 sobre nucleo 26.2"
                        >
                          Probar bloqueo 26.3
                        </button>
                      )}
                      <button
                        className="btn btn-primary btn-sm"
                        disabled={busyJar === p.fileName || p.pin.sourceType === 'none'}
                        onClick={() => handleUpdatePlugin(p, false)}
                      >
                        <Download size={13} /> Actualizar
                      </button>
                      <button
                        className="btn btn-sm"
                        disabled={busyJar === p.fileName}
                        onClick={() => handleToggle(p)}
                      >
                        <Power size={13} /> {p.enabled ? 'Deshabilitar' : 'Habilitar'}
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

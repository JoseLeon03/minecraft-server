import { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Copy,
  Cpu,
  Globe,
  HardDrive,
  MemoryStick,
  Play,
  RotateCw,
  ShieldCheck,
  Square,
  Users,
  Wifi,
} from 'lucide-react';
import { apiFetch, formatBytes, formatDateShort, formatUptime } from '../api';
import type { DashboardData } from '../types';
import { ConfirmModal } from '../components/ConfirmModal';

interface Props {
  data: DashboardData | null;
  onRefresh: () => void;
  onNavigate: (tab: 'console' | 'backups' | 'core' | 'plugins' | 'scheduler') => void;
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
}

export function DashboardView({ data, onRefresh, onNavigate, notify }: Props) {
  const [confirmAction, setConfirmAction] = useState<'start' | 'stop' | 'restart' | null>(null);
  const [busy, setBusy] = useState(false);

  if (!data) {
    return <div className="card muted">Cargando estado en vivo de minecraft.service...</div>;
  }

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      notify('ok', `${label} copiado: ${value}`);
    } catch {
      notify('warn', `Copia manual: ${value}`);
    }
  };

  const executeServiceAction = async () => {
    if (!confirmAction) return;
    setBusy(true);
    try {
      const res = await apiFetch<{ ok: boolean; message: string }>(`/service/${confirmAction}`, {
        method: 'POST',
      });
      notify('ok', res.message);
      setConfirmAction(null);
      onRefresh();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error ejecutando accion');
    } finally {
      setBusy(false);
    }
  };

  const isRunning = data.service.activeState === 'active';
  const diskFree = data.service.host.serverDiskFreeMb;
  const backupsFree = data.service.host.backupsDiskFreeMb;

  return (
    <div className="stack">
      {data.dryRun && (
        <div className="banner banner-err">
          <div>
            <strong>⚠ Estás en MODO SIMULACIÓN (DRY-RUN): NO estás viendo tu servidor real.</strong>
            <div style={{ marginTop: 4, fontSize: 12.5 }}>
              Los jugadores, logs, reinicios y actualizaciones se leen/simulan sobre{' '}
              <span className="mono">{data.paths.effectiveServerDir}</span>. Para conectar el panel a tu servidor real en Ubuntu, añade en <span className="mono">.env</span>:{' '}
              <span className="mono">DRY_RUN=false</span> y <span className="mono">DRY_RUN_USE_SANDBOX=false</span> (con{' '}
              <span className="mono">MC_SERVER_DIR={data.paths.configuredServerDir}</span> y{' '}
              <span className="mono">BACKUP_DIR={data.paths.configuredBackupsDir}</span>) y reinicia{' '}
              <span className="mono">minecraft-panel.service</span>.
            </div>
          </div>
        </div>
      )}

      {/* Hero card with Start / Stop / Restart */}
      <div className="hero-card">
        <div className="stack-sm">
          <div className="flex-row">
            <span
              className={`badge ${
                isRunning ? 'badge-ok' : data.service.activeState === 'failed' ? 'badge-err' : 'badge-muted'
              }`}
            >
              <span className="pulse-dot" />
              {data.service.activeState.toUpperCase()}
            </span>
            <span className="badge badge-info">{data.core.display}</span>
            {data.geyserConfig.transport && (
              <span className="badge badge-muted">Geyser: {data.geyserConfig.transport}</span>
            )}
          </div>
          <div style={{ fontSize: 21, fontWeight: 700, letterSpacing: '-0.02em' }}>
            {data.service.serviceName} · Servidor Cross-Play (Java + Bedrock)
          </div>
          <div className="dim">
            Subestado: <span className="mono">{data.service.subState}</span> · PID:{' '}
            <span className="mono">{data.service.pid ?? '—'}</span> · Uptime:{' '}
            <span className="mono">{formatUptime(data.service.uptimeSeconds)}</span> · Bind panel:{' '}
            <span className="mono">{data.endpoints.panelBind}</span>
          </div>
        </div>

        <div className="hero-actions">
          <button
            className="btn btn-primary"
            disabled={isRunning || busy}
            onClick={() => setConfirmAction('start')}
          >
            <Play size={15} /> Iniciar
          </button>
          <button
            className="btn btn-warn"
            disabled={busy}
            onClick={() => setConfirmAction('restart')}
          >
            <RotateCw size={15} /> Reiniciar
          </button>
          <button
            className="btn btn-danger"
            disabled={!isRunning || busy}
            onClick={() => setConfirmAction('stop')}
          >
            <Square size={15} /> Detener
          </button>
          <button
            className="btn"
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              try {
                const res = await apiFetch<{ backup: { fileName: string } }>('/backups', {
                  method: 'POST',
                  body: JSON.stringify({ note: 'Respaldo rápido desde Resumen' }),
                });
                notify('ok', `Backup creado: ${res.backup.fileName}`);
                onRefresh();
              } catch (err) {
                notify('err', err instanceof Error ? err.message : 'No se pudo crear el backup');
              } finally {
                setBusy(false);
              }
            }}
          >
            <HardDrive size={15} /> Backup rápido
          </button>
        </div>
      </div>

      {/* KPI cards */}
      <div className="grid-4">
        <div className="card">
          <div className="stat-label"><MemoryStick size={14} color="#38bdf8" /> Memoria RAM (Proceso)</div>
          <div className="stat-value">
            {data.service.memoryMb !== null ? `${data.service.memoryMb} MB` : '—'}
          </div>
          <div className="stat-foot">
            Host libre: {data.service.host.freeMemMb} MB / {data.service.host.totalMemMb} MB
          </div>
        </div>

        <div className="card">
          <div className="stat-label"><Cpu size={14} color="#a78bfa" /> Uso CPU</div>
          <div className="stat-value">
            {data.service.cpuPercent !== null ? `${data.service.cpuPercent.toFixed(1)}%` : '—'}
          </div>
          <div className="stat-foot">Load avg 1m: {data.service.host.loadAvg1m}</div>
        </div>

        <div className="card">
          <div className="stat-label"><Users size={14} color="#34d399" /> Jugadores online</div>
          <div className="stat-value">
            {data.players.online ?? 0} <span className="dim">/ {data.players.max}</span>
          </div>
          <div className="stat-foot">Fuente: {data.players.source}</div>
        </div>

        <div className="card">
          <div className="stat-label"><HardDrive size={14} color="#fbbf24" /> Disco disponible</div>
          <div className="stat-value">
            {diskFree !== null ? `${(diskFree / 1024).toFixed(1)} GB` : '—'}
          </div>
          <div className="stat-foot">
            Backups: {backupsFree !== null ? `${(backupsFree / 1024).toFixed(1)} GB libres` : '—'} · {data.counts.backups} snapshots
          </div>
        </div>
      </div>

      {/* Endpoints & Active Diagnostics */}
      <div className="grid-2">
        <div className="card stack">
          <div className="card-header" style={{ marginBottom: 4 }}>
            <div className="card-title"><Globe size={16} color="#38bdf8" /> Endpoints de conexion cross-play</div>
            <span className="badge badge-info">NetherNet / playit.gg</span>
          </div>

          <div className="endpoint-row">
            <div>
              <div className="dim">LAN Java (Paper/Purpur)</div>
              <div className="mono" style={{ fontWeight: 600 }}>{data.endpoints.lanJava}</div>
            </div>
            <button className="btn btn-sm" onClick={() => copyText('LAN Java', data.endpoints.lanJava)}>
              <Copy size={13} /> Copiar
            </button>
          </div>

          <div className="endpoint-row">
            <div>
              <div className="dim">LAN Bedrock (Geyser UDP)</div>
              <div className="mono" style={{ fontWeight: 600 }}>{data.endpoints.lanBedrock}</div>
            </div>
            <button className="btn btn-sm" onClick={() => copyText('LAN Bedrock', data.endpoints.lanBedrock)}>
              <Copy size={13} /> Copiar
            </button>
          </div>

          <div className="endpoint-row">
            <div>
              <div className="dim flex-row" style={{ gap: 6 }}>
                <Wifi size={12} color="#34d399" /> Tunel playit.gg Bedrock activo
              </div>
              <div className="mono" style={{ fontWeight: 600, color: '#34d399' }}>
                {data.endpoints.playitBedrockAddr}
              </div>
              <div className="dim">UDP game traffic: <span className="mono">{data.endpoints.playitUdpTarget}</span></div>
            </div>
            <button className="btn btn-sm" onClick={() => copyText('playit.gg', data.endpoints.playitBedrockAddr)}>
              <Copy size={13} /> Copiar
            </button>
          </div>

          <div className="endpoint-row" style={{ borderColor: data.endpoints.stunPortMismatch ? 'rgba(245,158,11,0.45)' : undefined }}>
            <div>
              <div className="dim">IP publica / STUN observada por NetherNet</div>
              <div className="mono" style={{ fontWeight: 600, color: data.endpoints.stunPortMismatch ? '#fbbf24' : undefined }}>
                {data.endpoints.stunPublicIp}:{data.endpoints.stunObservedPort}
              </div>
              <div className="dim">
                {data.endpoints.stunPortMismatch
                  ? `Diferencia detectada: puerto STUN ${data.endpoints.stunObservedPort} vs udp/${data.endpoints.bedrockUdpPort}`
                  : `Coincide con udp/${data.endpoints.bedrockUdpPort}`}
              </div>
            </div>
            <button
              className="btn btn-sm"
              onClick={() =>
                copyText('STUN endpoint', `${data.endpoints.stunPublicIp}:${data.endpoints.stunObservedPort}`)
              }
            >
              <Copy size={13} /> Copiar
            </button>
          </div>
        </div>

        <div className="card stack">
          <div className="card-header" style={{ marginBottom: 4 }}>
            <div className="card-title"><Activity size={16} color="#fbbf24" /> Diagnosticos activos de logs</div>
            <button className="btn btn-sm" onClick={() => onNavigate('console')}>Abrir consola</button>
          </div>

          {data.diagnostics.length === 0 ? (
            <div className="banner banner-ok">
              <div className="flex-row">
                <ShieldCheck size={16} />
                <span>Sin alertas activas en <span className="mono">latest.log</span> ni archivos <span className="mono">*.jar.failed</span>.</span>
              </div>
            </div>
          ) : (
            <div className="stack-sm">
              {data.diagnostics.slice(0, 5).map((d) => (
                <div
                  key={d.id}
                  className={`banner ${d.severity === 'critical' ? 'banner-err' : 'banner-warn'}`}
                  style={{ flexDirection: 'column', gap: 4, padding: '10px 12px' }}
                >
                  <div className="flex-between" style={{ width: '100%' }}>
                    <strong className="flex-row" style={{ gap: 6 }}>
                      <AlertTriangle size={14} /> {d.title}
                    </strong>
                    <span className={`badge ${d.severity === 'critical' ? 'badge-err' : 'badge-warn'}`}>
                      {d.severity}
                    </span>
                  </div>
                  <div style={{ fontSize: 12, opacity: 0.92 }}>{d.recommendation}</div>
                </div>
              ))}
            </div>
          )}

          <div className="flex-between dim" style={{ paddingTop: 4, borderTop: '1px solid var(--border)' }}>
            <span>Ultimo backup: {data.lastBackup ? formatDateShort(data.lastBackup.createdAt) : 'Ninguno'}</span>
            <span>Auto-Update: <strong style={{ color: 'var(--text)' }}>{data.scheduler.mode}</strong></span>
          </div>
        </div>
      </div>

      {/* Plugins table */}
      <div className="card">
        <div className="card-header">
          <div>
            <div className="card-title">Plugins y mods instalados ({data.plugins.length})</div>
            <div className="card-sub">Metadatos extraidos directamente de <span className="mono">plugin.yml</span> / <span className="mono">MANIFEST.MF</span></div>
          </div>
          <button className="btn btn-sm" onClick={() => onNavigate('plugins')}>Gestionar plugins</button>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Plugin</th>
                <th>Version</th>
                <th>Archivo</th>
                <th>Tamano</th>
                <th>Detalles</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody>
              {data.plugins.map((p) => (
                <tr key={`${p.enabled}-${p.fileName}`}>
                  <td>
                    <div className="flex-row" style={{ gap: 7 }}>
                      <strong>{p.name}</strong>
                      {p.isCriticalCrossplay && <span className="badge badge-info">cross-play</span>}
                    </div>
                  </td>
                  <td className="mono">{p.version}</td>
                  <td className="mono dim">{p.fileName}</td>
                  <td className="dim">{formatBytes(p.sizeBytes)}</td>
                  <td>
                    {p.transport ? (
                      <span className="badge badge-muted">transport: {p.transport}</span>
                    ) : p.apiVersion ? (
                      <span className="dim">api {p.apiVersion}</span>
                    ) : (
                      <span className="dim">—</span>
                    )}
                    {p.configVersion !== null && (
                      <span className="badge badge-warn" style={{ marginLeft: 6 }}>
                        cfg v{p.configVersion}
                      </span>
                    )}
                  </td>
                  <td>
                    {!p.jarValid ? (
                      <span className="badge badge-err">JAR invalido</span>
                    ) : p.enabled ? (
                      <span className="badge badge-ok">Habilitado</span>
                    ) : (
                      <span className="badge badge-muted">Deshabilitado</span>
                    )}
                  </td>
                </tr>
              ))}
              {data.failedJarFiles.map((f) => (
                <tr key={f}>
                  <td colSpan={2} className="mono" style={{ color: '#fb7185' }}>{f}</td>
                  <td colSpan={3} className="dim">Archivo fallido huerfano en plugins/</td>
                  <td><span className="badge badge-err">FAILED</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <ConfirmModal
        open={confirmAction !== null}
        title={
          confirmAction === 'start'
            ? 'Iniciar minecraft.service'
            : confirmAction === 'stop'
              ? 'Detener minecraft.service'
              : 'Reiniciar minecraft.service'
        }
        description={
          confirmAction === 'stop'
            ? `Se enviara systemctl stop ${data.service.serviceName}. Los jugadores conectados seran desconectados.`
            : confirmAction === 'restart'
              ? `Se enviara systemctl restart ${data.service.serviceName} para recargar el servidor y plugins.`
              : `Se iniciara ${data.service.serviceName} con el nucleo actual (${data.core.display}).`
        }
        danger={confirmAction === 'stop'}
        confirmLabel={
          confirmAction === 'start' ? 'Iniciar ahora' : confirmAction === 'stop' ? 'Detener' : 'Reiniciar'
        }
        loading={busy}
        onConfirm={executeServiceAction}
        onCancel={() => setConfirmAction(null)}
      />
    </div>
  );
}

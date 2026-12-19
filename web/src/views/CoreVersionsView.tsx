import { useCallback, useEffect, useState } from 'react';
import {
  CheckCircle2,
  Lock,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Unlock,
  Wrench,
} from 'lucide-react';
import { apiFetch, formatBytes, formatDateShort } from '../api';
import type { CoreBuildInfo, CoreCatalogResult, CoreHistoryEntry, CoreUpgradeJob } from '../types';
import { ConfirmModal } from '../components/ConfirmModal';

interface StatusRes {
  pinnedCore: { software: 'purpur' | 'paper'; version: string | null; build: string | null; locked: boolean };
  history: CoreHistoryEntry[];
  upgrade: {
    inFlight: boolean;
    lastJob: CoreUpgradeJob | null;
    hasBackupJar: boolean;
    backupJarInfo: { sizeBytes: number; sha256: string; version: string | null; valid: boolean } | null;
    currentJarInfo: { sizeBytes: number; sha256: string; version: string | null; valid: boolean } | null;
  };
}

interface Props {
  dryRun: boolean;
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
}

export function CoreVersionsView({ dryRun, notify, onRefreshDash }: Props) {
  const [status, setStatus] = useState<StatusRes | null>(null);
  const [software, setSoftware] = useState<'purpur' | 'paper'>('purpur');
  const [selectedVersion, setSelectedVersion] = useState<string>('');
  const [catalog, setCatalog] = useState<CoreCatalogResult | null>(null);
  const [loadingCat, setLoadingCat] = useState(false);
  const [upgrading, setUpgrading] = useState(false);
  const [targetBuild, setTargetBuild] = useState<CoreBuildInfo | null>(null);
  const [simulateFail, setSimulateFail] = useState(false);
  const [confirmRollback, setConfirmRollback] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      const res = await apiFetch<StatusRes>('/core/status');
      setStatus(res);
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error consultando estado del nucleo');
    }
  }, [notify]);

  const loadCatalog = useCallback(
    async (sw: 'purpur' | 'paper', ver?: string) => {
      setLoadingCat(true);
      try {
        const qs = new URLSearchParams({ software: sw });
        if (ver) qs.set('version', ver);
        const res = await apiFetch<CoreCatalogResult>(`/core/catalog?${qs.toString()}`);
        setCatalog(res);
        setSelectedVersion(res.selectedVersion);
      } catch (err) {
        notify('err', err instanceof Error ? err.message : 'Error consultando builds');
      } finally {
        setLoadingCat(false);
      }
    },
    [notify],
  );

  useEffect(() => {
    loadStatus();
    loadCatalog('purpur');
  }, [loadStatus, loadCatalog]);

  const handleToggleLock = async () => {
    if (!status) return;
    try {
      await apiFetch('/core/pin', {
        method: 'POST',
        body: JSON.stringify({ locked: !status.pinnedCore.locked }),
      });
      notify('ok', !status.pinnedCore.locked ? 'Rama/version fijada (bloqueada para auto-update).' : 'Nucleo desbloqueado.');
      loadStatus();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error actualizando pin');
    }
  };

  const handleRunUpgrade = async () => {
    if (!targetBuild) return;
    setUpgrading(true);
    try {
      const res = await apiFetch<{ ok: boolean; job: CoreUpgradeJob }>('/core/upgrade', {
        method: 'POST',
        body: JSON.stringify({
          software: targetBuild.software,
          version: targetBuild.version,
          build: targetBuild.build,
          simulateStartupFailure: dryRun && simulateFail,
        }),
      });
      setTargetBuild(null);
      if (res.job.status === 'completed') {
        notify('ok', `Flujo 5 pasos completado: ${res.job.software} ${res.job.targetVersion}-${res.job.targetBuild}`);
      } else if (res.job.status === 'rolled_back') {
        notify('warn', 'El arranque fallo y se ejecuto rollback automatico a paper.jar.bak.');
      } else {
        notify('warn', `Resultado: ${res.job.status}`);
      }
      await loadStatus();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error en actualizacion guiada');
      await loadStatus();
    } finally {
      setUpgrading(false);
    }
  };

  const handleRollbackBak = async () => {
    setUpgrading(true);
    try {
      const res = await apiFetch<{ message: string }>('/core/rollback', { method: 'POST' });
      notify('ok', res.message);
      setConfirmRollback(false);
      await loadStatus();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error ejecutando rollback');
    } finally {
      setUpgrading(false);
    }
  };

  const lastJob = status?.upgrade.lastJob;

  return (
    <div className="stack">
      {/* Current JAR + 1-click rollback */}
      <div className="grid-2">
        <div className="card stack-sm">
          <div className="flex-between">
            <div className="card-title"><Wrench size={16} color="#34d399" /> Nucleo instalado (paper.jar)</div>
            <button className="btn btn-sm" onClick={handleToggleLock}>
              {status?.pinnedCore.locked ? <Unlock size={13} /> : <Lock size={13} />}
              {status?.pinnedCore.locked ? 'Desfijar' : 'Fijar version'}
            </button>
          </div>
          <div style={{ fontSize: 22, fontWeight: 700 }}>
            {status?.pinnedCore.software === 'paper' ? 'Paper' : 'Purpur'}{' '}
            {status?.pinnedCore.version ?? '—'}-{status?.pinnedCore.build ?? '—'}
          </div>
          <div className="dim mono">
            {status?.upgrade.currentJarInfo
              ? `${formatBytes(status.upgrade.currentJarInfo.sizeBytes)} · sha256:${status.upgrade.currentJarInfo.sha256.slice(0, 14)}…`
              : 'No detectado en disco'}
          </div>
          <div className="flex-row">
            <span className={`badge ${status?.pinnedCore.locked ? 'badge-warn' : 'badge-ok'}`}>
              {status?.pinnedCore.locked ? 'Version fijada (pin)' : 'Siguiendo rama'}
            </span>
            {status?.upgrade.currentJarInfo?.valid && (
              <span className="badge badge-info">ZIP/JAR valido</span>
            )}
          </div>
        </div>

        <div className="card stack-sm">
          <div className="flex-between">
            <div className="card-title"><RotateCcw size={16} color="#fbbf24" /> Respaldo rapido (paper.jar.bak)</div>
            <button
              className="btn btn-warn btn-sm"
              disabled={!status?.upgrade.hasBackupJar || upgrading}
              onClick={() => setConfirmRollback(true)}
            >
              Rollback en 1 clic
            </button>
          </div>
          {status?.upgrade.backupJarInfo ? (
            <>
              <div style={{ fontSize: 18, fontWeight: 650 }} className="mono">
                {status.upgrade.backupJarInfo.version ?? 'paper.jar.bak'}
              </div>
              <div className="dim mono">
                {formatBytes(status.upgrade.backupJarInfo.sizeBytes)} · sha256:{status.upgrade.backupJarInfo.sha256.slice(0, 14)}…
              </div>
              <span className={`badge ${status.upgrade.backupJarInfo.valid ? 'badge-ok' : 'badge-err'}`} style={{ width: 'fit-content' }}>
                {status.upgrade.backupJarInfo.valid ? 'Listo para rollback seguro' : 'JAR.bak invalido'}
              </span>
            </>
          ) : (
            <div className="dim">Aun no existe paper.jar.bak. Se crea automaticamente en cada cambio de nucleo.</div>
          )}
        </div>
      </div>

      {/* 5-step Guided Upgrade Pipeline Result */}
      <div className="card stack">
        <div className="flex-between">
          <div>
            <div className="card-title">Flujo guiado de actualizacion en 5 pasos</div>
            <div className="card-sub">
              Preflight + backup → Staging <span className="mono">paper-new.jar</span> + SHA-256 → Compatibilidad → Swap atomico + "Done" → Verificacion / Rollback
            </div>
          </div>
          {lastJob && (
            <span
              className={`badge ${
                lastJob.status === 'completed'
                  ? 'badge-ok'
                  : lastJob.status === 'rolled_back' || lastJob.status === 'failed'
                    ? 'badge-err'
                    : 'badge-warn'
              }`}
            >
              Ultimo job: {lastJob.status}
            </span>
          )}
        </div>

        <div className="stepper">
          {(lastJob?.steps ?? [
            { step: 1, name: 'Preflight y backup obligatorio', status: 'pending', detail: 'Valida disco libre y genera snapshot pre-core-update.' },
            { step: 2, name: 'Descarga a staging (paper-new.jar) y validacion ZIP/SHA-256', status: 'pending', detail: 'Verifica firma PK, Central Directory y checksum.' },
            { step: 3, name: 'Matriz de compatibilidad', status: 'pending', detail: 'Comprueba Purpur/Paper vs Geyser-Spigot, floodgate, ViaVersion y config.' },
            { step: 4, name: 'Swap atomico a paper.jar y espera de "Done"', status: 'pending', detail: 'Respalda paper.jar.bak, promueve atomicamente y lee latest.log.' },
            { step: 5, name: 'Verificacion final / Rollback automatico', status: 'pending', detail: 'Si falla el arranque o se deshabilita Geyser/Floodgate, restaura paper.jar.bak.' },
          ]).map((st) => (
            <div key={st.step} className={`step-row ${st.status}`}>
              <div className="step-num">{st.step}</div>
              <div style={{ flex: 1 }}>
                <div className="flex-between">
                  <strong style={{ fontSize: 13 }}>{st.name}</strong>
                  <span className="dim mono">{st.status}</span>
                </div>
                <div className="dim" style={{ marginTop: 2 }}>{st.detail}</div>
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Catalog browser */}
      <div className="card stack">
        <div className="flex-between">
          <div className="flex-row">
            <button
              className={`filter-chip ${software === 'purpur' ? 'active' : ''}`}
              onClick={() => { setSoftware('purpur'); loadCatalog('purpur'); }}
            >
              Purpur
            </button>
            <button
              className={`filter-chip ${software === 'paper' ? 'active' : ''}`}
              onClick={() => { setSoftware('paper'); loadCatalog('paper'); }}
            >
              Paper
            </button>
            <select
              className="select"
              value={selectedVersion}
              onChange={(e) => {
                setSelectedVersion(e.target.value);
                loadCatalog(software, e.target.value);
              }}
            >
              {(catalog?.versions ?? ['26.2']).map((v) => (
                <option key={v} value={v}>MC {v}</option>
              ))}
            </select>
          </div>
          <div className="flex-row">
            {catalog && (
              <span className={`badge ${catalog.source === 'live' ? 'badge-ok' : 'badge-warn'}`}>
                Fuente: {catalog.source}
              </span>
            )}
            <button className="btn btn-sm" onClick={() => loadCatalog(software, selectedVersion)} disabled={loadingCat}>
              <RefreshCw size={13} /> Recargar
            </button>
          </div>
        </div>

        {catalog?.warning && (
          <div className="banner banner-warn" style={{ fontSize: 12 }}>
            <div className="flex-row"><ShieldAlert size={14} /> {catalog.warning}</div>
          </div>
        )}

        {dryRun && (
          <label className="flex-row dim" style={{ fontSize: 12.5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={simulateFail}
              onChange={(e) => setSimulateFail(e.target.checked)}
            />
            En DRY-RUN: simular fallo de arranque (Geyser deshabilitado) para probar el rollback automatico en vivo
          </label>
        )}

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Software</th>
                <th>Version</th>
                <th>Build</th>
                <th>Canal</th>
                <th>Fecha</th>
                <th style={{ textAlign: 'right' }}>Accion</th>
              </tr>
            </thead>
            <tbody>
              {(catalog?.builds ?? []).map((b) => {
                const isCurrent =
                  status?.pinnedCore.software === b.software &&
                  status?.pinnedCore.version === b.version &&
                  status?.pinnedCore.build === b.build;
                return (
                  <tr key={`${b.software}-${b.version}-${b.build}`}>
                    <td style={{ textTransform: 'capitalize', fontWeight: 600 }}>{b.software}</td>
                    <td className="mono">{b.version}</td>
                    <td className="mono">#{b.build}</td>
                    <td>
                      <span className={`badge ${b.channel === 'experimental' ? 'badge-warn' : 'badge-info'}`}>
                        {b.channel}
                      </span>
                    </td>
                    <td className="dim">{formatDateShort(b.releaseDate)}</td>
                    <td style={{ textAlign: 'right' }}>
                      {isCurrent ? (
                        <span className="badge badge-ok"><CheckCircle2 size={12} /> Actual</span>
                      ) : (
                        <button
                          className="btn btn-primary btn-sm"
                          disabled={upgrading}
                          onClick={() => setTargetBuild(b)}
                        >
                          Ejecutar flujo 5 pasos
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* History */}
      <div className="card">
        <div className="card-header">
          <div className="card-title">Historial de versiones del nucleo</div>
        </div>
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Fecha</th>
                <th>Nucleo</th>
                <th>Origen</th>
                <th>Estado</th>
                <th>Nota</th>
              </tr>
            </thead>
            <tbody>
              {(status?.history ?? []).map((h) => (
                <tr key={h.id}>
                  <td className="dim">{formatDateShort(h.timestamp)}</td>
                  <td className="mono" style={{ fontWeight: 600 }}>{h.software} {h.version}-{h.build}</td>
                  <td><span className="badge badge-muted">{h.source}</span></td>
                  <td>
                    <span className={`badge ${h.status === 'success' || h.status === 'dry_run' ? 'badge-ok' : 'badge-err'}`}>
                      {h.status}
                    </span>
                  </td>
                  <td className="dim">{h.note}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <ConfirmModal
        open={targetBuild !== null}
        title="Confirmar actualizacion guiada del nucleo"
        description={
          targetBuild
            ? `Se ejecutara el flujo seguro en 5 pasos hacia ${targetBuild.software} ${targetBuild.version}-${targetBuild.build} (incluye backup obligatorio, validacion ZIP/SHA-256, swap atomico a paper.jar y rollback automatico si falla).`
            : ''
        }
        confirmLabel={upgrading ? 'Ejecutando...' : 'Iniciar 5 pasos'}
        loading={upgrading}
        onConfirm={handleRunUpgrade}
        onCancel={() => setTargetBuild(null)}
      />

      <ConfirmModal
        open={confirmRollback}
        title="Rollback manual a paper.jar.bak"
        description="Se detendra minecraft.service, se restaurara paper.jar.bak como paper.jar y se reiniciara el servidor limpiando archivos *.jar.failed."
        confirmLabel="Ejecutar rollback"
        danger
        loading={upgrading}
        onConfirm={handleRollbackBak}
        onCancel={() => setConfirmRollback(false)}
      />
    </div>
  );
}

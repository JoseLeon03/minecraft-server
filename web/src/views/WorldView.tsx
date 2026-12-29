import { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Globe, HardDrive, RefreshCw, Save, ShieldCheck } from 'lucide-react';
import { apiFetch, extractAlert, formatBytes } from '../api';
import type { ErrorAlertPayload, WorldInfo } from '../types';
import { AlertBanner } from '../components/AlertBanner';
import { ConfirmModal } from '../components/ConfirmModal';

interface Props {
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
  onOpenLogs: () => void;
  onOpenBackups: () => void;
}

export function WorldView({ notify, onRefreshDash, onOpenLogs, onOpenBackups }: Props) {
  const [info, setInfo] = useState<WorldInfo | null>(null);
  const [seedInput, setSeedInput] = useState('');
  const [resetWorld, setResetWorld] = useState(false);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [alert, setAlert] = useState<ErrorAlertPayload | null>(null);
  const [confirmStep, setConfirmStep] = useState<0 | 1 | 2>(0);

  const loadWorld = useCallback(async () => {
    setLoading(true);
    setAlert(null);
    try {
      const res = await apiFetch<{ ok: true } & WorldInfo>('/world');
      setInfo(res);
      setSeedInput(res.levelSeed);
    } catch (err) {
      setAlert(extractAlert(err, 'No se pudo cargar la información del mundo'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadWorld();
  }, [loadWorld]);

  const applySeed = async (confirmedReset: boolean) => {
    setSaving(true);
    setAlert(null);
    setConfirmStep(0);
    try {
      const res = await apiFetch<{ ok: true; message: string }>('/world/seed', {
        method: 'PUT',
        body: JSON.stringify({
          seed: seedInput,
          resetWorld: confirmedReset,
          confirm: confirmedReset ? true : false,
        }),
      });
      notify('ok', res.message);
      setResetWorld(false);
      await loadWorld();
      onRefreshDash();
    } catch (err) {
      setAlert(extractAlert(err, 'No se pudo guardar la semilla'));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveClick = () => {
    if (resetWorld) {
      setConfirmStep(1);
    } else {
      applySeed(false);
    }
  };

  return (
    <div className="stack">
      <AlertBanner
        alert={alert}
        onDismiss={() => setAlert(null)}
        onRetry={loadWorld}
        onOpenLogs={onOpenLogs}
        onOpenBackups={onOpenBackups}
      />

      <div className="grid-2">
        <div className="card stack">
          <div className="flex-between">
            <div className="card-title">
              <Globe size={16} color="#34d399" /> Configuración actual del mundo
            </div>
            <button className="btn btn-sm" onClick={loadWorld} disabled={loading}>
              <RefreshCw size={13} /> Actualizar
            </button>
          </div>

          <div className="grid-2">
            <div className="endpoint-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
              <span className="dim">Semilla actual (`level-seed`)</span>
              <span className="mono" style={{ fontWeight: 700 }}>
                {info?.levelSeed || '(Aleatoria)'}
              </span>
            </div>
            <div className="endpoint-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
              <span className="dim">Nombre (`level-name`)</span>
              <span className="mono" style={{ fontWeight: 700 }}>{info?.levelName ?? '—'}</span>
            </div>
            <div className="endpoint-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
              <span className="dim">Dificultad</span>
              <span style={{ fontWeight: 600, textTransform: 'capitalize' }}>{info?.difficulty ?? '—'}</span>
            </div>
            <div className="endpoint-row" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 2 }}>
              <span className="dim">Modo de juego</span>
              <span style={{ fontWeight: 600, textTransform: 'capitalize' }}>{info?.gamemode ?? '—'}</span>
            </div>
          </div>

          <div className="banner banner-info" style={{ fontSize: 12.5 }}>
            <div>
              <strong>¿Cómo funciona cambiar la semilla?</strong>
              <div style={{ marginTop: 3 }}>
                Cambiar <span className="mono">level-seed</span> en <span className="mono">server.properties</span> solo afecta al <strong>terreno nuevo</strong> (chunks aún no explorados). Los chunks ya creados se mantienen iguales, a menos que elijas rotar/reiniciar las carpetas del mundo.
              </div>
            </div>
          </div>
        </div>

        <div className="card stack">
          <div className="card-title"><Save size={16} color="#38bdf8" /> Cambiar semilla (`level-seed`)</div>

          <div className="stack-sm">
            <label className="dim" htmlFor="world-seed-input">Nueva semilla</label>
            <input
              id="world-seed-input"
              className="input mono"
              placeholder="Ej. -491827364512345 o mi-semilla (vacío = aleatoria)"
              value={seedInput}
              onChange={(e) => setSeedInput(e.target.value)}
            />
            <span className="dim">
              Acepta texto (máx. 128 caracteres), un número entero de 64 bits o vacío para semilla aleatoria. Siempre se respalda <span className="mono">server.properties</span>.
            </span>
          </div>

          <label
            className="banner banner-warn"
            style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 10, fontSize: 12.5 }}
          >
            <input
              type="checkbox"
              checked={resetWorld}
              onChange={(e) => setResetWorld(e.target.checked)}
              style={{ marginTop: 3 }}
            />
            <span>
              <strong>Rotar / reiniciar el mundo ahora</strong> (opcional y destructivo): mueve{' '}
              <span className="mono">world*</span> a <span className="mono">BACKUP_DIR/world-rotations/&lt;fecha&gt;/</span> y reinicia <span className="mono">minecraft.service</span> para generar un mapa nuevo desde cero con esta semilla.
            </span>
          </label>

          <div className="flex-row" style={{ justifyContent: 'flex-end' }}>
            <button
              className={`btn ${resetWorld ? 'btn-danger' : 'btn-primary'}`}
              onClick={handleSaveClick}
              disabled={saving}
            >
              {resetWorld ? <AlertTriangle size={14} /> : <Save size={14} />}
              {saving ? 'Guardando...' : resetWorld ? 'Guardar y rotar mundo' : 'Guardar semilla'}
            </button>
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <div className="card-title"><HardDrive size={16} color="#fbbf24" /> Carpetas de mundo detectadas</div>
          <span className="badge badge-ok">
            <ShieldCheck size={12} /> Total: {formatBytes(info?.totalSizeBytes)}
          </span>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Carpeta</th>
                <th>Tamaño aproximado</th>
                <th>Estado</th>
              </tr>
            </thead>
            <tbody>
              {(info?.folders ?? []).length === 0 ? (
                <tr>
                  <td colSpan={3} className="dim">No se encontraron carpetas world* en MC_SERVER_DIR.</td>
                </tr>
              ) : (
                (info?.folders ?? []).map((f) => (
                  <tr key={f.name}>
                    <td className="mono" style={{ fontWeight: 600 }}>{f.name}/</td>
                    <td className="mono">{formatBytes(f.sizeBytes)}</td>
                    <td><span className="badge badge-ok">Presente</span></td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Double confirmation for world reset */}
      <ConfirmModal
        open={confirmStep === 1}
        title="Confirmación 1 de 2: Rotar y reiniciar mundo"
        description={`Se detendrá minecraft.service, se moverán las carpetas (${(info?.folders ?? []).map((f) => f.name).join(', ') || 'world*'}) a BACKUP_DIR/world-rotations/ y se generará un mundo completamente nuevo con la semilla "${seedInput || '(aleatoria)'}".`}
        confirmLabel="Entiendo, continuar"
        danger
        onConfirm={() => setConfirmStep(2)}
        onCancel={() => setConfirmStep(0)}
      />

      <ConfirmModal
        open={confirmStep === 2}
        title="Confirmación 2 de 2: ¿Ejecutar ahora?"
        description="Esta acción reinicia el progreso visible del mapa activo (aunque tu mundo anterior quedará guardado intacto en BACKUP_DIR/world-rotations/). ¿Confirmas definitivamente?"
        confirmLabel="Sí, rotar mundo y reiniciar"
        danger
        loading={saving}
        onConfirm={() => applySeed(true)}
        onCancel={() => setConfirmStep(0)}
      />
    </div>
  );
}

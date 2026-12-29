import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowDownToLine,
  Pause,
  Play,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import { apiFetch } from '../api';
import type { LogDiagnostic, ParsedLogLine } from '../types';

type FilterKey = 'ALL' | 'WARN' | 'ERROR' | 'Geyser' | 'Floodgate' | 'ViaVersion' | 'STUN';

const FILTERS: FilterKey[] = ['ALL', 'WARN', 'ERROR', 'Geyser', 'Floodgate', 'ViaVersion', 'STUN'];

interface Props {
  notify: (kind: 'ok' | 'err' | 'warn', msg: string) => void;
  onRefreshDash: () => void;
}

export function ConsoleView({ notify, onRefreshDash }: Props) {
  const [lines, setLines] = useState<ParsedLogLine[]>([]);
  const [diagnostics, setDiagnostics] = useState<LogDiagnostic[]>([]);
  const [failedFiles, setFailedFiles] = useState<string[]>([]);
  const [logMeta, setLogMeta] = useState<{
    logPath: string;
    exists: boolean;
    usingSandbox?: boolean;
    error?: string;
    mtimeIso?: string | null;
  } | null>(null);
  const [filter, setFilter] = useState<FilterKey>('ALL');
  const [search, setSearch] = useState('');
  const [paused, setPaused] = useState(false);
  const [connected, setConnected] = useState(false);
  const [autoScroll, setAutoScroll] = useState(true);
  const consoleRef = useRef<HTMLDivElement | null>(null);
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const connectedRef = useRef(connected);
  connectedRef.current = connected;

  const loadDiagnostics = async (alsoReplaceLines = false) => {
    try {
      const res = await apiFetch<{
        logPath: string;
        exists: boolean;
        usingSandbox?: boolean;
        mtimeIso?: string | null;
        lines: ParsedLogLine[];
        analysis: { diagnostics: LogDiagnostic[] };
        failedFiles: string[];
      }>('/logs?limit=300');
      setDiagnostics(res.analysis.diagnostics);
      setFailedFiles(res.failedFiles);
      setLogMeta({
        logPath: res.logPath,
        exists: res.exists,
        usingSandbox: res.usingSandbox,
        mtimeIso: res.mtimeIso,
      });
      if (alsoReplaceLines && !pausedRef.current) {
        setLines(res.lines);
      }
    } catch (err) {
      setLogMeta((prev) => ({
        logPath: prev?.logPath ?? 'logs/latest.log',
        exists: false,
        error: err instanceof Error ? err.message : 'No se pudo consultar /api/logs',
      }));
    }
  };

  useEffect(() => {
    // Load initial snapshot immediately via REST so console is NEVER blank even if SSE lags
    loadDiagnostics(true);
    const es = new EventSource('/api/logs/stream', { withCredentials: true });

    es.addEventListener('open', () => setConnected(true));
    es.addEventListener('error', () => setConnected(false));

    es.addEventListener('status', (ev) => {
      try {
        const st = JSON.parse((ev as MessageEvent).data) as {
          logPath: string;
          exists: boolean;
          usingSandbox?: boolean;
          error?: string;
        };
        setLogMeta((prev) => ({ ...prev, ...st }));
      } catch { /* ignore */ }
    });

    es.addEventListener('init', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as ParsedLogLine[];
        setLines(data);
      } catch { /* ignore */ }
    });

    es.addEventListener('lines', (ev) => {
      if (pausedRef.current) return;
      try {
        const batch = JSON.parse((ev as MessageEvent).data) as ParsedLogLine[];
        setLines((prev) => [...prev.slice(-1500), ...batch]);
      } catch { /* ignore */ }
    });

    es.addEventListener('reset', () => {
      setLines([]);
    });

    // Automatic HTTP polling fallback if SSE disconnects / is buffered by reverse proxy
    const diagTimer = setInterval(() => {
      loadDiagnostics(!connectedRef.current);
    }, 3000);
    return () => {
      es.close();
      clearInterval(diagTimer);
    };
  }, []);

  useEffect(() => {
    if (!autoScroll || paused || !consoleRef.current) return;
    consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [lines, autoScroll, paused]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return lines.filter((l) => {
      if (filter === 'WARN' && l.level !== 'WARN') return false;
      if (filter === 'ERROR' && l.level !== 'ERROR' && l.level !== 'FATAL') return false;
      if (filter === 'Geyser' && !l.tags.includes('Geyser')) return false;
      if (filter === 'Floodgate' && !l.tags.includes('Floodgate')) return false;
      if (filter === 'ViaVersion' && !l.tags.includes('ViaVersion')) return false;
      if (filter === 'STUN' && !l.tags.includes('STUN') && !l.tags.includes('NetherNet')) return false;
      if (q && !l.raw.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [lines, filter, search]);

  const handleCleanupFailed = async () => {
    try {
      const res = await apiFetch<{ moved: string[] }>('/plugins/cleanup-failed', { method: 'POST' });
      notify('ok', res.moved.length ? `Movidos a cuarentena: ${res.moved.join(', ')}` : 'No habia archivos *.jar.failed');
      loadDiagnostics();
      onRefreshDash();
    } catch (err) {
      notify('err', err instanceof Error ? err.message : 'Error limpiando *.jar.failed');
    }
  };

  return (
    <div className="stack">
      {logMeta && (!logMeta.exists || logMeta.error) && (
        <div className="banner banner-err">
          <div>
            <strong>No se encontró o no se puede leer el archivo de log</strong>
            <div className="mono" style={{ marginTop: 3 }}>Ruta buscada: {logMeta.logPath}</div>
            <div style={{ marginTop: 3, fontSize: 12.5 }}>
              {logMeta.error ??
                'Verifica MC_SERVER_DIR=/root/minecraft-server y permisos de lectura en tu archivo .env (y si estás en Ubuntu asegúrate de tener DRY_RUN=false).'}
            </div>
          </div>
        </div>
      )}

      {logMeta?.usingSandbox && (
        <div className="banner banner-warn">
          <div>
            <strong>Estás viendo un log SIMULADO (DRY-RUN)</strong> — Ruta:{' '}
            <span className="mono">{logMeta.logPath}</span>. Para ver los logs reales de tu servidor Minecraft, configura{' '}
            <span className="mono">DRY_RUN=false</span> y <span className="mono">DRY_RUN_USE_SANDBOX=false</span> en <span className="mono">.env</span> y reinicia el panel.
          </div>
        </div>
      )}

      {/* Diagnostic summary cards */}
      {diagnostics.length > 0 && (
        <div className="card stack-sm">
          <div className="flex-between">
            <div className="card-title">
              <AlertTriangle size={16} color="#fbbf24" />
              Hallazgos del parser de diagnostico ({diagnostics.length})
            </div>
            {failedFiles.length > 0 && (
              <button className="btn btn-warn btn-sm" onClick={handleCleanupFailed}>
                <Trash2 size={13} /> Limpiar {failedFiles.length} *.jar.failed
              </button>
            )}
          </div>
          <div className="grid-2">
            {diagnostics.map((d) => (
              <div
                key={d.id}
                className={`banner ${d.severity === 'critical' ? 'banner-err' : 'banner-warn'}`}
                style={{ flexDirection: 'column', gap: 4, padding: '10px 12px' }}
              >
                <div className="flex-between" style={{ width: '100%' }}>
                  <strong>{d.title}</strong>
                  <span className={`badge ${d.severity === 'critical' ? 'badge-err' : 'badge-warn'}`}>
                    {d.kind}
                  </span>
                </div>
                <div className="mono" style={{ fontSize: 11, opacity: 0.85 }}>{d.line}</div>
                <div style={{ fontSize: 12 }}>{d.recommendation}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Live SSE console */}
      <div className="card stack">
        <div className="flex-between">
          <div className="flex-row">
            <span className={`badge ${connected ? 'badge-ok' : 'badge-warn'}`}>
              <span className="pulse-dot" />
              {connected ? 'SSE en vivo' : 'Polling fallback (3s)'}
            </span>
            <span className="dim">
              {logMeta?.logPath ? <span className="mono">{logMeta.logPath} · </span> : null}
              Mostrando {filtered.length} de {lines.length} líneas
            </span>
          </div>
          <div className="flex-row">
            <button className="btn btn-sm" onClick={() => setPaused((p) => !p)}>
              {paused ? <Play size={13} /> : <Pause size={13} />}
              {paused ? 'Reanudar' : 'Pausar'}
            </button>
            <button
              className={`btn btn-sm ${autoScroll ? 'btn-primary' : ''}`}
              onClick={() => setAutoScroll((a) => !a)}
            >
              <ArrowDownToLine size={13} /> Auto-scroll
            </button>
            <button className="btn btn-sm" onClick={() => loadDiagnostics(true)}>
              <RefreshCw size={13} /> Recargar
            </button>
          </div>
        </div>

        <div className="flex-between">
          <div className="flex-row">
            {FILTERS.map((f) => (
              <button
                key={f}
                className={`filter-chip ${filter === f ? 'active' : ''}`}
                onClick={() => setFilter(f)}
              >
                {f}
              </button>
            ))}
          </div>

          <div className="flex-row" style={{ position: 'relative' }}>
            <Search size={14} color="#64748b" style={{ position: 'absolute', left: 10 }} />
            <input
              className="input"
              style={{ paddingLeft: 30, width: 240 }}
              placeholder="Buscar (ej. 26.2, 33 > 31, STUN)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
        </div>

        <div className="console-box" ref={consoleRef}>
          {filtered.length === 0 ? (
            <div className="dim" style={{ padding: 12 }}>
              Sin lineas que coincidan con el filtro seleccionado.
            </div>
          ) : (
            filtered.map((line, i) => (
              <div key={`${line.index}-${i}`} className={`log-line log-${line.level}`}>
                {line.raw}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

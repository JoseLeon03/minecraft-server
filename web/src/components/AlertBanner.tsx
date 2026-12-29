import { useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, RefreshCw, X } from 'lucide-react';
import type { ErrorAlertPayload } from '../types';

interface AlertBannerProps {
  alert: ErrorAlertPayload | null;
  onDismiss?: () => void;
  onRetry?: () => void;
  onOpenLogs?: () => void;
  onOpenBackups?: () => void;
}

export function AlertBanner({
  alert,
  onDismiss,
  onRetry,
  onOpenLogs,
  onOpenBackups,
}: AlertBannerProps) {
  const [showTech, setShowTech] = useState(false);
  if (!alert) return null;

  return (
    <div
      className="banner banner-err"
      style={{ flexDirection: 'column', gap: 10, padding: '14px 16px' }}
      role="alert"
    >
      <div className="flex-between" style={{ width: '100%' }}>
        <div className="flex-row" style={{ gap: 8 }}>
          <AlertTriangle size={18} color="#fb7185" />
          <strong style={{ fontSize: 14.5 }}>{alert.title}</strong>
          <span className="badge badge-err mono">{alert.code}</span>
        </div>
        {onDismiss && (
          <button className="btn btn-ghost btn-sm" onClick={onDismiss} aria-label="Cerrar alerta">
            <X size={15} />
          </button>
        )}
      </div>

      <div className="stack-sm" style={{ gap: 5, fontSize: 13 }}>
        <div><strong>Qué pasó:</strong> {alert.message}</div>
        <div style={{ opacity: 0.92 }}><strong>Causa probable:</strong> {alert.cause}</div>
        <div style={{ opacity: 0.95 }}><strong>Qué hacer:</strong> {alert.nextStep}</div>
      </div>

      <div className="flex-between" style={{ width: '100%', paddingTop: 4 }}>
        <div className="flex-row">
          {onRetry && (
            <button className="btn btn-warn btn-sm" onClick={onRetry}>
              <RefreshCw size={13} /> Reintentar
            </button>
          )}
          {onOpenLogs && (
            <button className="btn btn-sm" onClick={onOpenLogs}>
              Ver log
            </button>
          )}
          {onOpenBackups && (
            <button className="btn btn-sm" onClick={onOpenBackups}>
              Abrir respaldos
            </button>
          )}
        </div>

        {(alert.details || alert.code) && (
          <button
            className="btn btn-ghost btn-sm"
            onClick={() => setShowTech((v) => !v)}
          >
            {showTech ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
            {showTech ? 'Ocultar detalle técnico' : 'Ver detalle técnico'}
          </button>
        )}
      </div>

      {showTech && (
        <pre
          className="mono"
          style={{
            margin: 0,
            padding: '10px 12px',
            borderRadius: 6,
            background: 'rgba(0,0,0,0.38)',
            border: '1px solid rgba(244,63,94,0.35)',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontSize: 11.5,
            width: '100%',
          }}
        >
          Código: {alert.code}{'\n'}{alert.details ?? alert.message}
        </pre>
      )}
    </div>
  );
}

import { AlertTriangle, X } from 'lucide-react';

interface ConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  loading?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  open,
  title,
  description,
  confirmLabel = 'Confirmar',
  cancelLabel = 'Cancelar',
  danger = false,
  loading = false,
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal-box" onClick={(e) => e.stopPropagation()}>
        <div className="flex-between" style={{ marginBottom: 10 }}>
          <div className="card-title">
            <AlertTriangle size={18} color={danger ? '#fb7185' : '#fbbf24'} />
            <span>{title}</span>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={onCancel} aria-label="Cerrar">
            <X size={16} />
          </button>
        </div>
        <p className="muted" style={{ margin: '0 0 18px', fontSize: 13.5, whiteSpace: 'pre-line' }}>
          {description}
        </p>
        <div className="flex-row" style={{ justifyContent: 'flex-end' }}>
          <button className="btn" onClick={onCancel} disabled={loading}>
            {cancelLabel}
          </button>
          <button
            className={`btn ${danger ? 'btn-danger' : 'btn-primary'}`}
            onClick={onConfirm}
            disabled={loading}
          >
            {loading ? 'Procesando...' : confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

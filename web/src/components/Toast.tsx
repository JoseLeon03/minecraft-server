import { AlertCircle, CheckCircle2, Info, X } from 'lucide-react';

export interface ToastItem {
  id: number;
  kind: 'ok' | 'err' | 'warn';
  message: string;
}

export function ToastStack({
  items,
  onDismiss,
}: {
  items: ToastItem[];
  onDismiss: (id: number) => void;
}) {
  if (items.length === 0) return null;
  return (
    <div className="toast-stack">
      {items.map((t) => (
        <div key={t.id} className={`toast ${t.kind}`}>
          {t.kind === 'ok' && <CheckCircle2 size={16} color="#34d399" />}
          {t.kind === 'err' && <AlertCircle size={16} color="#fb7185" />}
          {t.kind === 'warn' && <Info size={16} color="#fbbf24" />}
          <span style={{ flex: 1 }}>{t.message}</span>
          <button
            className="btn btn-ghost btn-sm"
            style={{ padding: 2 }}
            onClick={() => onDismiss(t.id)}
            aria-label="Cerrar"
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

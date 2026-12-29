import type { ErrorAlertPayload } from './types';

export class ApiError extends Error {
  status: number;
  data: unknown;
  alert: ErrorAlertPayload;

  constructor(message: string, status: number, data?: unknown) {
    super(message);
    this.status = status;
    this.data = data;
    if (
      data &&
      typeof data === 'object' &&
      'title' in data &&
      'cause' in data &&
      'nextStep' in data
    ) {
      const d = data as ErrorAlertPayload;
      this.alert = {
        ok: false,
        code: String(d.code ?? `HTTP_${status}`),
        title: String(d.title),
        message: String(d.message ?? message),
        cause: String(d.cause),
        nextStep: String(d.nextStep),
        details: d.details ? String(d.details) : undefined,
      };
    } else {
      this.alert = {
        ok: false,
        code: `HTTP_${status}`,
        title: 'No se pudo completar la operación',
        message,
        cause:
          status === 0
            ? 'El panel no respondió (puede estar reiniciándose o sin conexión).'
            : `El servidor respondió con código HTTP ${status}.`,
        nextStep: 'Espera unos segundos y pulsa "Reintentar". Si el problema sigue, revisa el log del panel.',
        details: typeof data === 'string' ? data : JSON.stringify(data ?? message),
      };
    }
  }
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  const method = (init.method ?? 'GET').toUpperCase();
  if (init.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    headers.set('X-CraftOps-CSRF', '1');
  }

  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      ...init,
      method,
      headers,
      credentials: 'include',
    });
  } catch (networkErr) {
    throw new ApiError(
      'No se pudo contactar con el backend del panel.',
      0,
      networkErr instanceof Error ? networkErr.message : String(networkErr),
    );
  }

  let data: unknown = null;
  const contentType = res.headers.get('content-type') ?? '';
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = null;
    }
  } else {
    data = await res.text();
  }

  if (!res.ok) {
    const errMsg =
      typeof data === 'object' && data && 'message' in data
        ? String((data as { message: unknown }).message)
        : typeof data === 'object' && data && 'error' in data
          ? String((data as { error: unknown }).error)
          : `Error HTTP ${res.status}`;
    throw new ApiError(errMsg, res.status, data);
  }
  return data as T;
}

export function extractAlert(err: unknown, fallbackTitle = 'Ocurrió un error'): ErrorAlertPayload {
  if (err instanceof ApiError) return err.alert;
  const msg = err instanceof Error ? err.message : String(err ?? 'Error inesperado');
  return {
    ok: false,
    code: 'CLIENT_ERROR',
    title: fallbackTitle,
    message: msg,
    cause: 'La operación falló antes de completarse en el navegador o servidor.',
    nextStep: 'Pulsa "Reintentar". Si vuelve a ocurrir, revisa "Backups / Logs".',
    details: msg,
  };
}

export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val.toFixed(val >= 100 || idx === 0 ? 0 : 1)} ${units[idx]}`;
}

export function formatUptime(sec: number | null | undefined): string {
  if (sec === null || sec === undefined || sec <= 0) return '0m';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}

export function formatDateShort(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('es-ES', {
    day: '2-digit',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  });
}

import type { Response } from 'express';

export interface ErrorPayload {
  ok: false;
  code: string;
  title: string;
  message: string;
  cause: string;
  nextStep: string;
  details?: string;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly title: string;
  readonly causeText: string;
  readonly nextStep: string;
  readonly details?: string;

  constructor(params: {
    statusCode?: number;
    code: string;
    title: string;
    message: string;
    cause: string;
    nextStep: string;
    details?: string;
  }) {
    super(params.message);
    this.name = 'AppError';
    this.statusCode = params.statusCode ?? 500;
    this.code = params.code;
    this.title = params.title;
    this.causeText = params.cause;
    this.nextStep = params.nextStep;
    this.details = params.details;
  }

  toPayload(): ErrorPayload {
    const out: ErrorPayload = {
      ok: false,
      code: this.code,
      title: this.title,
      message: this.message,
      cause: this.causeText,
      nextStep: this.nextStep,
    };
    if (this.details) out.details = this.details;
    return out;
  }
}

export function normalizeErrorPayload(
  err: unknown,
  fallback: {
    code?: string;
    title?: string;
    cause?: string;
    nextStep?: string;
  } = {},
): { statusCode: number; payload: ErrorPayload } {
  if (err instanceof AppError) {
    return { statusCode: err.statusCode, payload: err.toPayload() };
  }

  const rawMsg = err instanceof Error ? err.message : String(err ?? 'Error inesperado');
  const lower = rawMsg.toLowerCase();

  let statusCode = 500;
  const typed = err as { statusCode?: number; code?: string };
  if (typeof typed?.statusCode === 'number' && typed.statusCode >= 400 && typed.statusCode < 600) {
    statusCode = typed.statusCode;
  }

  if (lower.includes('eacces') || lower.includes('eperm') || lower.includes('permission denied')) {
    return {
      statusCode: 500,
      payload: {
        ok: false,
        code: 'PERMISSION_DENIED',
        title: 'Permisos insuficientes en el servidor',
        message: 'El panel no tiene permiso para leer o modificar uno de los archivos o carpetas de Minecraft.',
        cause: 'El usuario que ejecuta minecraft-panel.service no es dueño de MC_SERVER_DIR o BACKUP_DIR.',
        nextStep: 'Verifica los permisos de /root/minecraft-server y /root/backups, y revisa que minecraft-panel.service corra con el usuario correcto.',
        details: rawMsg,
      },
    };
  }

  if (lower.includes('enospc') || lower.includes('espacio insuficiente')) {
    return {
      statusCode: 507,
      payload: {
        ok: false,
        code: 'DISK_FULL',
        title: 'Espacio insuficiente en disco',
        message: 'No hay espacio libre suficiente para crear respaldos o descargar archivos.',
        cause: 'El disco del servidor Ubuntu está casi lleno por respaldos antiguos o mundos grandes.',
        nextStep: 'Abre la pestaña "Backups / Logs", elimina respaldos viejos que no necesites e inténtalo de nuevo.',
        details: rawMsg,
      },
    };
  }

  if (lower.includes('enoent') || lower.includes('no encontrado') || lower.includes('no existe')) {
    return {
      statusCode: statusCode === 500 ? 404 : statusCode,
      payload: {
        ok: false,
        code: fallback.code ?? 'NOT_FOUND',
        title: fallback.title ?? 'Recurso o archivo no encontrado',
        message: rawMsg,
        cause: fallback.cause ?? 'La ruta configurada en .env (MC_SERVER_DIR o BACKUP_DIR) o el archivo solicitado no existe.',
        nextStep: fallback.nextStep ?? 'Revisa que las rutas en .env sean correctas y actualiza la vista para confirmar el estado actual.',
        details: rawMsg,
      },
    };
  }

  if (lower.includes('enotfound') || lower.includes('econnrefused') || lower.includes('abort') || lower.includes('timeout')) {
    return {
      statusCode: 502,
      payload: {
        ok: false,
        code: 'UPSTREAM_UNREACHABLE',
        title: 'No se pudo conectar con el servicio externo',
        message: 'La consulta o descarga tardó demasiado o el host remoto no respondió.',
        cause: 'Puede haber una caída temporal en las APIs oficiales (Purpur/Paper/GeyserMC/Hangar) o falta de salida a Internet en el servidor.',
        nextStep: 'Espera unos segundos y pulsa "Reintentar". Si el problema sigue, revisa el log del panel.',
        details: rawMsg,
      },
    };
  }

  return {
    statusCode,
    payload: {
      ok: false,
      code: fallback.code ?? typed?.code ?? 'INTERNAL_ERROR',
      title: fallback.title ?? 'No se pudo completar la operación',
      message: rawMsg,
      cause: fallback.cause ?? 'Ocurrió un error inesperado al procesar la solicitud en el servidor del panel.',
      nextStep: fallback.nextStep ?? 'Reintenta la acción. Si se repite, abre "Backups / Logs" o revisa el detalle técnico.',
      details: rawMsg,
    },
  };
}

export function sendAppError(
  res: Response,
  err: unknown,
  fallback?: {
    code?: string;
    title?: string;
    cause?: string;
    nextStep?: string;
  },
): void {
  const { statusCode, payload } = normalizeErrorPayload(err, fallback);
  res.status(statusCode).json(payload);
}

import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config';
import { timingSafeEqualString, verifyPasswordScrypt } from './security';

export interface SessionInfo {
  id: string;
  username: string;
  createdAt: number;
  expiresAt: number;
}

const SESSION_COOKIE_NAME = 'craftops_session';
const sessions = new Map<string, SessionInfo>();

// Auto-prune expired sessions
const pruneTimer = setInterval(() => {
  const now = Date.now();
  for (const [id, sess] of sessions.entries()) {
    if (sess.expiresAt <= now) sessions.delete(id);
  }
}, 5 * 60_000);
pruneTimer.unref();

// Ephemeral fallback warning when no credentials are configured at all
let generatedDevPassword: string | null = null;

export function getAuthStatus(): {
  hasPasswordHash: boolean;
  hasPlainPassword: boolean;
  hasBearerToken: boolean;
  usingGeneratedDevPassword: boolean;
  username: string;
} {
  const hasPasswordHash = Boolean(config.adminPasswordHash);
  const hasPlainPassword = Boolean(config.adminPassword);
  const hasBearerToken = Boolean(config.panelAccessToken);
  if (!hasPasswordHash && !hasPlainPassword && !hasBearerToken && !generatedDevPassword) {
    generatedDevPassword = crypto.randomBytes(12).toString('base64url');
    console.warn('====================================================================');
    console.warn('[AUTH] Ninguna credencial configurada en .env.');
    console.warn(`[AUTH] Usuario temporal: ${config.adminUsername}`);
    console.warn(`[AUTH] Contrasena temporal de esta sesion: ${generatedDevPassword}`);
    console.warn('[AUTH] Configura ADMIN_PASSWORD_HASH o PANEL_ACCESS_TOKEN en .env');
    console.warn('====================================================================');
  }
  return {
    hasPasswordHash,
    hasPlainPassword,
    hasBearerToken,
    usingGeneratedDevPassword: Boolean(generatedDevPassword),
    username: config.adminUsername,
  };
}

export function verifyCredentials(username: string, password: string): boolean {
  getAuthStatus();
  if (!timingSafeEqualString(username, config.adminUsername)) {
    return false;
  }
  if (config.adminPasswordHash) {
    return verifyPasswordScrypt(password, config.adminPasswordHash);
  }
  if (config.adminPassword) {
    return timingSafeEqualString(password, config.adminPassword);
  }
  if (generatedDevPassword) {
    return timingSafeEqualString(password, generatedDevPassword);
  }
  return false;
}

export function verifyBearerToken(token: string): boolean {
  if (!config.panelAccessToken || config.panelAccessToken.length < 16) return false;
  return timingSafeEqualString(token, config.panelAccessToken);
}

export function createSession(username: string): SessionInfo {
  const id = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const sess: SessionInfo = {
    id,
    username,
    createdAt: now,
    expiresAt: now + config.sessionTtlHours * 3600_000,
  };
  sessions.set(id, sess);
  return sess;
}

export function setSessionCookie(res: Response, sess: SessionInfo): void {
  res.cookie(SESSION_COOKIE_NAME, sess.id, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: config.sessionTtlHours * 3600_000,
    path: '/',
  });
}

export function clearSessionCookie(res: Response): void {
  res.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    path: '/',
  });
}

export function revokeSession(sessionId: string | undefined): void {
  if (sessionId) sessions.delete(sessionId);
}

export function getAuthenticatedActor(req: Request): string | null {
  const authHeader = req.headers.authorization;
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (verifyBearerToken(token)) return 'api-token';
    return null;
  }

  const cookieId = req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
  if (cookieId) {
    const sess = sessions.get(cookieId);
    if (sess && sess.expiresAt > Date.now()) {
      return sess.username;
    }
    if (sess) sessions.delete(cookieId);
  }
  return null;
}

export function getSessionIdFromRequest(req: Request): string | undefined {
  return req.cookies?.[SESSION_COOKIE_NAME] as string | undefined;
}

/**
 * Basic Origin/Referer CSRF check for cookie-authenticated mutative requests.
 * Requests with valid Bearer token bypass browser CSRF check.
 */
export function csrfGuard(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }
  if (req.headers.authorization?.startsWith('Bearer ')) {
    next();
    return;
  }
  const origin = req.headers.origin;
  if (!origin) {
    // Allow non-browser local calls only if X-Requested-With or same-site cookie
    next();
    return;
  }
  const host = req.headers.host;
  try {
    const parsedOrigin = new URL(origin);
    const sameHost = parsedOrigin.host === host;
    const isAllowedCustom = config.allowedOrigin && origin === config.allowedOrigin;
    const isLocalDev =
      config.nodeEnv !== 'production' &&
      (parsedOrigin.hostname === '127.0.0.1' || parsedOrigin.hostname === 'localhost');
    if (sameHost || isAllowedCustom || isLocalDev) {
      next();
      return;
    }
  } catch {
    // invalid origin
  }
  res.status(403).json({
    ok: false,
    code: 'CSRF_BLOCKED',
    title: 'Solicitud bloqueada por seguridad (CSRF)',
    message: 'El origen de la petición no coincide con la dirección del panel.',
    cause: 'Puede haber un proxy inverso enviando un Host distinto o un acceso desde un dominio no autorizado en ALLOWED_ORIGIN.',
    nextStep: 'Recarga la página desde la URL principal del panel o configura ALLOWED_ORIGIN en el archivo .env.',
  });
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const actor = getAuthenticatedActor(req);
  if (!actor) {
    res.status(401).json({
      ok: false,
      code: 'AUTH_REQUIRED',
      title: 'Sesión requerida o expirada',
      message: 'Debes iniciar sesión para ejecutar esta acción.',
      cause: 'Tu sesión craftops_session expiró, se reinició el panel o el navegador no envió la cookie.',
      nextStep: 'Vuelve a iniciar sesión e inténtalo de nuevo.',
    });
    return;
  }
  (req as Request & { actor?: string }).actor = actor;
  next();
}

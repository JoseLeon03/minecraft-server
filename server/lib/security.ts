import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import type { Request, Response, NextFunction } from 'express';

export const ALLOWED_COMMANDS = new Set<string>([
  'systemctl',
  'tar',
  'df',
  'ps',
  'free',
  'uname',
]);

export const ALLOWED_SYSTEMCTL_ACTIONS = new Set<string>([
  'start',
  'stop',
  'restart',
  'is-active',
  'show',
]);

const SERVICE_NAME_RE = /^[a-zA-Z0-9._@-]+\.service$/;

export function assertValidServiceName(serviceName: string): void {
  if (!SERVICE_NAME_RE.test(serviceName) || serviceName.includes('..')) {
    throw new Error(`Nombre de servicio systemd no permitido: ${serviceName}`);
  }
}

export function assertAllowedSystemctlArgs(
  args: string[],
  expectedService: string,
): void {
  assertValidServiceName(expectedService);
  if (args.length < 2) {
    throw new Error('Argumentos de systemctl incompletos');
  }
  const action = args[0];
  if (!ALLOWED_SYSTEMCTL_ACTIONS.has(action)) {
    throw new Error(`Accion systemctl no permitida: ${action}`);
  }
  const lastArg = args[args.length - 1];
  if (lastArg !== expectedService) {
    throw new Error(`Servicio destino no coincide con allowlist (${expectedService})`);
  }
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export function safeExecFile(
  command: string,
  args: string[],
  options: { timeoutMs?: number; cwd?: string; maxBuffer?: number } = {},
): Promise<ExecResult> {
  if (!ALLOWED_COMMANDS.has(command)) {
    return Promise.reject(new Error(`Comando no permitido por allowlist: ${command}`));
  }
  for (const arg of args) {
    if (typeof arg !== 'string' || arg.includes('\0')) {
      return Promise.reject(new Error('Argumento invalido (null byte o tipo incorrecto)'));
    }
  }

  return new Promise((resolve, reject) => {
    execFile(
      command,
      args,
      {
        shell: false,
        timeout: options.timeoutMs ?? 30_000,
        cwd: options.cwd,
        maxBuffer: options.maxBuffer ?? 8 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof (err as NodeJS.ErrnoException).code === 'number'
            ? (err as unknown as { code: number }).code
            : 1;
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
            reject(err);
            return;
          }
          resolve({
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? err.message),
            exitCode: code,
          });
          return;
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: 0,
        });
      },
    );
  });
}

/**
 * Resolves a relative filename/path safely inside baseDir, blocking path traversal,
 * absolute paths, null bytes, and symlink escapes (when parent/target exists).
 */
export function resolveSafeChild(baseDir: string, untrustedRel: string): string {
  if (!untrustedRel || typeof untrustedRel !== 'string') {
    throw new Error('Ruta vacia o invalida');
  }
  if (untrustedRel.includes('\0')) {
    throw new Error('Ruta invalida: contiene null byte');
  }
  if (path.isAbsolute(untrustedRel) || /^[a-zA-Z]:/.test(untrustedRel)) {
    throw new Error('Ruta absoluta no permitida');
  }
  const normalized = untrustedRel.replace(/\\/g, '/');
  if (normalized.split('/').some((part) => part === '..')) {
    throw new Error('Path traversal detectado');
  }

  const baseResolved = path.resolve(baseDir);
  const candidate = path.resolve(baseResolved, untrustedRel);
  const rel = path.relative(baseResolved, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Ruta fuera del directorio permitido');
  }

  if (fs.existsSync(baseResolved) && fs.existsSync(candidate)) {
    const realBase = fs.realpathSync(baseResolved);
    const realCand = fs.realpathSync(candidate);
    const realRel = path.relative(realBase, realCand);
    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
      throw new Error('Symlink escape detectado');
    }
  }

  return candidate;
}

export function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._+-]/g, '_').replace(/\.{2,}/g, '.');
}

export function isAllowedUpstreamUrl(
  rawUrl: string,
  allowedHosts: readonly string[],
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return allowedHosts.some((allowed) => host === allowed.toLowerCase());
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

export function timingSafeEqualString(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    // Burn equivalent work to avoid trivial length leaks
    crypto.timingSafeEqual(bufA, bufA);
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export function verifyPasswordScrypt(password: string, storedHash: string): boolean {
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  if (!salt || !hexHash || !/^[a-f0-9]+$/i.test(hexHash)) return false;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

export function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

export function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

interface RateBucket {
  count: number;
  resetAt: number;
}

export function createRateLimiter(options: {
  windowMs: number;
  max: number;
  message: string;
}) {
  const buckets = new Map<string, RateBucket>();

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [key, bucket] of buckets.entries()) {
      if (bucket.resetAt <= now) buckets.delete(key);
    }
  }, Math.max(options.windowMs, 60_000));
  cleanup.unref();

  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + options.windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    res.setHeader('X-RateLimit-Limit', String(options.max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(0, options.max - bucket.count)));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(bucket.resetAt / 1000)));

    if (bucket.count > options.max) {
      res.status(429).json({
        error: options.message,
        retryAfterSec: Math.ceil((bucket.resetAt - now) / 1000),
      });
      return;
    }
    next();
  };
}

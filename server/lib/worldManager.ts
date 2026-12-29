import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { AppError } from './errors';
import { resolveSafeChild } from './security';
import { controlService, isServiceActive, waitForServiceActive } from './systemd';
import { store } from './store';

export interface WorldFolderInfo {
  name: string;
  sizeBytes: number;
  exists: boolean;
}

export interface WorldInfo {
  levelSeed: string;
  levelName: string;
  difficulty: string;
  gamemode: string;
  rconEnabled: boolean;
  rconPort: number;
  serverPropertiesPath: string;
  folders: WorldFolderInfo[];
  totalSizeBytes: number;
  dryRun: boolean;
}

export function parseServerProperties(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = rawLine.indexOf('=');
    if (eqIdx === -1) continue;
    const key = rawLine.slice(0, eqIdx).trim();
    const val = rawLine.slice(eqIdx + 1).trim();
    out[key] = val;
  }
  return out;
}

export function updateServerPropertyText(text: string, key: string, value: string): string {
  const lines = text.split(/\r?\n/);
  let updated = false;
  const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyRe = new RegExp(`^\\s*${escapedKey}\\s*=`);
  const nextLines = lines.map((line) => {
    if (!updated && keyRe.test(line)) {
      updated = true;
      return `${key}=${value}`;
    }
    return line;
  });
  if (!updated) {
    if (nextLines.length > 0 && nextLines[nextLines.length - 1] !== '') {
      nextLines.push('');
    }
    nextLines.push(`${key}=${value}`);
  }
  return nextLines.join('\n').replace(/\n*$/, '\n');
}

export function validateSeed(raw: unknown): { valid: boolean; normalized: string; error?: string } {
  if (raw === undefined || raw === null) {
    return { valid: true, normalized: '' };
  }
  if (typeof raw !== 'string' && typeof raw !== 'number') {
    return { valid: false, normalized: '', error: 'La semilla debe ser texto o número entero.' };
  }
  const str = String(raw).trim();
  if (str.length === 0) {
    return { valid: true, normalized: '' }; // Empty => random seed on world generation
  }
  if (str.length > 128) {
    return { valid: false, normalized: '', error: 'La semilla no puede superar los 128 caracteres.' };
  }
  if (/[\r\n\0]/.test(str)) {
    return { valid: false, normalized: '', error: 'La semilla no puede contener saltos de línea ni caracteres de control.' };
  }
  // If numeric only (with optional leading minus), validate 64-bit signed integer bounds
  if (/^-?\d+$/.test(str)) {
    try {
      const bi = BigInt(str);
      const min = -9223372036854775808n;
      const max = 9223372036854775807n;
      if (bi < min || bi > max) {
        return {
          valid: false,
          normalized: '',
          error: 'La semilla numérica excede el rango de entero de 64 bits de Minecraft.',
        };
      }
    } catch {
      return { valid: false, normalized: '', error: 'Formato numérico de semilla inválido.' };
    }
  }
  return { valid: true, normalized: str };
}

function getDirSizeBytes(dirPath: string, depth = 0): number {
  if (depth > 8 || !fs.existsSync(dirPath)) return 0;
  let total = 0;
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dirPath, entry.name);
      try {
        if (entry.isDirectory()) {
          total += getDirSizeBytes(full, depth + 1);
        } else if (entry.isFile()) {
          total += fs.statSync(full).size;
        }
      } catch {
        // skip unreadable entry
      }
    }
  } catch {
    return 0;
  }
  return total;
}

export function getServerPropertiesPath(): string {
  return resolveSafeChild(config.serverDir, 'server.properties');
}

export function readServerProperties(): Record<string, string> {
  const propsPath = getServerPropertiesPath();
  if (!fs.existsSync(propsPath)) return {};
  return parseServerProperties(fs.readFileSync(propsPath, 'utf8'));
}

function formatTs(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

export function getWorldInfo(): WorldInfo {
  const propsPath = getServerPropertiesPath();
  const props = readServerProperties();
  const levelName = props['level-name'] || 'world';
  const expectedNames = Array.from(new Set([levelName, `${levelName}_nether`, `${levelName}_the_end`, 'world', 'world_nether', 'world_the_end']));

  const folders: WorldFolderInfo[] = [];
  if (fs.existsSync(config.serverDir)) {
    const entries = fs.readdirSync(config.serverDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (expectedNames.includes(entry.name) || entry.name.startsWith('world')) {
        const full = path.join(config.serverDir, entry.name);
        folders.push({
          name: entry.name,
          sizeBytes: getDirSizeBytes(full),
          exists: true,
        });
      }
    }
  }
  folders.sort((a, b) => a.name.localeCompare(b.name));

  return {
    levelSeed: props['level-seed'] ?? '',
    levelName,
    difficulty: props.difficulty ?? 'normal',
    gamemode: props.gamemode ?? 'survival',
    rconEnabled: (props['enable-rcon'] ?? 'false').toLowerCase() === 'true',
    rconPort: Number.parseInt(props['rcon.port'] ?? '25575', 10) || 25575,
    serverPropertiesPath: propsPath,
    folders,
    totalSizeBytes: folders.reduce((acc, f) => acc + f.sizeBytes, 0),
    dryRun: config.dryRun,
  };
}

export async function updateWorldSeed(params: {
  seed: unknown;
  resetWorld?: boolean;
  confirm?: boolean;
  actor: string;
}): Promise<{
  ok: true;
  dryRun: boolean;
  levelSeed: string;
  previousSeed: string;
  backupDir: string;
  rotatedFolders: string[];
  restarted: boolean;
  message: string;
}> {
  const check = validateSeed(params.seed);
  if (!check.valid) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_SEED',
      title: 'Semilla de mundo no válida',
      message: check.error ?? 'La semilla proporcionada no es válida.',
      cause: 'El valor contiene caracteres no permitidos, supera 128 caracteres o está fuera del rango de 64 bits.',
      nextStep: 'Introduce un texto corto, un número entero de 64 bits o deja el campo vacío para usar una semilla aleatoria.',
    });
  }

  const resetWorld = Boolean(params.resetWorld);
  if (resetWorld && params.confirm !== true) {
    throw new AppError({
      statusCode: 400,
      code: 'WORLD_RESET_CONFIRM_REQUIRED',
      title: 'Falta confirmación para reiniciar el mundo',
      message: 'Para rotar/reiniciar las carpetas del mundo se requiere doble confirmación explícita.',
      cause: 'Se marcó la opción "Rotar/reiniciar mundo" sin confirmar la acción destructiva.',
      nextStep: 'Acepta la doble confirmación en pantalla o desmarca la opción si solo quieres cambiar la semilla para chunks nuevos.',
    });
  }

  const propsPath = getServerPropertiesPath();
  if (!fs.existsSync(propsPath)) {
    throw new AppError({
      statusCode: 404,
      code: 'SERVER_PROPERTIES_MISSING',
      title: 'No se encontró server.properties',
      message: `No existe ${propsPath}.`,
      cause: 'La ruta MC_SERVER_DIR en .env puede ser incorrecta o el servidor aún no se ha iniciado nunca.',
      nextStep: 'Verifica MC_SERVER_DIR en el archivo .env del panel e intenta de nuevo.',
    });
  }

  const ts = formatTs();
  const backupBase = resetWorld
    ? path.join(config.backupsDir, 'world-rotations', ts)
    : path.join(config.backupsDir, 'config-backups', ts);
  fs.mkdirSync(backupBase, { recursive: true });

  const rawProps = fs.readFileSync(propsPath, 'utf8');
  const currentProps = parseServerProperties(rawProps);
  const previousSeed = currentProps['level-seed'] ?? '';

  // Backup server.properties before modifying
  fs.copyFileSync(propsPath, path.join(backupBase, 'server.properties.bak'));

  const updatedProps = updateServerPropertyText(rawProps, 'level-seed', check.normalized);
  const tmpProps = `${propsPath}.tmp`;
  fs.writeFileSync(tmpProps, updatedProps, 'utf8');
  fs.renameSync(tmpProps, propsPath);

  const rotatedFolders: string[] = [];
  let restarted = false;

  if (resetWorld) {
    const wasActive = await isServiceActive();
    if (wasActive) {
      await controlService('stop', params.actor);
    }

    const entries = fs.readdirSync(config.serverDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith('world') || entry.name === 'DIM-1' || entry.name === 'DIM1') {
        const src = resolveSafeChild(config.serverDir, entry.name);
        const dst = path.join(backupBase, entry.name);
        try {
          fs.renameSync(src, dst);
        } catch {
          // Cross-device fallback (EXDEV): copy then remove
          fs.cpSync(src, dst, { recursive: true });
          fs.rmSync(src, { recursive: true, force: true });
        }
        rotatedFolders.push(entry.name);
      }
    }

    await controlService('start', params.actor);
    const active = await waitForServiceActive(25_000, 1500);
    restarted = true;
    if (!active && !config.dryRun) {
      throw new AppError({
        statusCode: 500,
        code: 'WORLD_RESTART_FAILED',
        title: 'El mundo fue rotado pero el servidor no arrancó',
        message: 'Las carpetas del mundo se resguardaron correctamente, pero minecraft.service no quedó en estado active.',
        cause: 'Puede haber un error de permisos o memoria al generar los chunks iniciales del mundo nuevo.',
        nextStep: 'Revisa los logs en "Backups / Logs". El mundo anterior sigue intacto en la carpeta de respaldo indicada.',
        details: `Backup guardado en: ${backupBase}`,
      });
    }
  }

  store.addAudit({
    actor: params.actor,
    action: resetWorld ? 'world.seed_and_reset' : 'world.seed_update',
    target: check.normalized || '(aleatoria)',
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: resetWorld
      ? `Mundo rotado (${rotatedFolders.join(', ') || 'ninguno'}) a ${backupBase}`
      : `Semilla anterior="${previousSeed || '(aleatoria)'}" · Backup en ${backupBase}`,
  });

  const prefix = config.dryRun ? '[SIMULACIÓN] ' : '';
  return {
    ok: true,
    dryRun: config.dryRun,
    levelSeed: check.normalized,
    previousSeed,
    backupDir: backupBase,
    rotatedFolders,
    restarted,
    message: resetWorld
      ? `${prefix}Semilla actualizada y mundo anterior resguardado en ${backupBase}. Servidor reiniciado.`
      : `${prefix}Semilla guardada en server.properties (respaldo en ${backupBase}). Solo afectará terreno nuevo al reiniciar.`,
  };
}

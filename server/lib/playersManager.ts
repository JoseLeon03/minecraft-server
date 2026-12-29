import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, getLogFilePath } from '../config';
import { AppError } from './errors';
import { resolveSafeChild } from './security';
import { readServerProperties } from './worldManager';
import { sendRconCommand, type RconConfig } from './rcon';
import { analyzeLogs, readLogTail } from './logParser';
import { pingMinecraftJava } from './mcPing';
import { store } from './store';

export type PlayerActionType =
  | 'op'
  | 'deop'
  | 'kick'
  | 'ban'
  | 'pardon'
  | 'whitelist-add'
  | 'whitelist-remove';

export interface OpEntry {
  uuid: string;
  name: string;
  level?: number;
  bypassesPlayerLimit?: boolean;
}

export interface WhitelistEntry {
  uuid: string;
  name: string;
}

export interface BannedEntry {
  uuid: string;
  name: string;
  created?: string;
  source?: string;
  expires?: string;
  reason?: string;
}

export interface UserCacheEntry {
  name: string;
  uuid: string;
  expiresOn?: string;
}

export interface PlayerRecord {
  name: string;
  uuid: string | null;
  platform: 'Java' | 'Bedrock';
  isOp: boolean;
  isWhitelisted: boolean;
  isBanned: boolean;
  banReason: string | null;
  online: boolean;
  lastSeen: string | null;
}

export interface PlayersOverview {
  ok: true;
  dryRun: boolean;
  rconEnabled: boolean;
  whitelistEnabled: boolean;
  players: PlayerRecord[];
  onlineCount: number;
  counts: {
    total: number;
    java: number;
    bedrock: number;
    ops: number;
    whitelisted: number;
    banned: number;
  };
  recentFromLogs: string[];
  warning?: string;
}

const FLOODGATE_UUID_PREFIX = '00000000-0000-0000-0009-';

export function detectPlayerPlatform(name: string, uuid?: string | null): 'Java' | 'Bedrock' {
  if (name.startsWith('.') || (uuid && uuid.toLowerCase().startsWith(FLOODGATE_UUID_PREFIX))) {
    return 'Bedrock';
  }
  return 'Java';
}

export function validatePlayerTarget(raw: unknown): { valid: boolean; normalized: string; error?: string } {
  if (typeof raw !== 'string') {
    return { valid: false, normalized: '', error: 'El nombre de jugador debe ser texto.' };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { valid: false, normalized: '', error: 'Escribe el nombre del jugador.' };
  }
  if (/[\r\n\0;|&$`]/.test(trimmed)) {
    return { valid: false, normalized: '', error: 'El nombre contiene caracteres no permitidos.' };
  }
  // Bedrock Floodgate names typically start with "."
  if (trimmed.startsWith('.')) {
    if (/^\.[a-zA-Z0-9_ -]{2,20}$/.test(trimmed)) {
      return { valid: true, normalized: trimmed };
    }
    return {
      valid: false,
      normalized: '',
      error: 'Nombre Bedrock/Floodgate inválido. Usa el formato .Nombre (ej. .JoseBedrock).',
    };
  }
  // Standard Java usernames
  if (/^[a-zA-Z0-9_]{3,16}$/.test(trimmed)) {
    return { valid: true, normalized: trimmed };
  }
  return {
    valid: false,
    normalized: '',
    error: 'Nombre inválido. Java: 3-16 caracteres alfanuméricos o "_". Bedrock (Floodgate): empieza con ".".',
  };
}

export function readJsonArraySafe<T>(filePath: string): T[] {
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function backupPlayerFile(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return null;
  const ts = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
  const dstDir = path.join(config.backupsDir, 'players-backups', ts);
  fs.mkdirSync(dstDir, { recursive: true });
  const dst = path.join(dstDir, `${path.basename(filePath)}.bak`);
  fs.copyFileSync(filePath, dst);
  return dst;
}

function getRconConfig(): RconConfig {
  const props = readServerProperties();
  return {
    enabled: (props['enable-rcon'] ?? 'false').toLowerCase() === 'true',
    host: '127.0.0.1',
    port: Number.parseInt(props['rcon.port'] ?? '25575', 10) || 25575,
    password: props['rcon.password'] ?? '',
  };
}

function offlineUuidForName(name: string): string {
  // Deterministic placeholder UUID v3-like for offline JSON writes if player is not yet in usercache.json
  const md5 = crypto.createHash('md5').update(`OfflinePlayer:${name}`).digest();
  md5[6] = (md5[6] & 0x0f) | 0x30;
  md5[8] = (md5[8] & 0x3f) | 0x80;
  const hex = md5.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function buildPlayersFromData(params: {
  ops: OpEntry[];
  whitelist: WhitelistEntry[];
  banned: BannedEntry[];
  usercache: UserCacheEntry[];
  recentLogNames: string[];
  onlineNames: string[];
}): PlayerRecord[] {
  const map = new Map<string, PlayerRecord>();
  const ensure = (name: string, uuid?: string | null): PlayerRecord => {
    const key = name.toLowerCase();
    let rec = map.get(key);
    if (!rec) {
      rec = {
        name,
        uuid: uuid ?? null,
        platform: detectPlayerPlatform(name, uuid),
        isOp: false,
        isWhitelisted: false,
        isBanned: false,
        banReason: null,
        online: false,
        lastSeen: null,
      };
      map.set(key, rec);
    } else if (!rec.uuid && uuid) {
      rec.uuid = uuid;
      rec.platform = detectPlayerPlatform(rec.name, rec.uuid);
    }
    return rec;
  };

  for (const u of params.usercache) {
    if (!u?.name) continue;
    const rec = ensure(u.name, u.uuid);
    rec.lastSeen = u.expiresOn ?? rec.lastSeen;
  }
  for (const o of params.ops) {
    if (!o?.name) continue;
    const rec = ensure(o.name, o.uuid);
    rec.isOp = true;
  }
  for (const w of params.whitelist) {
    if (!w?.name) continue;
    const rec = ensure(w.name, w.uuid);
    rec.isWhitelisted = true;
  }
  for (const b of params.banned) {
    if (!b?.name) continue;
    const rec = ensure(b.name, b.uuid);
    rec.isBanned = true;
    rec.banReason = b.reason ?? 'Sin motivo especificado';
  }
  for (const n of params.recentLogNames) {
    if (!n) continue;
    ensure(n);
  }
  for (const n of params.onlineNames) {
    if (!n) continue;
    const rec = ensure(n);
    rec.online = true;
  }

  return Array.from(map.values()).sort((a, b) => {
    if (a.online !== b.online) return a.online ? -1 : 1;
    if (a.isOp !== b.isOp) return a.isOp ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}

export async function getPlayersOverview(): Promise<PlayersOverview> {
  const ops = readJsonArraySafe<OpEntry>(resolveSafeChild(config.serverDir, 'ops.json'));
  const whitelist = readJsonArraySafe<WhitelistEntry>(resolveSafeChild(config.serverDir, 'whitelist.json'));
  const banned = readJsonArraySafe<BannedEntry>(resolveSafeChild(config.serverDir, 'banned-players.json'));
  const usercache = readJsonArraySafe<UserCacheEntry>(resolveSafeChild(config.serverDir, 'usercache.json'));
  const props = readServerProperties();
  const rconCfg = getRconConfig();

  const logLines = readLogTail(getLogFilePath(), config.logTailLines);
  const analysis = analyzeLogs(logLines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
  const recentJoined: string[] = [];
  for (const line of logLines) {
    const m = line.match(/:\s+(\.?[A-Za-z0-9_]{2,20})\s+joined the game/);
    if (m && !recentJoined.includes(m[1])) recentJoined.push(m[1]);
  }

  let onlineNames = [...analysis.playersOnlineEstimate];
  if (!config.dryRun) {
    const ping = await pingMinecraftJava('127.0.0.1', config.endpoints.javaPort, 1200);
    if (ping.online && ping.samplePlayers.length > 0) {
      onlineNames = ping.samplePlayers;
    }
  }

  const players = buildPlayersFromData({
    ops,
    whitelist,
    banned,
    usercache,
    recentLogNames: recentJoined,
    onlineNames,
  });

  return {
    ok: true,
    dryRun: config.dryRun,
    rconEnabled: rconCfg.enabled,
    whitelistEnabled: (props['white-list'] ?? 'false').toLowerCase() === 'true',
    players,
    onlineCount: players.filter((p) => p.online).length,
    counts: {
      total: players.length,
      java: players.filter((p) => p.platform === 'Java').length,
      bedrock: players.filter((p) => p.platform === 'Bedrock').length,
      ops: players.filter((p) => p.isOp).length,
      whitelisted: players.filter((p) => p.isWhitelisted).length,
      banned: players.filter((p) => p.isBanned).length,
    },
    recentFromLogs: recentJoined,
    warning: rconCfg.enabled
      ? undefined
      : 'RCON no está habilitado en server.properties: las acciones de kick requieren RCON, y los cambios en OP/Whitelist/Baneos se guardan en JSON (requieren reinicio para aplicarse en memoria).',
  };
}

export async function executePlayerAction(params: {
  action: PlayerActionType;
  target: unknown;
  reason?: string;
  actor: string;
}): Promise<{
  ok: true;
  method: 'rcon' | 'json';
  requiresRestart: boolean;
  dryRun: boolean;
  message: string;
  backupFile: string | null;
}> {
  const validActions: PlayerActionType[] = [
    'op',
    'deop',
    'kick',
    'ban',
    'pardon',
    'whitelist-add',
    'whitelist-remove',
  ];
  if (!validActions.includes(params.action)) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_PLAYER_ACTION',
      title: 'Acción de jugador no válida',
      message: `La acción "${String(params.action)}" no está soportada.`,
      cause: 'Se envió un identificador de acción desconocido.',
      nextStep: 'Usa una de las acciones disponibles en la pestaña Jugadores.',
    });
  }

  const targetCheck = validatePlayerTarget(params.target);
  if (!targetCheck.valid) {
    throw new AppError({
      statusCode: 400,
      code: 'INVALID_PLAYER_NAME',
      title: 'Nombre de jugador inválido',
      message: targetCheck.error ?? 'Nombre de jugador no válido.',
      cause: 'El nombre no cumple las reglas de Java (3-16 caracteres) o Bedrock/Floodgate (.Nombre).',
      nextStep: 'Corrige el nombre del jugador (recuerda el punto inicial para cuentas Bedrock de Floodgate) y vuelve a intentar.',
    });
  }

  const target = targetCheck.normalized;
  const reason = (params.reason ?? '').replace(/[\r\n\0]/g, ' ').trim().slice(0, 120);
  const rconCfg = getRconConfig();

  // Prefer RCON in production when enabled
  if (!config.dryRun && rconCfg.enabled) {
    const rconCmdMap: Record<PlayerActionType, string> = {
      op: `op ${target}`,
      deop: `deop ${target}`,
      kick: reason ? `kick ${target} ${reason}` : `kick ${target}`,
      ban: reason ? `ban ${target} ${reason}` : `ban ${target}`,
      pardon: `pardon ${target}`,
      'whitelist-add': `whitelist add ${target}`,
      'whitelist-remove': `whitelist remove ${target}`,
    };

    const res = await sendRconCommand(rconCfg, rconCmdMap[params.action]);
    store.addAudit({
      actor: params.actor,
      action: `player.${params.action}`,
      target,
      result: 'ok',
      detail: `RCON: ${res.response || 'ejecutado'}`,
    });
    return {
      ok: true,
      method: 'rcon',
      requiresRestart: false,
      dryRun: false,
      backupFile: null,
      message: `Acción "${params.action}" ejecutada en vivo por RCON para ${target}.${res.response ? ` (${res.response})` : ''}`,
    };
  }

  // Fallback: kick cannot work without RCON (unless simulating in DRY_RUN)
  if (params.action === 'kick') {
    if (config.dryRun) {
      store.addAudit({
        actor: params.actor,
        action: 'player.kick',
        target,
        result: 'dry_run',
        detail: reason || 'Simulación de expulsión',
      });
      return {
        ok: true,
        method: 'rcon',
        requiresRestart: false,
        dryRun: true,
        backupFile: null,
        message: `[SIMULACIÓN] Se expulsaría al jugador ${target}${reason ? ` (motivo: ${reason})` : ''}.`,
      };
    }
    throw new AppError({
      statusCode: 409,
      code: 'RCON_REQUIRED',
      title: 'RCON necesario para expulsar jugadores',
      message: `No se puede expulsar a ${target} porque RCON no está activado en server.properties.`,
      cause: 'Sin RCON el panel no puede enviar comandos en vivo a la consola de Minecraft.',
      nextStep: 'Activa enable-rcon=true y define rcon.password en server.properties (solo localhost 127.0.0.1), reinicia minecraft.service y vuelve a intentar.',
    });
  }

  // Safe JSON mutation with backup
  const usercache = readJsonArraySafe<UserCacheEntry>(resolveSafeChild(config.serverDir, 'usercache.json'));
  const cached = usercache.find((u) => u.name?.toLowerCase() === target.toLowerCase());
  const uuid = cached?.uuid ?? offlineUuidForName(target);
  let backupFile: string | null = null;

  if (params.action === 'op' || params.action === 'deop') {
    const opsPath = resolveSafeChild(config.serverDir, 'ops.json');
    backupFile = backupPlayerFile(opsPath);
    let ops = readJsonArraySafe<OpEntry>(opsPath);
    if (params.action === 'op') {
      if (!ops.some((o) => o.name.toLowerCase() === target.toLowerCase())) {
        ops.push({ uuid, name: target, level: 4, bypassesPlayerLimit: false });
      }
    } else {
      ops = ops.filter((o) => o.name.toLowerCase() !== target.toLowerCase());
    }
    writeJsonAtomic(opsPath, ops);
  } else if (params.action === 'whitelist-add' || params.action === 'whitelist-remove') {
    const wlPath = resolveSafeChild(config.serverDir, 'whitelist.json');
    backupFile = backupPlayerFile(wlPath);
    let wl = readJsonArraySafe<WhitelistEntry>(wlPath);
    if (params.action === 'whitelist-add') {
      if (!wl.some((w) => w.name.toLowerCase() === target.toLowerCase())) {
        wl.push({ uuid, name: target });
      }
    } else {
      wl = wl.filter((w) => w.name.toLowerCase() !== target.toLowerCase());
    }
    writeJsonAtomic(wlPath, wl);
  } else if (params.action === 'ban' || params.action === 'pardon') {
    const banPath = resolveSafeChild(config.serverDir, 'banned-players.json');
    backupFile = backupPlayerFile(banPath);
    let banned = readJsonArraySafe<BannedEntry>(banPath);
    if (params.action === 'ban') {
      banned = banned.filter((b) => b.name.toLowerCase() !== target.toLowerCase());
      banned.push({
        uuid,
        name: target,
        created: new Date().toISOString(),
        source: params.actor,
        expires: 'forever',
        reason: reason || 'Baneado desde CraftOps Panel',
      });
    } else {
      banned = banned.filter((b) => b.name.toLowerCase() !== target.toLowerCase());
    }
    writeJsonAtomic(banPath, banned);
  }

  store.addAudit({
    actor: params.actor,
    action: `player.${params.action}`,
    target,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: `JSON actualizado (respaldo: ${backupFile ?? 'nuevo archivo'}). Requiere reinicio/reload sin RCON.`,
  });

  const prefix = config.dryRun ? '[SIMULACIÓN] ' : '';
  return {
    ok: true,
    method: 'json',
    requiresRestart: !config.dryRun,
    dryRun: config.dryRun,
    backupFile,
    message: `${prefix}Cambio "${params.action}" guardado para ${target} en archivo JSON.${config.dryRun ? '' : ' Reinicia minecraft.service (o activa RCON) para aplicarlo en memoria.'}`,
  };
}

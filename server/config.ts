import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function envBool(key: string, fallback: boolean): boolean {
  const val = process.env[key];
  if (val === undefined || val.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(val.trim().toLowerCase());
}

function envInt(key: string, fallback: number, min?: number, max?: number): number {
  const raw = process.env[key];
  const parsed = raw !== undefined && raw.trim() !== '' ? Number.parseInt(raw, 10) : fallback;
  if (!Number.isFinite(parsed)) return fallback;
  let result = parsed;
  if (min !== undefined && result < min) result = min;
  if (max !== undefined && result > max) result = max;
  return result;
}

function envStr(key: string, fallback: string): string {
  const val = process.env[key];
  return val !== undefined && val.trim() !== '' ? val.trim() : fallback;
}

const dataDir = path.resolve(envStr('PANEL_DATA_DIR', './data'));

const configuredServerDir = envStr('MC_SERVER_DIR', '/root/minecraft-server');
const configuredBackupsDir = process.env.BACKUP_DIR?.trim()
  ? process.env.BACKUP_DIR.trim()
  : envStr('MC_BACKUPS_DIR', '/root/backups');

const explicitDryRun = process.env.DRY_RUN !== undefined && process.env.DRY_RUN.trim() !== '';
const autoLinuxProd = !explicitDryRun && process.platform === 'linux' && fs.existsSync(configuredServerDir);
const dryRun = explicitDryRun ? envBool('DRY_RUN', true) : !autoLinuxProd;
const dryRunReason = explicitDryRun
  ? `DRY_RUN=${dryRun} (definido en .env)`
  : autoLinuxProd
    ? `AUTO-PRODUCCIÓN (Linux detectado con ${configuredServerDir})`
    : `AUTO-DRY-RUN (no se encontró ${configuredServerDir} en ${process.platform})`;

const dryRunUseSandbox = dryRun && envBool('DRY_RUN_USE_SANDBOX', true);

const effectiveServerDir = dryRunUseSandbox
  ? path.join(dataDir, 'dry-run-server')
  : path.resolve(configuredServerDir);

const effectiveBackupsDir = dryRunUseSandbox
  ? path.join(dataDir, 'dry-run-backups')
  : path.resolve(configuredBackupsDir);

export type SchedulerMode = 'manual' | 'notify-only' | 'auto-plugins' | 'auto-core' | 'auto-all';

function parseSchedulerMode(raw: string): SchedulerMode {
  const valid: SchedulerMode[] = ['manual', 'notify-only', 'auto-plugins', 'auto-core', 'auto-all'];
  return valid.includes(raw as SchedulerMode) ? (raw as SchedulerMode) : 'notify-only';
}

export const config = {
  panelHost: envStr('PANEL_HOST', '127.0.0.1'),
  panelPort: envInt('PANEL_PORT', 3000, 1, 65535),
  nodeEnv: envStr('NODE_ENV', 'development'),
  cookieSecure: envBool('COOKIE_SECURE', false),
  trustProxy: envBool('TRUST_PROXY', false),
  allowedOrigin: envStr('ALLOWED_ORIGIN', ''),

  adminUsername: envStr('ADMIN_USERNAME', 'admin'),
  adminPasswordHash: envStr('ADMIN_PASSWORD_HASH', ''),
  adminPassword: envStr('ADMIN_PASSWORD', ''),
  panelAccessToken: envStr('PANEL_ACCESS_TOKEN', ''),
  sessionSecret: envStr('SESSION_SECRET', 'dev-only-insecure-secret-change-in-env'),
  sessionTtlHours: envInt('SESSION_TTL_HOURS', 12, 1, 168),

  rateLimitWindowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000, 1000, 3_600_000),
  rateLimitMax: envInt('RATE_LIMIT_MAX', 120, 10, 5000),
  loginRateLimitWindowMs: envInt('LOGIN_RATE_LIMIT_WINDOW_MS', 900_000, 5000, 3_600_000),
  loginRateLimitMax: envInt('LOGIN_RATE_LIMIT_MAX', 10, 3, 200),

  endpoints: {
    serverLanHost: envStr('SERVER_LAN_HOST', '192.168.100.98'),
    javaPort: envInt('JAVA_PORT', 25565, 1, 65535),
    bedrockUdpPort: envInt('BEDROCK_UDP_PORT', 19132, 1, 65535),
    stunPublicIp: envStr('STUN_PUBLIC_IP', '153.51.225.160'),
    stunObservedPort: envInt('STUN_OBSERVED_PORT', 19352, 1, 65535),
    playitBedrockAddr: envStr('PLAYIT_BEDROCK_ADDR', 'psychic-clemson.tun.ply.gg:19132'),
    playitUdpTarget: envStr('PLAYIT_UDP_TARGET', '147.185.221.218:33932'),
  },

  configuredServerDir,
  configuredBackupsDir,
  serverDir: effectiveServerDir,
  backupsDir: effectiveBackupsDir,
  serviceName: envStr('MC_SERVICE_NAME', 'minecraft.service'),
  jarName: envStr('MC_JAR_NAME', 'paper.jar'),
  jarStagingName: envStr('MC_JAR_STAGING_NAME', 'paper-new.jar'),
  jarBackupName: envStr('MC_JAR_BACKUP_NAME', 'paper.jar.bak'),
  pluginsDirName: envStr('MC_PLUGINS_DIR', 'plugins'),
  pluginsDisabledDirName: envStr('MC_PLUGINS_DISABLED_DIR', 'plugins-disabled'),
  logsRelPath: envStr('MC_LOGS_REL_PATH', 'logs/latest.log'),

  dataDir,
  quarantineDir: path.join(dataDir, 'quarantine'),
  cacheDir: path.join(dataDir, 'cache'),
  dryRun,
  dryRunReason,
  dryRunSeed: envBool('DRY_RUN_SEED', true),
  dryRunUseSandbox,

  coreStartupTimeoutMs: envInt('CORE_STARTUP_TIMEOUT_MS', 180_000, 1000, 600_000),
  maxUploadJarBytes: envInt('MAX_UPLOAD_JAR_MB', 120, 1, 512) * 1024 * 1024,
  minFreeDiskMb: envInt('MIN_FREE_DISK_MB', 1024, 64, 1_000_000),
  backupRetentionCount: envInt('BACKUP_RETENTION_COUNT', 14, 1, 200),
  logTailLines: envInt('LOG_TAIL_LINES', 250, 20, 2000),
  allowCompatibilityOverride: envBool('ALLOW_COMPATIBILITY_OVERRIDE', true),

  upstream: {
    enabled: envBool('UPSTREAM_FETCH_ENABLED', true),
    purpurApiBase: envStr('PURPUR_API_BASE', 'https://api.purpurmc.org/v2'),
    paperApiBase: envStr('PAPER_API_BASE', 'https://api.papermc.io/v2'),
    geyserApiBase: envStr('GEYSER_API_BASE', 'https://download.geysermc.org/v2'),
    hangarApiBase: envStr('HANGAR_API_BASE', 'https://hangar.papermc.io/api/v1'),
    modrinthApiBase: envStr('MODRINTH_API_BASE', 'https://api.modrinth.com/v2'),
    timeoutMs: envInt('UPSTREAM_TIMEOUT_MS', 12_000, 1000, 60_000),
    cacheTtlMs: envInt('UPSTREAM_CACHE_TTL_MS', 300_000, 5000, 3_600_000),
  },

  schedulerDefaults: {
    mode: parseSchedulerMode(envStr('SCHEDULER_DEFAULT_MODE', 'notify-only')),
    timezone: envStr('SCHEDULER_TZ', 'America/Santo_Domingo'),
    windowStart: envStr('SCHEDULER_WINDOW_START', '03:30'),
    windowEnd: envStr('SCHEDULER_WINDOW_END', '05:00'),
    requireEmptyServer: envBool('SCHEDULER_REQUIRE_EMPTY_SERVER', true),
    maxRetries: envInt('SCHEDULER_MAX_RETRIES', 2, 0, 10),
  },

  allowedUpstreamHosts: [
    'api.purpurmc.org',
    'api.papermc.io',
    'fill.papermc.io',
    'fill-data.papermc.io',
    'download.geysermc.org',
    'hangar.papermc.io',
    'hangarcdn.papermc.io',
    'api.modrinth.com',
    'cdn.modrinth.com',
    'ci.opencollab.dev',
    'ci.viaversion.com',
  ],

  allowedJarFilePattern: /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,120}\.jar$/,
  allowedBackupFilePattern: /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,120}\.tar\.gz$/,
} as const;

export function getPluginsDir(): string {
  return path.join(config.serverDir, config.pluginsDirName);
}

export function getPluginsDisabledDir(): string {
  return path.join(config.serverDir, config.pluginsDisabledDirName);
}

export function getLogFilePath(): string {
  return path.join(config.serverDir, config.logsRelPath);
}

export function getCoreJarPath(): string {
  return path.join(config.serverDir, config.jarName);
}

export function getCoreStagingJarPath(): string {
  return path.join(config.serverDir, config.jarStagingName);
}

export function getCoreBackupJarPath(): string {
  return path.join(config.serverDir, config.jarBackupName);
}

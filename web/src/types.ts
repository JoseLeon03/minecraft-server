export interface ErrorAlertPayload {
  ok: false;
  code: string;
  title: string;
  message: string;
  cause: string;
  nextStep: string;
  details?: string;
}

export type UpdateItemStatus =
  | 'up-to-date'
  | 'update-available'
  | 'incompatible'
  | 'updating'
  | 'error';

export interface UnifiedUpdateItem {
  target: 'core' | 'plugin';
  name: string;
  fileName: string;
  software?: 'purpur' | 'paper';
  currentVersion: string;
  latestVersion: string | null;
  hasUpdate: boolean;
  status: UpdateItemStatus;
  downloadUrl: string | null;
  sha256: string | null;
  compatibilityWarning: string | null;
  source: string;
  isFallback: boolean;
  isCriticalCrossplay: boolean;
  notes?: string;
}

export interface UpdateStepProgress {
  step: 1 | 2 | 3 | 4;
  label: string;
  status: 'pending' | 'running' | 'ok' | 'failed' | 'rolled_back';
  detail: string;
}

export interface UpdateStatusSnapshot {
  isUpdating: boolean;
  activeTarget: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  outcome: 'idle' | 'running' | 'success' | 'rolled_back' | 'failed';
  backupDir: string | null;
  steps: UpdateStepProgress[];
  lastError: string | null;
  lastCheckedAt: string | null;
}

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

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'DEBUG';
export type LogTag = 'Geyser' | 'Floodgate' | 'ViaVersion' | 'STUN' | 'NetherNet' | 'Server';

export interface ParsedLogLine {
  index: number;
  raw: string;
  timestamp: string | null;
  thread: string | null;
  level: LogLevel;
  source: string | null;
  message: string;
  tags: LogTag[];
}

export interface LogDiagnostic {
  id: string;
  kind: string;
  severity: 'critical' | 'warn' | 'info';
  title: string;
  detail: string;
  recommendation: string;
  line: string;
  lineIndex: number | null;
}

export interface PluginPin {
  pinnedVersion: string | null;
  sourceType: 'geysermc' | 'hangar' | 'modrinth' | 'custom' | 'none';
  sourceProject: string | null;
  customUrl?: string | null;
  autoUpdate: boolean;
}

export interface CompatibilityCheckItem {
  component: string;
  currentVersion: string;
  targetVersion: string;
  status: 'compatible' | 'warning' | 'blocked';
  reason: string;
}

export interface CompatibilityReport {
  overall: 'compatible' | 'warning' | 'blocked';
  canProceed: boolean;
  requiresOverride: boolean;
  summary: string;
  checks: CompatibilityCheckItem[];
}

export interface PluginLatestInfo {
  pluginName: string;
  sourceType: string;
  latestVersion: string | null;
  buildNumber: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  requiresMcMin: string | null;
  requiresProtocol: number | null;
  supportedMaxMc: string | null;
  channel: string | null;
  releaseUrl: string | null;
  fromCache: boolean;
  isFallback: boolean;
  warning?: string;
}

export interface InstalledPlugin {
  fileName: string;
  name: string;
  version: string;
  apiVersion: string | null;
  main: string | null;
  description: string | null;
  website: string | null;
  depend: string[];
  softdepend: string[];
  enabled: boolean;
  sizeBytes: number;
  sha256: string;
  jarValid: boolean;
  jarErrors: string[];
  isCriticalCrossplay: boolean;
  transport: string | null;
  configVersion: number | null;
  pin: PluginPin;
  latest?: PluginLatestInfo;
  compatibility?: CompatibilityReport;
}

export interface BackupMetadata {
  fileName: string;
  createdAt: string;
  kind: 'manual' | 'scheduled' | 'pre-core-update' | 'pre-plugin-update' | 'pre-restore';
  sizeBytes: number;
  sha256: string;
  coreVersion: string | null;
  includedPaths: string[];
  note: string;
  dryRun: boolean;
  verified: boolean;
}

export interface DashboardData {
  dryRun: boolean;
  paths: {
    configuredServerDir: string;
    configuredBackupsDir: string;
    effectiveServerDir: string;
    effectiveBackupsDir: string;
    usingSandbox: boolean;
  };
  service: {
    serviceName: string;
    activeState: 'active' | 'inactive' | 'failed' | 'activating' | 'deactivating' | 'unknown';
    subState: string;
    pid: number | null;
    memoryMb: number | null;
    cpuPercent: number | null;
    uptimeSeconds: number | null;
    dryRun: boolean;
    host: {
      platform: string;
      totalMemMb: number;
      freeMemMb: number;
      loadAvg1m: number;
      serverDiskFreeMb: number | null;
      serverDiskTotalMb: number | null;
      backupsDiskFreeMb: number | null;
      backupsDiskTotalMb: number | null;
    };
  };
  players: {
    online: number | null;
    max: number;
    names: string[];
    source: string;
  };
  core: {
    display: string;
    software: 'purpur' | 'paper';
    version: string | null;
    build: string | null;
    doneDetected: boolean;
    doneDurationSec: number | null;
    hasBackupJar: boolean;
  };
  endpoints: {
    lanJava: string;
    lanBedrock: string;
    stunPublicIp: string;
    stunObservedPort: number;
    bedrockUdpPort: number;
    stunPortMismatch: boolean;
    playitBedrockAddr: string;
    playitUdpTarget: string;
    panelBind: string;
  };
  geyserConfig: { transport: string | null; configVersion: number | null };
  plugins: InstalledPlugin[];
  failedJarFiles: string[];
  diagnostics: LogDiagnostic[];
  counts: {
    backups: number;
    unresolvedIncidents: number;
    warnLogs: number;
    errorLogs: number;
  };
  scheduler: {
    mode: string;
    windowStart: string;
    windowEnd: string;
    timezone: string;
    lockedOut: boolean;
    lastCheckAt: string | null;
  };
  lastBackup: BackupMetadata | null;
}

export interface CoreBuildInfo {
  software: 'purpur' | 'paper';
  version: string;
  build: string;
  downloadUrl: string;
  sha256: string | null;
  releaseDate: string | null;
  channel: 'default' | 'experimental';
  fromCache: boolean;
  isFallback: boolean;
}

export interface CoreCatalogResult {
  software: 'purpur' | 'paper';
  versions: string[];
  selectedVersion: string;
  builds: CoreBuildInfo[];
  source: 'live' | 'cache' | 'fallback';
  warning?: string;
}

export interface CoreUpgradeJob {
  id: string;
  software: 'purpur' | 'paper';
  targetVersion: string;
  targetBuild: string;
  startedAt: string;
  finishedAt: string | null;
  status: 'idle' | 'running' | 'completed' | 'rolled_back' | 'blocked' | 'failed';
  backupFile: string | null;
  stagingSha256: string | null;
  compatibility: CompatibilityReport | null;
  dryRun: boolean;
  error: string | null;
  steps: Array<{
    step: number;
    name: string;
    status: 'pending' | 'running' | 'ok' | 'warning' | 'failed' | 'rolled_back';
    detail: string;
  }>;
}

export interface CoreHistoryEntry {
  id: string;
  timestamp: string;
  software: 'purpur' | 'paper' | 'unknown';
  version: string;
  build: string;
  sha256: string | null;
  backupFile: string | null;
  source: 'manual' | 'scheduler' | 'rollback';
  status: 'success' | 'rolled_back' | 'failed' | 'dry_run';
  note: string;
}

export interface IncidentEntry {
  id: string;
  timestamp: string;
  severity: 'critical' | 'warn' | 'info';
  category: string;
  title: string;
  detail: string;
  actionTaken: string;
  relatedFiles?: string[];
  resolved: boolean;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  result: 'ok' | 'blocked' | 'error' | 'dry_run';
  detail?: string;
}

export interface SchedulerState {
  mode: 'manual' | 'notify-only' | 'auto-plugins' | 'auto-core' | 'auto-all';
  timezone: string;
  windowStart: string;
  windowEnd: string;
  daysOfWeek: number[];
  checkIntervalMinutes: number;
  requireEmptyServer: boolean;
  maxRetries: number;
  retryCount: number;
  lockedOut: boolean;
  lastCheckAt: string | null;
  lastRunAt: string | null;
  lastResult: string | null;
  backupScheduleEnabled: boolean;
  backupIntervalHours: number;
  lastScheduledBackupAt: string | null;
}

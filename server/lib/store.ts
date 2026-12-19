import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, type SchedulerMode } from '../config';

export interface CoreVersionHistoryEntry {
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

export interface PluginPinEntry {
  pinnedVersion: string | null;
  sourceType: 'geysermc' | 'hangar' | 'modrinth' | 'custom' | 'none';
  sourceProject: string | null;
  customUrl?: string | null;
  autoUpdate: boolean;
}

export interface IncidentEntry {
  id: string;
  timestamp: string;
  severity: 'critical' | 'warn' | 'info';
  category: 'core-update' | 'plugin-update' | 'scheduler' | 'rollback' | 'startup' | 'security';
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

export interface SchedulerConfigState {
  mode: SchedulerMode;
  timezone: string;
  windowStart: string; // HH:MM
  windowEnd: string;   // HH:MM
  daysOfWeek: number[]; // 0=Sun..6=Sat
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

export interface PanelState {
  pinnedCore: {
    software: 'purpur' | 'paper';
    version: string | null;
    build: string | null;
    locked: boolean;
  };
  coreHistory: CoreVersionHistoryEntry[];
  pluginPins: Record<string, PluginPinEntry>;
  scheduler: SchedulerConfigState;
  incidents: IncidentEntry[];
  auditLog: AuditLogEntry[];
  dryRunService: {
    status: 'active' | 'inactive';
    startedAt: string | null;
    pid: number | null;
    lastAction: string;
  };
}

function defaultState(): PanelState {
  return {
    pinnedCore: {
      software: 'purpur',
      version: '26.2',
      build: '2632',
      locked: false,
    },
    coreHistory: [
      {
        id: 'seed-purpur-26.2-2632',
        timestamp: new Date(Date.now() - 86_400_000 * 3).toISOString(),
        software: 'purpur',
        version: '26.2',
        build: '2632',
        sha256: null,
        backupFile: null,
        source: 'manual',
        status: 'success',
        note: 'Instalacion base detectada del entorno cross-play.',
      },
    ],
    pluginPins: {
      'Geyser-Spigot': {
        pinnedVersion: null,
        sourceType: 'geysermc',
        sourceProject: 'geyser',
        autoUpdate: true,
      },
      floodgate: {
        pinnedVersion: null,
        sourceType: 'geysermc',
        sourceProject: 'floodgate',
        autoUpdate: true,
      },
      ViaVersion: {
        pinnedVersion: null,
        sourceType: 'hangar',
        sourceProject: 'ViaVersion',
        autoUpdate: true,
      },
    },
    scheduler: {
      mode: config.schedulerDefaults.mode,
      timezone: config.schedulerDefaults.timezone,
      windowStart: config.schedulerDefaults.windowStart,
      windowEnd: config.schedulerDefaults.windowEnd,
      daysOfWeek: [0, 1, 2, 3, 4, 5, 6],
      checkIntervalMinutes: 30,
      requireEmptyServer: config.schedulerDefaults.requireEmptyServer,
      maxRetries: config.schedulerDefaults.maxRetries,
      retryCount: 0,
      lockedOut: false,
      lastCheckAt: null,
      lastRunAt: null,
      lastResult: null,
      backupScheduleEnabled: true,
      backupIntervalHours: 12,
      lastScheduledBackupAt: null,
    },
    incidents: [],
    auditLog: [],
    dryRunService: {
      status: 'active',
      startedAt: new Date(Date.now() - 3_600_000 * 5).toISOString(),
      pid: 18432,
      lastAction: 'Estado inicial simulado (active)',
    },
  };
}

class StateStore {
  private state: PanelState;
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.join(dataDir, 'panel-state.json');
    fs.mkdirSync(dataDir, { recursive: true });
    this.state = this.load();
  }

  private load(): PanelState {
    if (!fs.existsSync(this.filePath)) {
      const initial = defaultState();
      this.writeAtomic(initial);
      return initial;
    }
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PanelState>;
      const base = defaultState();
      return {
        ...base,
        ...parsed,
        pinnedCore: { ...base.pinnedCore, ...(parsed.pinnedCore ?? {}) },
        scheduler: { ...base.scheduler, ...(parsed.scheduler ?? {}) },
        pluginPins: { ...base.pluginPins, ...(parsed.pluginPins ?? {}) },
        dryRunService: { ...base.dryRunService, ...(parsed.dryRunService ?? {}) },
        coreHistory: Array.isArray(parsed.coreHistory) ? parsed.coreHistory : base.coreHistory,
        incidents: Array.isArray(parsed.incidents) ? parsed.incidents : base.incidents,
        auditLog: Array.isArray(parsed.auditLog) ? parsed.auditLog : base.auditLog,
      };
    } catch {
      const fallback = defaultState();
      this.writeAtomic(fallback);
      return fallback;
    }
  }

  private writeAtomic(data: PanelState): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmpPath, this.filePath);
  }

  get(): PanelState {
    return this.state;
  }

  save(): void {
    this.writeAtomic(this.state);
  }

  update(mutator: (state: PanelState) => void): PanelState {
    mutator(this.state);
    this.save();
    return this.state;
  }

  addCoreHistory(entry: Omit<CoreVersionHistoryEntry, 'id' | 'timestamp'>): CoreVersionHistoryEntry {
    const full: CoreVersionHistoryEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.state.coreHistory.unshift(full);
    this.state.coreHistory = this.state.coreHistory.slice(0, 60);
    this.save();
    return full;
  }

  addIncident(entry: Omit<IncidentEntry, 'id' | 'timestamp' | 'resolved'> & { resolved?: boolean }): IncidentEntry {
    const full: IncidentEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      resolved: entry.resolved ?? false,
      ...entry,
    };
    this.state.incidents.unshift(full);
    this.state.incidents = this.state.incidents.slice(0, 100);
    this.save();
    return full;
  }

  addAudit(entry: Omit<AuditLogEntry, 'id' | 'timestamp'>): AuditLogEntry {
    const full: AuditLogEntry = {
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.state.auditLog.unshift(full);
    this.state.auditLog = this.state.auditLog.slice(0, 200);
    this.save();
    return full;
  }
}

export const store = new StateStore(config.dataDir);

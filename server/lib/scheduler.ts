import { config, getLogFilePath, type SchedulerMode } from '../config';
import { store, type SchedulerConfigState } from './store';
import { pingMinecraftJava } from './mcPing';
import { analyzeLogs, readLogTail } from './logParser';
import { createBackup } from './backups';
import { checkPluginsUpdates, cleanupFailedJars, installPluginUpdate } from './pluginManager';
import { fetchCoreCatalog } from './upstream';
import { runGuidedCoreUpgrade } from './coreManager';

export interface SchedulerCheckSummary {
  checkedAt: string;
  mode: SchedulerMode;
  inWindow: boolean;
  playersOnline: number | null;
  playerCheckSource: 'slp' | 'log' | 'dry-run';
  coreUpdateAvailable: { software: 'purpur' | 'paper'; version: string; build: string } | null;
  pluginUpdatesAvailable: Array<{ name: string; fileName: string; current: string; latest: string; compatible: boolean }>;
  actionTaken: string;
  dryRun: boolean;
}

let intervalHandle: NodeJS.Timeout | null = null;
let tickRunning = false;

export function isWithinWindow(
  windowStart: string,
  windowEnd: string,
  daysOfWeek: number[],
  timezone: string,
  now = new Date(),
): boolean {
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(now);
    const weekdayStr = parts.find((p) => p.type === 'weekday')?.value ?? 'Sun';
    const hour = Number.parseInt(parts.find((p) => p.type === 'hour')?.value ?? '0', 10) % 24;
    const minute = Number.parseInt(parts.find((p) => p.type === 'minute')?.value ?? '0', 10);

    const dayMap: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const day = dayMap[weekdayStr] ?? now.getDay();
    if (!daysOfWeek.includes(day)) return false;

    const toMins = (hhmm: string) => {
      const [h, m] = hhmm.split(':').map((n) => Number.parseInt(n, 10));
      return (Number.isFinite(h) ? h : 0) * 60 + (Number.isFinite(m) ? m : 0);
    };
    const cur = hour * 60 + minute;
    const start = toMins(windowStart);
    const end = toMins(windowEnd);
    if (start <= end) return cur >= start && cur <= end;
    // Overnight window (e.g. 23:00 - 05:00)
    return cur >= start || cur <= end;
  } catch {
    return false;
  }
}

async function getCurrentPlayerCount(): Promise<{ count: number | null; source: 'slp' | 'log' | 'dry-run' }> {
  if (config.dryRun) {
    return { count: 0, source: 'dry-run' };
  }
  const ping = await pingMinecraftJava('127.0.0.1', config.endpoints.javaPort, 1800);
  if (ping.online && ping.playersOnline !== null) {
    return { count: ping.playersOnline, source: 'slp' };
  }
  const lines = readLogTail(getLogFilePath(), config.logTailLines);
  const analysis = analyzeLogs(lines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
  return { count: analysis.playersOnlineEstimate.length, source: 'log' };
}

export function updateSchedulerConfig(
  patch: Partial<SchedulerConfigState>,
  actor: string,
): SchedulerConfigState {
  const validModes: SchedulerMode[] = ['manual', 'notify-only', 'auto-plugins', 'auto-core', 'auto-all'];
  const state = store.update((s) => {
    if (patch.mode && validModes.includes(patch.mode)) s.scheduler.mode = patch.mode;
    if (typeof patch.timezone === 'string' && patch.timezone.trim()) s.scheduler.timezone = patch.timezone.trim();
    if (typeof patch.windowStart === 'string' && /^\d{2}:\d{2}$/.test(patch.windowStart)) {
      s.scheduler.windowStart = patch.windowStart;
    }
    if (typeof patch.windowEnd === 'string' && /^\d{2}:\d{2}$/.test(patch.windowEnd)) {
      s.scheduler.windowEnd = patch.windowEnd;
    }
    if (Array.isArray(patch.daysOfWeek)) {
      s.scheduler.daysOfWeek = patch.daysOfWeek.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6);
    }
    if (typeof patch.checkIntervalMinutes === 'number') {
      s.scheduler.checkIntervalMinutes = Math.max(5, Math.min(1440, Math.round(patch.checkIntervalMinutes)));
    }
    if (typeof patch.requireEmptyServer === 'boolean') {
      s.scheduler.requireEmptyServer = patch.requireEmptyServer;
    }
    if (typeof patch.maxRetries === 'number') {
      s.scheduler.maxRetries = Math.max(0, Math.min(10, Math.round(patch.maxRetries)));
    }
    if (typeof patch.backupScheduleEnabled === 'boolean') {
      s.scheduler.backupScheduleEnabled = patch.backupScheduleEnabled;
    }
    if (typeof patch.backupIntervalHours === 'number') {
      s.scheduler.backupIntervalHours = Math.max(1, Math.min(168, Math.round(patch.backupIntervalHours)));
    }
    if (patch.lockedOut === false) {
      s.scheduler.lockedOut = false;
      s.scheduler.retryCount = 0;
    }
  });

  store.addAudit({
    actor,
    action: 'scheduler.config',
    target: state.scheduler.mode,
    result: 'ok',
    detail: `ventana=${state.scheduler.windowStart}-${state.scheduler.windowEnd} emptyOnly=${state.scheduler.requireEmptyServer}`,
  });

  return state.scheduler;
}

export async function runSchedulerCheck(options: {
  actor: string;
  forceDryRun?: boolean;
  bypassWindow?: boolean;
}): Promise<SchedulerCheckSummary> {
  if (tickRunning) {
    throw new Error('El scheduler ya esta ejecutando una comprobacion.');
  }
  tickRunning = true;

  try {
    const sched = store.get().scheduler;
    const pinned = store.get().pinnedCore;
    const inWindow = isWithinWindow(sched.windowStart, sched.windowEnd, sched.daysOfWeek, sched.timezone);
    const players = await getCurrentPlayerCount();

    // Check scheduled backup
    if (!options.forceDryRun && sched.backupScheduleEnabled) {
      const lastMs = sched.lastScheduledBackupAt ? Date.parse(sched.lastScheduledBackupAt) : 0;
      if (Date.now() - lastMs >= sched.backupIntervalHours * 3600_000) {
        try {
          await createBackup({
            kind: 'scheduled',
            actor: options.actor,
            note: `Snapshot programado cada ${sched.backupIntervalHours}h`,
          });
          store.update((s) => {
            s.scheduler.lastScheduledBackupAt = new Date().toISOString();
          });
        } catch (err) {
          store.addIncident({
            severity: 'warn',
            category: 'scheduler',
            title: 'Fallo en backup programado',
            detail: err instanceof Error ? err.message : String(err),
            actionTaken: 'Se reintentara en el proximo ciclo.',
          });
        }
      }
    }

    // Check core update
    let coreUpdateAvailable: SchedulerCheckSummary['coreUpdateAvailable'] = null;
    if (!pinned.locked) {
      const catalog = await fetchCoreCatalog(pinned.software, pinned.version ?? undefined);
      const latestBuild = catalog.builds[0];
      if (latestBuild && latestBuild.build !== pinned.build && Number(latestBuild.build) > Number(pinned.build ?? 0)) {
        coreUpdateAvailable = {
          software: latestBuild.software,
          version: latestBuild.version,
          build: latestBuild.build,
        };
      }
    }

    // Check plugin updates
    const plugins = await checkPluginsUpdates();
    const pluginUpdatesAvailable = plugins
      .filter((p) => p.enabled && p.pin.autoUpdate && !p.pin.pinnedVersion && p.latest?.latestVersion)
      .filter((p) => p.latest!.latestVersion !== p.version)
      .map((p) => ({
        name: p.name,
        fileName: p.fileName,
        current: p.version,
        latest: p.latest!.latestVersion!,
        compatible: p.compatibility ? p.compatibility.canProceed : true,
      }));

    let actionTaken = 'Solo comprobacion (ningun cambio aplicado).';
    const isDryRunCheck = Boolean(options.forceDryRun);
    const shouldApply =
      !isDryRunCheck &&
      sched.mode !== 'manual' &&
      sched.mode !== 'notify-only' &&
      !sched.lockedOut &&
      (inWindow || options.bypassWindow) &&
      (!sched.requireEmptyServer || players.count === 0);

    if (sched.lockedOut && !isDryRunCheck) {
      actionTaken = `Scheduler pausado por limite de reintentos (${sched.retryCount}/${sched.maxRetries}). Desbloquea manualmente.`;
    } else if (!isDryRunCheck && sched.mode !== 'manual' && sched.mode !== 'notify-only' && !inWindow && !options.bypassWindow) {
      actionTaken = `Fuera de la ventana programada (${sched.windowStart}-${sched.windowEnd} ${sched.timezone}).`;
    } else if (!isDryRunCheck && sched.requireEmptyServer && players.count !== null && players.count > 0) {
      actionTaken = `Pospuesto: hay ${players.count} jugador(es) conectado(s).`;
    } else if (shouldApply) {
      const actions: string[] = [];

      // Plugins first if mode allows
      if (sched.mode === 'auto-plugins' || sched.mode === 'auto-all') {
        for (const up of pluginUpdatesAvailable) {
          if (!up.compatible) {
            actions.push(`Bloqueado ${up.name} (${up.latest}): incompatibilidad`);
            continue;
          }
          try {
            await installPluginUpdate({
              fileName: up.fileName,
              actor: 'scheduler',
              targetVersion: up.latest,
            });
            actions.push(`Plugin ${up.name} → ${up.latest}`);
          } catch (err) {
            actions.push(`Fallo ${up.name}: ${err instanceof Error ? err.message : 'error'}`);
          }
        }
      }

      // Core update if mode allows
      if ((sched.mode === 'auto-core' || sched.mode === 'auto-all') && coreUpdateAvailable) {
        try {
          const job = await runGuidedCoreUpgrade({
            software: coreUpdateAvailable.software,
            version: coreUpdateAvailable.version,
            build: coreUpdateAvailable.build,
            actor: 'scheduler',
            source: 'scheduler',
          });
          if (job.status === 'rolled_back' || job.status === 'failed') {
            store.update((s) => {
              s.scheduler.retryCount += 1;
              if (s.scheduler.retryCount >= s.scheduler.maxRetries) {
                s.scheduler.lockedOut = true;
              }
            });
            actions.push(`Nucleo ${coreUpdateAvailable.software} ${coreUpdateAvailable.version}-${coreUpdateAvailable.build}: ${job.status}`);
          } else {
            store.update((s) => {
              s.scheduler.retryCount = 0;
            });
            actions.push(`Nucleo → ${coreUpdateAvailable.software} ${coreUpdateAvailable.version}-${coreUpdateAvailable.build}`);
          }
        } catch (err) {
          store.update((s) => {
            s.scheduler.retryCount += 1;
            if (s.scheduler.retryCount >= s.scheduler.maxRetries) {
              s.scheduler.lockedOut = true;
            }
          });
          actions.push(`Error nucleo: ${err instanceof Error ? err.message : 'error'}`);
        }
      }

      const cleaned = cleanupFailedJars('scheduler').moved;
      if (cleaned.length > 0) actions.push(`Cuarentena: ${cleaned.join(', ')}`);
      actionTaken = actions.length > 0 ? actions.join(' · ') : 'Sin actualizaciones pendientes para aplicar.';
    } else if (sched.mode === 'notify-only' && (coreUpdateAvailable || pluginUpdatesAvailable.length > 0)) {
      actionTaken = `Notificacion: ${coreUpdateAvailable ? '1 build de nucleo' : '0 nucleo'}, ${pluginUpdatesAvailable.length} plugin(s) con novedades.`;
    }

    const checkedAt = new Date().toISOString();
    store.update((s) => {
      s.scheduler.lastCheckAt = checkedAt;
      if (shouldApply) s.scheduler.lastRunAt = checkedAt;
      s.scheduler.lastResult = actionTaken;
    });

    return {
      checkedAt,
      mode: sched.mode,
      inWindow,
      playersOnline: players.count,
      playerCheckSource: players.source,
      coreUpdateAvailable,
      pluginUpdatesAvailable,
      actionTaken,
      dryRun: config.dryRun || isDryRunCheck,
    };
  } finally {
    tickRunning = false;
  }
}

export function startSchedulerLoop(): void {
  if (intervalHandle) return;
  intervalHandle = setInterval(() => {
    const sched = store.get().scheduler;
    if (sched.mode === 'manual' && !sched.backupScheduleEnabled) return;
    runSchedulerCheck({ actor: 'scheduler-daemon' }).catch(() => {
      // errors are logged in incidents
    });
  }, Math.max(5, store.get().scheduler.checkIntervalMinutes) * 60_000);
  intervalHandle.unref();
}

export function stopSchedulerLoop(): void {
  if (intervalHandle) {
    clearInterval(intervalHandle);
    intervalHandle = null;
  }
}

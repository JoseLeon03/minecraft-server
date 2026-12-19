import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  getCoreBackupJarPath,
  getCoreJarPath,
  getCoreStagingJarPath,
  getLogFilePath,
  getPluginsDir,
} from '../config';
import { analyzeLogs, readLogTail, scanFailedJarFiles } from './logParser';
import { buildZipBuffer, inspectJarFile } from './zipJar';
import { createBackup } from './backups';
import { controlService, getDiskSpaceMb } from './systemd';
import { downloadFileAllowlisted, fetchCoreCatalog } from './upstream';
import { evaluateCoreCompatibility, type CompatibilityReport } from './compatibility';
import { cleanupFailedJars, listInstalledPlugins } from './pluginManager';
import { store } from './store';

export interface UpgradeStepResult {
  step: 1 | 2 | 3 | 4 | 5;
  name: string;
  status: 'pending' | 'running' | 'ok' | 'warning' | 'failed' | 'rolled_back';
  detail: string;
  data?: Record<string, unknown>;
}

export interface CoreUpgradeJobState {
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
  steps: UpgradeStepResult[];
  dryRun: boolean;
  error: string | null;
}

let lastJob: CoreUpgradeJobState | null = null;
let upgradeInFlight = false;

export function getCoreUpgradeStatus(): {
  inFlight: boolean;
  lastJob: CoreUpgradeJobState | null;
  hasBackupJar: boolean;
  backupJarInfo: { sizeBytes: number; sha256: string; version: string | null; valid: boolean } | null;
  currentJarInfo: { sizeBytes: number; sha256: string; version: string | null; valid: boolean } | null;
  stagingJarExists: boolean;
} {
  const bakPath = getCoreBackupJarPath();
  const curPath = getCoreJarPath();
  const stgPath = getCoreStagingJarPath();

  const inspectSafe = (p: string) => {
    if (!fs.existsSync(p)) return null;
    try {
      const info = inspectJarFile(p);
      return {
        sizeBytes: info.sizeBytes,
        sha256: info.sha256,
        version: info.manifest['Implementation-Version'] ?? info.descriptor?.version ?? null,
        valid: info.valid,
      };
    } catch {
      return null;
    }
  };

  return {
    inFlight: upgradeInFlight,
    lastJob,
    hasBackupJar: fs.existsSync(bakPath),
    backupJarInfo: inspectSafe(bakPath),
    currentJarInfo: inspectSafe(curPath),
    stagingJarExists: fs.existsSync(stgPath),
  };
}

export interface AtomicSwapDeps {
  coreJarPath: string;
  stagingJarPath: string;
  backupJarPath: string;
  pluginsDir: string;
  stopService: () => Promise<void>;
  startService: () => Promise<void>;
  waitForHealthyStartup: () => Promise<{
    ok: boolean;
    reason?: string;
    disabledCriticalPlugins?: string[];
  }>;
  cleanupFailedOrphans: () => string[];
}

/**
 * Pure, testable atomic swap + startup verification + automatic rollback engine.
 * Preserves paper.jar.bak, promotes paper-new.jar -> paper.jar atomically,
 * verifies "Done" and that Geyser/Floodgate did not disable, and rolls back automatically on failure.
 */
export async function executeAtomicCoreSwapWithRollback(deps: AtomicSwapDeps): Promise<{
  outcome: 'success' | 'rolled_back';
  detail: string;
  disabledCriticalPlugins: string[];
  cleanedFailedJars: string[];
}> {
  if (!fs.existsSync(deps.stagingJarPath)) {
    throw new Error(`No existe JAR de staging: ${deps.stagingJarPath}`);
  }

  await deps.stopService();

  // Save current paper.jar -> paper.jar.bak before replacing
  const hadCurrent = fs.existsSync(deps.coreJarPath);
  if (hadCurrent) {
    fs.copyFileSync(deps.coreJarPath, deps.backupJarPath);
  }

  // Atomic rename on same filesystem
  fs.renameSync(deps.stagingJarPath, deps.coreJarPath);

  await deps.startService();
  const health = await deps.waitForHealthyStartup();
  const cleaned = deps.cleanupFailedOrphans();

  if (health.ok) {
    return {
      outcome: 'success',
      detail: 'Nuevo nucleo iniciado correctamente ("Done" detectado y plugins cross-play operativos).',
      disabledCriticalPlugins: [],
      cleanedFailedJars: cleaned,
    };
  }

  // Automatic rollback!
  await deps.stopService();
  if (hadCurrent && fs.existsSync(deps.backupJarPath)) {
    fs.copyFileSync(deps.backupJarPath, deps.coreJarPath);
  }
  await deps.startService();
  const postRollbackCleaned = deps.cleanupFailedOrphans();

  const critical = health.disabledCriticalPlugins ?? [];
  const reason = health.reason || 'El nuevo nucleo no completo el arranque dentro del timeout.';
  return {
    outcome: 'rolled_back',
    detail: `Rollback automatico ejecutado a paper.jar.bak. Motivo: ${reason}`,
    disabledCriticalPlugins: critical,
    cleanedFailedJars: Array.from(new Set([...cleaned, ...postRollbackCleaned])),
  };
}

async function waitForDoneAndCrossplayHealth(
  logStartSize: number,
  timeoutMs: number,
): Promise<{ ok: boolean; reason?: string; disabledCriticalPlugins?: string[] }> {
  if (config.dryRun) {
    // In dry-run mode simulate a clean boot message and verify log analysis
    return { ok: true };
  }

  const logPath = getLogFilePath();
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    if (!fs.existsSync(logPath)) continue;
    const stat = fs.statSync(logPath);
    const readFrom = stat.size >= logStartSize ? logStartSize : 0;
    const fd = fs.openSync(logPath, 'r');
    let chunk = '';
    try {
      const len = stat.size - readFrom;
      if (len > 0) {
        const buf = Buffer.alloc(Math.min(len, 1024 * 1024));
        fs.readSync(fd, buf, 0, buf.length, readFrom);
        chunk = buf.toString('utf8');
      }
    } finally {
      fs.closeSync(fd);
    }

    const lines = chunk.split(/\r?\n/).filter(Boolean);
    const analysis = analyzeLogs(lines, {
      expectedBedrockPort: config.endpoints.bedrockUdpPort,
      failedJarFilesOnDisk: scanFailedJarFiles(getPluginsDir()),
    });

    if (analysis.diagnostics.some((d) => d.kind === 'server-crash')) {
      return { ok: false, reason: 'Se detecto firma de crash en logs durante el arranque.' };
    }

    const criticalDisabled = analysis.disabledPlugins.filter((p) => /geyser|floodgate/i.test(p));
    if (analysis.doneDetected) {
      if (criticalDisabled.length > 0) {
        return {
          ok: false,
          reason: `Se deshabilito plugin critico de cross-play: ${criticalDisabled.join(', ')}.`,
          disabledCriticalPlugins: criticalDisabled,
        };
      }
      return { ok: true };
    }
  }

  return { ok: false, reason: `Timeout de ${Math.round(timeoutMs / 1000)}s esperando "Done (...s)!" en logs.` };
}

export async function runGuidedCoreUpgrade(params: {
  software: 'purpur' | 'paper';
  version: string;
  build: string;
  actor: string;
  source?: 'manual' | 'scheduler';
  confirmCompatibilityOverride?: boolean;
  simulateStartupFailure?: boolean;
}): Promise<CoreUpgradeJobState> {
  if (upgradeInFlight) {
    throw new Error('Ya existe una actualizacion de nucleo en curso.');
  }
  upgradeInFlight = true;

  const job: CoreUpgradeJobState = {
    id: `core-${Date.now()}`,
    software: params.software,
    targetVersion: params.version,
    targetBuild: params.build,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    status: 'running',
    backupFile: null,
    stagingSha256: null,
    compatibility: null,
    dryRun: config.dryRun,
    error: null,
    steps: [
      { step: 1, name: 'Preflight y backup obligatorio', status: 'pending', detail: 'En espera' },
      { step: 2, name: `Descarga a staging (${config.jarStagingName}) y validacion ZIP/SHA-256`, status: 'pending', detail: 'En espera' },
      { step: 3, name: 'Matriz de compatibilidad', status: 'pending', detail: 'En espera' },
      { step: 4, name: `Swap atomico a ${config.jarName} y espera de "Done"`, status: 'pending', detail: 'En espera' },
      { step: 5, name: 'Verificacion final / Rollback', status: 'pending', detail: 'En espera' },
    ],
  };
  lastJob = job;

  try {
    // STEP 1: Preflight + mandatory backup
    job.steps[0].status = 'running';
    const disk = await getDiskSpaceMb(config.serverDir);
    if (disk.freeMb !== null && disk.freeMb < config.minFreeDiskMb && !config.dryRun) {
      throw new Error(`Espacio insuficiente en disco: ${disk.freeMb} MB libres (minimo ${config.minFreeDiskMb} MB).`);
    }

    const snap = await createBackup({
      kind: 'pre-core-update',
      actor: params.actor,
      note: `Backup obligatorio antes de ${params.software} ${params.version}-${params.build}`,
    });
    job.backupFile = snap.fileName;
    job.steps[0].status = 'ok';
    job.steps[0].detail = `Disco OK${disk.freeMb ? ` (${disk.freeMb} MB libres)` : ''}. Backup creado: ${snap.fileName}`;
    job.steps[0].data = { backupFile: snap.fileName, diskFreeMb: disk.freeMb };

    // STEP 2: Download to staging + ZIP/JAR/SHA-256 validation
    job.steps[1].status = 'running';
    const catalog = await fetchCoreCatalog(params.software, params.version);
    const buildInfo = catalog.builds.find((b) => b.build === params.build) ?? {
      software: params.software,
      version: params.version,
      build: params.build,
      downloadUrl:
        params.software === 'purpur'
          ? `${config.upstream.purpurApiBase}/purpur/${encodeURIComponent(params.version)}/${encodeURIComponent(params.build)}/download`
          : `${config.upstream.paperApiBase}/projects/paper/versions/${encodeURIComponent(params.version)}/builds/${encodeURIComponent(params.build)}/downloads/paper-${encodeURIComponent(params.version)}-${encodeURIComponent(params.build)}.jar`,
      sha256: null,
      releaseDate: null,
      channel: 'default' as const,
      fromCache: false,
      isFallback: true,
    };

    const stagingPath = getCoreStagingJarPath();
    if (config.dryRun) {
      const simulatedJar = buildZipBuffer({
        'META-INF/MANIFEST.MF': [
          'Manifest-Version: 1.0',
          'Main-Class: io.papermc.paperclip.Main',
          `Implementation-Title: ${params.software === 'purpur' ? 'Purpur' : 'Paper'}`,
          `Implementation-Version: ${params.version}-${params.build}`,
          '',
        ].join('\r\n'),
        'META-INF/versions.list': `${params.version}\t${params.software}-${params.version}.jar\n`,
        'io/papermc/paperclip/Main.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
      });
      fs.writeFileSync(stagingPath, simulatedJar);
    } else {
      await downloadFileAllowlisted(buildInfo.downloadUrl, stagingPath);
    }

    const inspection = inspectJarFile(stagingPath, {
      expectedSha256: config.dryRun ? undefined : (buildInfo.sha256 ?? undefined),
      minBytes: config.dryRun ? 128 : 1024 * 1024,
    });
    if (!inspection.valid) {
      throw new Error(`Validacion de ${config.jarStagingName} fallida: ${inspection.errors.join('; ')}`);
    }
    job.stagingSha256 = inspection.sha256;
    job.steps[1].status = 'ok';
    job.steps[1].detail = `ZIP/JAR valido (${inspection.entryCount} entradas, SHA-256: ${inspection.sha256.slice(0, 16)}...).`;
    job.steps[1].data = { sha256: inspection.sha256, sizeBytes: inspection.sizeBytes, entries: inspection.entryCount };

    // STEP 3: Compatibility matrix
    job.steps[2].status = 'running';
    const { plugins, geyserConfig } = listInstalledPlugins();
    const lines = readLogTail(getLogFilePath(), config.logTailLines);
    const analysis = analyzeLogs(lines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
    const compatibility = evaluateCoreCompatibility({
      currentCoreVersion: analysis.coreVersion ?? store.get().pinnedCore.version,
      currentCoreSoftware: analysis.coreName ?? store.get().pinnedCore.software,
      targetCoreSoftware: params.software,
      targetCoreVersion: params.version,
      plugins: plugins.map((p) => ({
        name: p.name,
        version: p.version,
        apiVersion: p.apiVersion,
        configVersion: p.configVersion,
        enabled: p.enabled,
      })),
      configVersionCurrent: geyserConfig.configVersion,
      configVersionTarget: geyserConfig.configVersion === 33 ? 31 : geyserConfig.configVersion,
    });
    job.compatibility = compatibility;

    if (!compatibility.canProceed && !(params.confirmCompatibilityOverride && config.allowCompatibilityOverride)) {
      job.steps[2].status = 'failed';
      job.steps[2].detail = compatibility.summary;
      job.status = 'blocked';
      job.finishedAt = new Date().toISOString();
      if (fs.existsSync(stagingPath)) fs.unlinkSync(stagingPath);
      store.addAudit({
        actor: params.actor,
        action: 'core.upgrade',
        target: `${params.software} ${params.version}-${params.build}`,
        result: 'blocked',
        detail: compatibility.summary,
      });
      return job;
    }

    job.steps[2].status = compatibility.overall === 'warning' ? 'warning' : 'ok';
    job.steps[2].detail = compatibility.summary;

    // STEP 4 & 5: Atomic swap, start, wait for Done, or rollback
    job.steps[3].status = 'running';
    const logPath = getLogFilePath();
    const logStartSize = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;

    const swapResult = await executeAtomicCoreSwapWithRollback({
      coreJarPath: getCoreJarPath(),
      stagingJarPath: stagingPath,
      backupJarPath: getCoreBackupJarPath(),
      pluginsDir: getPluginsDir(),
      stopService: async () => {
        await controlService('stop', params.actor);
      },
      startService: async () => {
        await controlService('start', params.actor);
      },
      waitForHealthyStartup: async () => {
        if (params.simulateStartupFailure) {
          return {
            ok: false,
            reason: 'Fallo simulado de arranque (Geyser-Spigot deshabilitado).',
            disabledCriticalPlugins: ['Geyser-Spigot'],
          };
        }
        return waitForDoneAndCrossplayHealth(logStartSize, config.coreStartupTimeoutMs);
      },
      cleanupFailedOrphans: () => cleanupFailedJars(params.actor).moved,
    });

    if (swapResult.outcome === 'success') {
      job.steps[3].status = 'ok';
      job.steps[3].detail = `Swap atomico completado (${config.jarName}.bak guardado) y "Done" detectado.`;
      job.steps[4].status = 'ok';
      job.steps[4].detail = swapResult.detail;
      job.status = 'completed';

      store.update((s) => {
        s.pinnedCore.software = params.software;
        s.pinnedCore.version = params.version;
        s.pinnedCore.build = params.build;
      });
      store.addCoreHistory({
        software: params.software,
        version: params.version,
        build: params.build,
        sha256: job.stagingSha256,
        backupFile: job.backupFile,
        source: params.source ?? 'manual',
        status: config.dryRun ? 'dry_run' : 'success',
        note: `Flujo 5 pasos completado por ${params.actor}.`,
      });
      store.addAudit({
        actor: params.actor,
        action: 'core.upgrade',
        target: `${params.software} ${params.version}-${params.build}`,
        result: config.dryRun ? 'dry_run' : 'ok',
        detail: `backup=${job.backupFile} sha256=${job.stagingSha256?.slice(0, 12)}`,
      });
    } else {
      job.steps[3].status = 'failed';
      job.steps[3].detail = 'El arranque del nuevo nucleo fallo o deshabilito cross-play.';
      job.steps[4].status = 'rolled_back';
      job.steps[4].detail = swapResult.detail;
      job.status = 'rolled_back';

      store.addCoreHistory({
        software: params.software,
        version: params.version,
        build: params.build,
        sha256: job.stagingSha256,
        backupFile: job.backupFile,
        source: params.source ?? 'manual',
        status: 'rolled_back',
        note: swapResult.detail,
      });
      store.addIncident({
        severity: 'critical',
        category: 'rollback',
        title: `Rollback automatico tras fallo en ${params.software} ${params.version}-${params.build}`,
        detail: swapResult.detail,
        actionTaken: `Se restauro ${config.jarBackupName} → ${config.jarName} y se limpio cualquier *.jar.failed (${swapResult.cleanedFailedJars.join(', ') || 'ninguno'}).`,
        relatedFiles: [config.jarBackupName, ...(job.backupFile ? [job.backupFile] : [])],
      });
    }

    job.finishedAt = new Date().toISOString();
    return job;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    job.error = msg;
    job.status = 'failed';
    job.finishedAt = new Date().toISOString();
    const activeStep = job.steps.find((s) => s.status === 'running');
    if (activeStep) {
      activeStep.status = 'failed';
      activeStep.detail = msg;
    }
    const stg = getCoreStagingJarPath();
    if (fs.existsSync(stg)) {
      try { fs.unlinkSync(stg); } catch { /* ignore */ }
    }
    store.addIncident({
      severity: 'warn',
      category: 'core-update',
      title: `Actualizacion de nucleo interrumpida (${params.software} ${params.version}-${params.build})`,
      detail: msg,
      actionTaken: `No se reemplazo ${config.jarName}.`,
    });
    throw err;
  } finally {
    upgradeInFlight = false;
  }
}

export async function rollbackCoreFromBak(actor: string): Promise<{ ok: boolean; message: string; restoredSha256: string }> {
  const bakPath = getCoreBackupJarPath();
  const curPath = getCoreJarPath();
  if (!fs.existsSync(bakPath)) {
    throw new Error(`No existe ${config.jarBackupName} para hacer rollback.`);
  }
  const inspection = inspectJarFile(bakPath);
  if (!inspection.valid) {
    throw new Error(`${config.jarBackupName} fallo la validacion ZIP/JAR: ${inspection.errors.join('; ')}`);
  }

  await controlService('stop', actor);
  fs.copyFileSync(bakPath, curPath);
  await controlService('start', actor);

  const cleaned = cleanupFailedJars(actor).moved;
  const restoredVersion = inspection.manifest['Implementation-Version'] ?? 'desconocida';

  store.addCoreHistory({
    software: store.get().pinnedCore.software,
    version: restoredVersion,
    build: 'bak',
    sha256: inspection.sha256,
    backupFile: config.jarBackupName,
    source: 'rollback',
    status: config.dryRun ? 'dry_run' : 'success',
    note: `Rollback manual en 1 clic ejecutado por ${actor}.`,
  });

  store.addIncident({
    severity: 'info',
    category: 'rollback',
    title: 'Rollback manual a paper.jar.bak completado',
    detail: `Restaurada version ${restoredVersion} (sha256:${inspection.sha256.slice(0, 12)}).`,
    actionTaken: `Limpieza *.jar.failed: ${cleaned.length ? cleaned.join(', ') : 'ninguno'}.`,
    resolved: true,
  });

  store.addAudit({
    actor,
    action: 'core.rollback',
    target: config.jarBackupName,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: `Restaurado ${restoredVersion}`,
  });

  return {
    ok: true,
    restoredSha256: inspection.sha256,
    message: `${config.dryRun ? '[DRY-RUN] ' : ''}Rollback en 1 clic completado (${restoredVersion}).`,
  };
}

import fs from 'node:fs';
import path from 'node:path';
import {
  config,
  getCoreJarPath,
  getLogFilePath,
  getPluginsDir,
} from '../config';
import { AppError } from './errors';
import { resolveSafeChild, sha256File } from './security';
import { buildZipBuffer, inspectJarFile } from './zipJar';
import { analyzeLogs, readLogTail } from './logParser';
import { compareVersions, parseVersion } from './compatibility';
import { controlService, isServiceActive, waitForServiceActive } from './systemd';
import { checkPluginLatest, downloadFileAllowlisted, fetchCoreCatalog } from './upstream';
import { listInstalledPlugins } from './pluginManager';
import { store } from './store';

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

export interface UpdateStateSnapshot {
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

let isUpdating = false;
let lastCheckedAt: string | null = null;
let lastSnapshot: UpdateStateSnapshot = {
  isUpdating: false,
  activeTarget: null,
  startedAt: null,
  finishedAt: null,
  outcome: 'idle',
  backupDir: null,
  steps: [
    { step: 1, label: 'Creando backup', status: 'pending', detail: 'En espera' },
    { step: 2, label: 'Descargando y validando .jar', status: 'pending', detail: 'En espera' },
    { step: 3, label: 'Instalando', status: 'pending', detail: 'En espera' },
    { step: 4, label: 'Reiniciando y verificando', status: 'pending', detail: 'En espera' },
  ],
  lastError: null,
  lastCheckedAt: null,
};

export function getUpdateStatus(): UpdateStateSnapshot {
  return {
    ...lastSnapshot,
    isUpdating,
    lastCheckedAt,
    steps: lastSnapshot.steps.map((s) => ({ ...s })),
  };
}

export function isUpdateInProgress(): boolean {
  return isUpdating;
}

function compareCoreVersionStrings(current: string, latest: string): boolean {
  const curClean = current.replace(/^[a-zA-Z]+\s+/, '');
  const latClean = latest.replace(/^[a-zA-Z]+\s+/, '');
  if (curClean === latClean) return false;

  const curBuild = curClean.match(/-(\d+)$/);
  const latBuild = latClean.match(/-(\d+)$/);
  const curVer = parseVersion(curClean);
  const latVer = parseVersion(latClean);

  if (curVer && latVer) {
    const cmp = compareVersions(latVer, curVer);
    if (cmp !== 0) return cmp > 0;
  }
  if (curBuild && latBuild) {
    return Number.parseInt(latBuild[1], 10) > Number.parseInt(curBuild[1], 10);
  }
  return latClean !== curClean;
}

export function isNewerVersion(current: string | null | undefined, latest: string | null | undefined): boolean {
  if (!latest || !latest.trim()) return false;
  if (!current || current === 'desconocida') return true;
  if (current.trim().toLowerCase() === latest.trim().toLowerCase()) return false;

  const a = parseVersion(current);
  const b = parseVersion(latest);
  if (a && b) {
    const cmp = compareVersions(b, a);
    if (cmp !== 0) return cmp > 0;
  }

  // Compare trailing build numbers (e.g. b892 vs b895)
  const bCur = current.match(/b(\d+)$/i);
  const bLat = latest.match(/b(\d+)$/i);
  if (bCur && bLat) {
    return Number.parseInt(bLat[1], 10) > Number.parseInt(bCur[1], 10);
  }

  return compareCoreVersionStrings(current, latest);
}

function detectCurrentCoreFromDiskAndLogs(): {
  software: 'purpur' | 'paper';
  version: string;
  build: string;
  display: string;
  fileName: string;
} {
  const pinned = store.get().pinnedCore;
  const logLines = readLogTail(getLogFilePath(), config.logTailLines);
  const analysis = analyzeLogs(logLines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
  const jarPath = getCoreJarPath();

  let manifestVer: string | null = null;
  let manifestSoftware: 'purpur' | 'paper' | null = null;
  if (fs.existsSync(jarPath)) {
    try {
      const info = inspectJarFile(jarPath);
      const title = (info.manifest['Implementation-Title'] ?? '').toLowerCase();
      if (title.includes('paper')) manifestSoftware = 'paper';
      else if (title.includes('purpur')) manifestSoftware = 'purpur';
      manifestVer = info.manifest['Implementation-Version'] ?? null;
    } catch {
      // ignore unreadable jar here
    }
  }

  const software: 'purpur' | 'paper' =
    manifestSoftware ??
    (analysis.coreName?.toLowerCase() === 'paper' ? 'paper' : pinned.software);

  let version = analysis.coreVersion ?? pinned.version ?? '26.2';
  let build = analysis.coreBuild ?? pinned.build ?? '0';

  if (manifestVer) {
    const m = manifestVer.match(/^(\d+\.\d+(?:\.\d+)?)-(\d+)/);
    if (m) {
      version = m[1];
      build = m[2];
    }
  }

  const display = `${software === 'paper' ? 'Paper' : 'Purpur'} ${version}-${build}`;
  return {
    software,
    version,
    build,
    display,
    fileName: config.jarName,
  };
}

export async function checkAllUpdates(): Promise<{
  ok: true;
  checkedAt: string;
  dryRun: boolean;
  core: UnifiedUpdateItem;
  plugins: UnifiedUpdateItem[];
  items: UnifiedUpdateItem[];
  warnings: string[];
}> {
  const coreNow = detectCurrentCoreFromDiskAndLogs();
  const { plugins } = listInstalledPlugins();
  const warnings: string[] = [];

  // 1. Check core update (Purpur / Paper)
  const coreCatalog = await fetchCoreCatalog(coreNow.software, coreNow.version);
  if (coreCatalog.warning) {
    warnings.push(coreCatalog.warning);
  }
  const latestCoreBuild = coreCatalog.builds[0] ?? null;
  const latestCoreStr = latestCoreBuild ? `${latestCoreBuild.version}-${latestCoreBuild.build}` : null;
  const coreHasUpdate = Boolean(
    latestCoreBuild && isNewerVersion(`${coreNow.version}-${coreNow.build}`, latestCoreStr),
  );

  let coreCompatWarning: string | null = null;
  if (coreHasUpdate && latestCoreBuild) {
    const keyPlugins = plugins.filter((p) => p.enabled && /geyser|floodgate|viaversion/i.test(p.name));
    if (latestCoreBuild.version !== coreNow.version && keyPlugins.length > 0) {
      coreCompatWarning = `Cambio de rama (${coreNow.version} → ${latestCoreBuild.version}): confirma que ${keyPlugins.map((p) => p.name).join(', ')} ya soporten ${latestCoreBuild.version} antes de aplicar.`;
    }
  }

  const coreItem: UnifiedUpdateItem = {
    target: 'core',
    name: coreNow.software === 'paper' ? 'Paper (Núcleo)' : 'Purpur (Núcleo)',
    fileName: coreNow.fileName,
    software: coreNow.software,
    currentVersion: `${coreNow.version}-${coreNow.build}`,
    latestVersion: latestCoreStr,
    hasUpdate: coreHasUpdate,
    status: coreCompatWarning
      ? 'incompatible'
      : coreHasUpdate
        ? 'update-available'
        : 'up-to-date',
    downloadUrl: latestCoreBuild?.downloadUrl ?? null,
    sha256: latestCoreBuild?.sha256 ?? null,
    compatibilityWarning: coreCompatWarning,
    source: coreCatalog.source,
    isFallback: coreCatalog.source === 'fallback',
    isCriticalCrossplay: true,
    notes: coreCatalog.warning,
  };

  // 2. Check plugins (prioritize Geyser-Spigot, floodgate, ViaVersion)
  const pluginItems: UnifiedUpdateItem[] = [];
  for (const p of plugins) {
    if (!p.enabled) continue;
    const latestInfo = await checkPluginLatest({
      pluginName: p.name,
      sourceType: p.pin.sourceType,
      sourceProject: p.pin.sourceProject,
    });
    const latestVer = latestInfo.latestVersion;
    const hasUpdate = Boolean(latestVer && isNewerVersion(p.version, latestVer));
    let compatWarn: string | null = null;

    if (
      latestInfo.requiresMcMin &&
      parseVersion(latestInfo.requiresMcMin) &&
      parseVersion(coreNow.version) &&
      compareVersions(parseVersion(latestInfo.requiresMcMin)!, parseVersion(coreNow.version)!) > 0
    ) {
      compatWarn = `${p.name} ${latestVer ?? ''} requiere Minecraft ${latestInfo.requiresMcMin}, pero tu núcleo es ${coreNow.version}.`;
    } else if (latestInfo.warning && latestInfo.isFallback && p.pin.sourceType !== 'none') {
      compatWarn = null; // keep note separate so healthy fallback doesn't look broken
    }

    pluginItems.push({
      target: 'plugin',
      name: p.name,
      fileName: p.fileName,
      currentVersion: p.version,
      latestVersion: latestVer,
      hasUpdate,
      status: compatWarn
        ? 'incompatible'
        : hasUpdate
          ? 'update-available'
          : 'up-to-date',
      downloadUrl: latestInfo.downloadUrl,
      sha256: latestInfo.sha256,
      compatibilityWarning: compatWarn,
      source: latestInfo.isFallback ? 'referencia local' : latestInfo.sourceType,
      isFallback: latestInfo.isFallback,
      isCriticalCrossplay: p.isCriticalCrossplay,
      notes: latestInfo.warning,
    });
  }

  lastCheckedAt = new Date().toISOString();
  lastSnapshot.lastCheckedAt = lastCheckedAt;

  return {
    ok: true,
    checkedAt: lastCheckedAt,
    dryRun: config.dryRun,
    core: coreItem,
    plugins: pluginItems,
    items: [coreItem, ...pluginItems],
    warnings,
  };
}

function formatBackupTimestamp(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

export interface ApplyUpdateParams {
  target: 'core' | 'plugin';
  name: string;
  version?: string;
  confirm: boolean;
  actor: string;
  simulateFailure?: boolean;
}

export interface ApplyUpdateHooks {
  downloadFn?: (url: string, destPath: string) => Promise<{ sizeBytes: number }>;
  stopServiceFn?: () => Promise<void>;
  startServiceFn?: () => Promise<void>;
  verifyActiveFn?: () => Promise<{ ok: boolean; reason?: string }>;
  isDryRun?: boolean;
}

/**
 * Unified, mutex-protected update runner with guaranteed try/finally lock release,
 * backup in BACKUP_DIR/updates/<timestamp>/, anti-HTML download validation,
 * systemctl is-active verification, and automatic rollback on failure.
 */
export async function applyUpdate(
  params: ApplyUpdateParams,
  hooks: ApplyUpdateHooks = {},
): Promise<{
  ok: true;
  dryRun: boolean;
  backupDir: string;
  target: 'core' | 'plugin';
  name: string;
  previousVersion: string;
  installedVersion: string;
  sha256: string;
  steps: UpdateStepProgress[];
  message: string;
}> {
  if (params.confirm !== true) {
    throw new AppError({
      statusCode: 400,
      code: 'CONFIRM_REQUIRED',
      title: 'Confirmación requerida',
      message: 'Debes confirmar la actualización antes de modificar archivos del servidor.',
      cause: 'La solicitud no incluyó confirm: true.',
      nextStep: 'Abre el modal de actualización, revisa los 3 puntos y pulsa "Confirmar y actualizar".',
    });
  }

  if (isUpdating) {
    throw new AppError({
      statusCode: 409,
      code: 'UPDATE_IN_PROGRESS',
      title: 'Ya hay una actualización en curso',
      message: `El panel está aplicando "${lastSnapshot.activeTarget ?? 'una actualización'}".`,
      cause: 'Dos actualizaciones simultáneas podrían corromper los archivos JAR o reiniciar el servicio a destiempo.',
      nextStep: 'Espera unos segundos a que termine la operación actual y vuelve a intentarlo.',
    });
  }

  const effectiveDryRun = hooks.isDryRun ?? config.dryRun;
  isUpdating = true;

  const steps: UpdateStepProgress[] = [
    { step: 1, label: 'Creando backup', status: 'pending', detail: 'En espera' },
    { step: 2, label: 'Descargando y validando .jar', status: 'pending', detail: 'En espera' },
    { step: 3, label: 'Instalando', status: 'pending', detail: 'En espera' },
    { step: 4, label: 'Reiniciando y verificando', status: 'pending', detail: 'En espera' },
  ];

  lastSnapshot = {
    isUpdating: true,
    activeTarget: `${params.target}:${params.name}`,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    outcome: 'running',
    backupDir: null,
    steps,
    lastError: null,
    lastCheckedAt,
  };

  let backupDir = '';
  let backupJarCopy = '';
  let targetJarPath = '';
  let tempJarPath = '';
  let didReplaceJar = false;

  const stopFn = hooks.stopServiceFn ?? (() => controlService('stop', params.actor).then(() => undefined));
  const startFn = hooks.startServiceFn ?? (() => controlService('start', params.actor).then(() => undefined));

  try {
    // Resolve target JAR path & metadata
    let previousVersion = 'desconocida';
    let targetVersion = params.version?.trim() || '';
    let downloadUrl: string | null = null;
    let expectedSha256: string | undefined;
    let isCore = params.target === 'core';
    let displayName = params.name;

    if (isCore) {
      const coreNow = detectCurrentCoreFromDiskAndLogs();
      targetJarPath = getCoreJarPath();
      previousVersion = `${coreNow.version}-${coreNow.build}`;
      displayName = coreNow.software === 'paper' ? 'Paper' : 'Purpur';

      const catalog = await fetchCoreCatalog(coreNow.software, coreNow.version);
      const selectedBuild = targetVersion
        ? catalog.builds.find((b) => `${b.version}-${b.build}` === targetVersion || b.build === targetVersion)
        : catalog.builds[0];

      if (selectedBuild) {
        targetVersion = `${selectedBuild.version}-${selectedBuild.build}`;
        downloadUrl = selectedBuild.downloadUrl;
        expectedSha256 = selectedBuild.sha256 ?? undefined;
      } else if (!targetVersion) {
        throw new AppError({
          statusCode: 502,
          code: 'NO_CORE_BUILD_FOUND',
          title: 'No se encontró una versión descargable del núcleo',
          message: `No se hallaron builds disponibles para ${displayName} ${coreNow.version}.`,
          cause: 'La API oficial de Purpur/Paper no devolvió builds para esta versión o no hay conexión.',
          nextStep: 'Pulsa "Buscar actualizaciones" más tarde o verifica la conectividad del servidor Ubuntu.',
        });
      }
    } else {
      const { plugins } = listInstalledPlugins();
      const plugin = plugins.find(
        (p) =>
          p.name.toLowerCase() === params.name.toLowerCase() ||
          p.fileName.toLowerCase() === params.name.toLowerCase(),
      );
      if (!plugin) {
        throw new AppError({
          statusCode: 404,
          code: 'PLUGIN_NOT_FOUND',
          title: 'Plugin no encontrado',
          message: `No se encontró el plugin "${params.name}" en ${config.pluginsDirName}/.`,
          cause: 'El archivo .jar pudo haber sido renombrado, deshabilitado o eliminado.',
          nextStep: 'Actualiza la lista con "Buscar actualizaciones" y verifica que el plugin esté habilitado.',
        });
      }
      targetJarPath = resolveSafeChild(getPluginsDir(), plugin.fileName);
      previousVersion = plugin.version;
      displayName = plugin.name;

      const latestInfo = await checkPluginLatest({
        pluginName: plugin.name,
        sourceType: plugin.pin.sourceType,
        sourceProject: plugin.pin.sourceProject,
      });
      targetVersion = targetVersion || latestInfo.latestVersion || '';
      downloadUrl = latestInfo.downloadUrl;
      expectedSha256 = latestInfo.sha256 ?? undefined;

      if (!effectiveDryRun && !downloadUrl) {
        throw new AppError({
          statusCode: 422,
          code: 'NO_DOWNLOAD_URL',
          title: `Sin URL oficial de descarga para ${displayName}`,
          message: `No se encontró una URL directa para descargar ${displayName} ${targetVersion}.`,
          cause: 'La fuente configurada (Hangar/Modrinth/GeyserMC) no publicó un enlace directo para este artefacto o no hay fuente asignada.',
          nextStep: 'Puedes subir el archivo .jar manualmente desde la gestión de plugins o configurar la fuente en Hangar/Modrinth.',
        });
      }
    }

    // Ensure target parent directory exists before starting backup/download
    const targetParent = path.dirname(targetJarPath);
    if (!fs.existsSync(targetParent)) {
      throw new AppError({
        statusCode: 404,
        code: 'SERVER_DIR_MISSING',
        title: 'Carpeta del servidor no encontrada',
        message: `La carpeta ${targetParent} no existe o no es accesible.`,
        cause: 'MC_SERVER_DIR en .env puede apuntar a una ruta incorrecta o el directorio no tiene permisos.',
        nextStep: 'Revisa MC_SERVER_DIR=/root/minecraft-server en tu archivo .env y verifica los permisos.',
      });
    }

    // STEP 1: Backup in BACKUP_DIR/updates/<timestamp>/
    steps[0].status = 'running';
    steps[0].detail = 'Creando copia de seguridad previa...';
    const ts = formatBackupTimestamp();
    backupDir = path.join(config.backupsDir, 'updates', ts);
    fs.mkdirSync(backupDir, { recursive: true });
    lastSnapshot.backupDir = backupDir;

    if (fs.existsSync(targetJarPath)) {
      backupJarCopy = path.join(backupDir, `${path.basename(targetJarPath)}.bak`);
      fs.copyFileSync(targetJarPath, backupJarCopy);
    }
    const propsPath = path.join(config.serverDir, 'server.properties');
    if (fs.existsSync(propsPath)) {
      fs.copyFileSync(propsPath, path.join(backupDir, 'server.properties.bak'));
    }
    fs.writeFileSync(
      path.join(backupDir, 'update-meta.json'),
      JSON.stringify(
        {
          timestamp: new Date().toISOString(),
          actor: params.actor,
          target: params.target,
          name: displayName,
          previousVersion,
          targetVersion,
          targetJarPath,
          dryRun: effectiveDryRun,
        },
        null,
        2,
      ),
      'utf8',
    );
    steps[0].status = 'ok';
    steps[0].detail = `Backup creado en ${backupDir}`;

    // STEP 2: Download to temp file & validate (reject HTML error pages!)
    steps[1].status = 'running';
    steps[1].detail = `Descargando ${displayName} ${targetVersion} a archivo temporal...`;
    tempJarPath = `${targetJarPath}.${Date.now()}.tmp.jar`;

    if (hooks.downloadFn) {
      await hooks.downloadFn(downloadUrl ?? 'https://download.geysermc.org/mock.jar', tempJarPath);
    } else if (effectiveDryRun) {
      const dummyEntries: Record<string, string | Buffer> = {
        'META-INF/MANIFEST.MF': `Manifest-Version: 1.0\r\nImplementation-Title: ${displayName}\r\nImplementation-Version: ${targetVersion}\r\n\r\n`,
        'org/craftops/Stub.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
      };
      if (isCore) {
        dummyEntries['META-INF/versions.list'] = `${targetVersion}\t${displayName.toLowerCase()}.jar\n`;
      } else {
        dummyEntries['plugin.yml'] = `name: ${displayName}\nversion: ${targetVersion}\nmain: org.craftops.Stub\napi-version: "1.21"\n`;
      }
      fs.writeFileSync(tempJarPath, buildZipBuffer(dummyEntries));
    } else {
      if (!downloadUrl) {
        throw new Error('URL de descarga no disponible');
      }
      await downloadFileAllowlisted(downloadUrl, tempJarPath, 350 * 1024 * 1024, {
        requireJarMagic: true,
        minBytes: isCore ? 1024 * 1024 : 1024,
      });
    }

    const inspection = inspectJarFile(tempJarPath, {
      requirePluginDescriptor: !isCore,
      expectedSha256: effectiveDryRun || hooks.downloadFn ? undefined : expectedSha256,
      minBytes: effectiveDryRun || hooks.downloadFn ? 64 : isCore ? 1024 * 1024 : 1024,
    });
    if (!inspection.valid) {
      throw new AppError({
        statusCode: 502,
        code: 'INVALID_JAR_ARTIFACT',
        title: 'El archivo descargado no es un .jar válido',
        message: `Se abortó la instalación de ${displayName} para proteger el servidor.`,
        cause: inspection.errors.join('; '),
        nextStep: 'Es posible que la API remota devolviera una página de error o archivo corrupto. Reintenta en unos minutos o sube el .jar manualmente.',
        details: inspection.errors.join('\n'),
      });
    }
    const downloadedSha256 = await sha256File(tempJarPath);
    steps[1].status = 'ok';
    steps[1].detail = `Archivo validado (${Math.round(inspection.sizeBytes / 1024)} KB · SHA-256 ${downloadedSha256.slice(0, 12)}…)`;

    // STEP 3: Stop service & atomic install
    steps[2].status = 'running';
    steps[2].detail = 'Deteniendo minecraft.service e instalando el nuevo archivo...';
    const logPath = getLogFilePath();
    const logStartSize = fs.existsSync(logPath) ? fs.statSync(logPath).size : 0;

    await stopFn();
    if (fs.existsSync(targetJarPath)) {
      fs.copyFileSync(targetJarPath, `${targetJarPath}.bak`);
    }
    fs.renameSync(tempJarPath, targetJarPath);
    didReplaceJar = true;
    steps[2].status = 'ok';
    steps[2].detail = `${path.basename(targetJarPath)} reemplazado de forma segura.`;

    // STEP 4: Restart & verify active (running) + no fatal errors
    steps[3].status = 'running';
    steps[3].detail = 'Iniciando minecraft.service y verificando salud...';
    await startFn();

    let verifyOk = true;
    let verifyReason = '';
    if (params.simulateFailure && effectiveDryRun) {
      verifyOk = false;
      verifyReason = 'Fallo simulado de arranque (Geyser-Spigot reportó error fatal en DRY-RUN).';
    } else if (hooks.verifyActiveFn) {
      const v = await hooks.verifyActiveFn();
      verifyOk = v.ok;
      verifyReason = v.reason ?? '';
    } else if (!effectiveDryRun) {
      // Wait for systemctl is-active minecraft.service to report active
      const active = await waitForServiceActive(35_000, 2000);
      if (!active) {
        verifyOk = false;
        verifyReason = `systemctl is-active ${config.serviceName} no devolvió "active" tras reiniciar.`;
      } else {
        // Give MC a few seconds to emit fatal errors if any
        await new Promise((r) => setTimeout(r, 4000));
        const stillActive = await isServiceActive();
        if (!stillActive) {
          verifyOk = false;
          verifyReason = `${config.serviceName} se detuvo inesperadamente pocos segundos después de iniciar.`;
        } else if (fs.existsSync(logPath)) {
          const stat = fs.statSync(logPath);
          const readFrom = stat.size >= logStartSize ? logStartSize : 0;
          const len = Math.min(stat.size - readFrom, 512 * 1024);
          if (len > 0) {
            const fd = fs.openSync(logPath, 'r');
            try {
              const buf = Buffer.alloc(len);
              fs.readSync(fd, buf, 0, len, readFrom);
              const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
              const analysis = analyzeLogs(lines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
              const fatalDiag = analysis.diagnostics.find((d) => d.kind === 'server-crash');
              const criticalDisabled = analysis.disabledPlugins.filter((p) => /geyser|floodgate/i.test(p));
              if (fatalDiag) {
                verifyOk = false;
                verifyReason = fatalDiag.title;
              } else if (criticalDisabled.length > 0) {
                verifyOk = false;
                verifyReason = `Plugin crítico deshabilitado al iniciar: ${criticalDisabled.join(', ')}`;
              }
            } finally {
              fs.closeSync(fd);
            }
          }
        }
      }
    }

    if (!verifyOk) {
      throw new AppError({
        statusCode: 500,
        code: 'POST_UPDATE_HEALTH_FAILED',
        title: 'El servidor no superó la verificación tras actualizar',
        message: verifyReason || 'El servicio no quedó estable tras instalar el nuevo JAR.',
        cause: 'El nuevo archivo puede ser incompatible con los plugins actuales o falló al arrancar.',
        nextStep: 'Se ejecutó rollback automático al respaldo anterior. Revisa el log en "Backups / Logs" antes de reintentar.',
        details: `Backup usado para rollback: ${backupDir}`,
      });
    }

    if (isCore) {
      const m = targetVersion.match(/^(\d+\.\d+(?:\.\d+)?)-(\d+)/);
      if (m) {
        store.update((s) => {
          s.pinnedCore.version = m[1];
          s.pinnedCore.build = m[2];
        });
        store.addCoreHistory({
          software: store.get().pinnedCore.software,
          version: m[1],
          build: m[2],
          sha256: downloadedSha256,
          backupFile: backupDir,
          source: 'manual',
          status: effectiveDryRun ? 'dry_run' : 'success',
          note: `Actualizado desde wizard por ${params.actor}.`,
        });
      }
    }

    steps[3].status = 'ok';
    steps[3].detail = effectiveDryRun
      ? '[SIMULACIÓN] Servicio activo y verificado.'
      : 'minecraft.service está active (running) sin errores fatales.';

    lastSnapshot = {
      ...lastSnapshot,
      finishedAt: new Date().toISOString(),
      outcome: 'success',
      steps: steps.map((s) => ({ ...s })),
      lastError: null,
    };

    store.addAudit({
      actor: params.actor,
      action: `update.${params.target}`,
      target: `${displayName} ${previousVersion} → ${targetVersion}`,
      result: effectiveDryRun ? 'dry_run' : 'ok',
      detail: `Backup: ${backupDir} · SHA-256: ${downloadedSha256.slice(0, 12)}`,
    });

    const prefix = effectiveDryRun ? '[SIMULACIÓN] ' : '';
    return {
      ok: true,
      dryRun: effectiveDryRun,
      backupDir,
      target: params.target,
      name: displayName,
      previousVersion,
      installedVersion: targetVersion,
      sha256: downloadedSha256,
      steps,
      message: `${prefix}${displayName} actualizado correctamente (${previousVersion} → ${targetVersion}).`,
    };
  } catch (err) {
    // Cleanup temp download
    if (tempJarPath && fs.existsSync(tempJarPath)) {
      try { fs.unlinkSync(tempJarPath); } catch { /* ignore */ }
    }

    const errMsg = err instanceof Error ? err.message : String(err);
    const activeStep = steps.find((s) => s.status === 'running');
    if (activeStep) {
      activeStep.status = 'failed';
      activeStep.detail = errMsg;
    }

    // Automatic rollback if JAR was already swapped
    if (didReplaceJar && backupJarCopy && fs.existsSync(backupJarCopy)) {
      try {
        await stopFn();
        fs.copyFileSync(backupJarCopy, targetJarPath);
        await startFn();
        steps[3].status = 'rolled_back';
        steps[3].detail = `Rollback automático completado desde ${backupJarCopy}.`;
        lastSnapshot.outcome = 'rolled_back';
      } catch (rbErr) {
        steps[3].detail = `Fallo en verificación y error en rollback: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`;
        lastSnapshot.outcome = 'failed';
      }
      store.addIncident({
        severity: 'critical',
        category: 'rollback',
        title: `Rollback automático en actualización de ${params.name}`,
        detail: errMsg,
        actionTaken: `Se restauró el archivo original desde ${backupDir}.`,
        relatedFiles: [backupDir],
      });
    } else {
      lastSnapshot.outcome = 'failed';
    }

    lastSnapshot.finishedAt = new Date().toISOString();
    lastSnapshot.lastError = errMsg;
    lastSnapshot.steps = steps.map((s) => ({ ...s }));

    store.addAudit({
      actor: params.actor,
      action: `update.${params.target}`,
      target: params.name,
      result: didReplaceJar ? 'blocked' : 'error',
      detail: errMsg,
    });

    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError({
      statusCode: 500,
      code: didReplaceJar ? 'UPDATE_ROLLED_BACK' : 'UPDATE_FAILED',
      title: didReplaceJar
        ? 'Actualización revertida automáticamente'
        : 'No se pudo completar la actualización',
      message: errMsg,
      cause: didReplaceJar
        ? 'El servidor falló al verificar la nueva versión; el panel restauró automáticamente la copia anterior.'
        : 'Ocurrió un fallo antes de reemplazar el archivo, por lo que tu servidor no fue alterado.',
      nextStep: backupDir
        ? `Revisa el log en "Backups / Logs". El respaldo previo sigue disponible en ${backupDir}.`
        : 'Revisa los detalles técnicos y vuelve a intentarlo.',
      details: errMsg,
    });
  } finally {
    // CRITICAL: ALWAYS release update lock so the panel can never stay stuck!
    isUpdating = false;
    lastSnapshot.isUpdating = false;
  }
}

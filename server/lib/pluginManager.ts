import fs from 'node:fs';
import path from 'node:path';
import { config, getLogFilePath, getPluginsDir, getPluginsDisabledDir } from '../config';
import { inspectJarFile, parseSimpleYaml, buildZipBuffer } from './zipJar';
import { resolveSafeChild, sanitizeFileName } from './security';
import { analyzeLogs, readLogTail, scanFailedJarFiles } from './logParser';
import { evaluatePluginUpdateCompatibility, type CompatibilityReport } from './compatibility';
import { checkPluginLatest, downloadFileAllowlisted, type PluginLatestInfo } from './upstream';
import { createBackup } from './backups';
import { store, type PluginPinEntry } from './store';

export interface InstalledPluginInfo {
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
  pin: PluginPinEntry;
  latest?: PluginLatestInfo;
  compatibility?: CompatibilityReport;
}

function readGeyserConfigDetails(): { transport: string | null; configVersion: number | null } {
  const cfgPath = path.join(getPluginsDir(), 'Geyser-Spigot', 'config.yml');
  if (!fs.existsSync(cfgPath)) return { transport: null, configVersion: null };
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    const transportMatch = raw.match(/^\s*transport\s*:\s*([a-zA-Z0-9_-]+)/m);
    const cfgVerMatch = raw.match(/^\s*config-version\s*:\s*(\d+)/m);
    return {
      transport: transportMatch ? transportMatch[1].toLowerCase() : null,
      configVersion: cfgVerMatch ? Number.parseInt(cfgVerMatch[1], 10) : null,
    };
  } catch {
    return { transport: null, configVersion: null };
  }
}

function defaultPinForPlugin(name: string): PluginPinEntry {
  const existing = store.get().pluginPins[name];
  if (existing) return existing;
  const low = name.toLowerCase();
  if (low.includes('geyser')) {
    return { pinnedVersion: null, sourceType: 'geysermc', sourceProject: 'geyser', autoUpdate: true };
  }
  if (low.includes('floodgate')) {
    return { pinnedVersion: null, sourceType: 'geysermc', sourceProject: 'floodgate', autoUpdate: true };
  }
  if (low.includes('viaversion')) {
    return { pinnedVersion: null, sourceType: 'hangar', sourceProject: 'ViaVersion', autoUpdate: true };
  }
  return { pinnedVersion: null, sourceType: 'none', sourceProject: null, autoUpdate: false };
}

function scanJarDirectory(dirPath: string, enabled: boolean): InstalledPluginInfo[] {
  if (!fs.existsSync(dirPath)) return [];
  const files = fs.readdirSync(dirPath).filter((f) => f.toLowerCase().endsWith('.jar')).sort();
  const geyserCfg = readGeyserConfigDetails();
  const results: InstalledPluginInfo[] = [];

  for (const fileName of files) {
    const fullPath = resolveSafeChild(dirPath, fileName);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }

    let inspection;
    try {
      inspection = inspectJarFile(fullPath, { requirePluginDescriptor: false });
    } catch (err) {
      inspection = {
        valid: false,
        errors: [err instanceof Error ? err.message : 'Error leyendo JAR'],
        warnings: [],
        sizeBytes: stat.size,
        sha256: '',
        entryCount: 0,
        hasManifest: false,
        hasClasses: false,
        isPaperOrPluginJar: false,
        descriptor: null,
        manifest: {},
      };
    }

    const baseName = fileName.replace(/\.jar$/i, '');
    const name = inspection.descriptor?.name ?? baseName;
    const version = inspection.descriptor?.version ?? 'desconocida';
    const low = name.toLowerCase();
    const isGeyser = low.includes('geyser');
    const isFloodgate = low.includes('floodgate');

    results.push({
      fileName,
      name,
      version,
      apiVersion: inspection.descriptor?.apiVersion ?? null,
      main: inspection.descriptor?.main ?? null,
      description: inspection.descriptor?.description ?? null,
      website: inspection.descriptor?.website ?? null,
      depend: inspection.descriptor?.depend ?? [],
      softdepend: inspection.descriptor?.softdepend ?? [],
      enabled,
      sizeBytes: stat.size,
      sha256: inspection.sha256,
      jarValid: inspection.valid,
      jarErrors: inspection.errors,
      isCriticalCrossplay: isGeyser || isFloodgate,
      transport: isGeyser ? geyserCfg.transport : null,
      configVersion: isGeyser ? geyserCfg.configVersion : null,
      pin: defaultPinForPlugin(name),
    });
  }

  return results;
}

export function listInstalledPlugins(): {
  plugins: InstalledPluginInfo[];
  failedFiles: string[];
  geyserConfig: { transport: string | null; configVersion: number | null };
} {
  const enabled = scanJarDirectory(getPluginsDir(), true);
  const disabled = scanJarDirectory(getPluginsDisabledDir(), false);
  const failedFiles = scanFailedJarFiles(getPluginsDir());
  const plugins = [...enabled, ...disabled].sort((a, b) => {
    if (a.isCriticalCrossplay !== b.isCriticalCrossplay) return a.isCriticalCrossplay ? -1 : 1;
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return { plugins, failedFiles, geyserConfig: readGeyserConfigDetails() };
}

export function getDetectedCoreVersion(): string | null {
  const lines = readLogTail(getLogFilePath(), config.logTailLines);
  const analysis = analyzeLogs(lines, { expectedBedrockPort: config.endpoints.bedrockUdpPort });
  return analysis.coreVersion ?? store.get().pinnedCore.version;
}

export async function checkPluginsUpdates(): Promise<InstalledPluginInfo[]> {
  const { plugins } = listInstalledPlugins();
  const coreVersion = getDetectedCoreVersion();
  const via = plugins.find((p) => p.name.toLowerCase().includes('viaversion'));

  for (const plugin of plugins) {
    const latest = await checkPluginLatest({
      pluginName: plugin.name,
      sourceType: plugin.pin.sourceType,
      sourceProject: plugin.pin.sourceProject,
    });
    plugin.latest = latest;

    if (latest.latestVersion) {
      plugin.compatibility = evaluatePluginUpdateCompatibility({
        pluginName: plugin.name,
        currentPluginVersion: plugin.version,
        targetPluginVersion: latest.latestVersion,
        coreVersion,
        viaVersion: via?.version ?? null,
        viaSupportedMaxMc: via?.name.toLowerCase().includes('viaversion') ? '26.2' : null,
        targetRequiresMcMin: latest.requiresMcMin,
        targetRequiresProtocol: latest.requiresProtocol,
        currentConfigVersion: plugin.configVersion,
      });
    }
  }

  return plugins;
}

export function togglePluginEnabled(params: {
  fileName: string;
  enable: boolean;
  actor: string;
}): { ok: boolean; from: string; to: string } {
  if (!config.allowedJarFilePattern.test(params.fileName)) {
    throw new Error('Nombre de JAR invalido');
  }
  const enabledDir = getPluginsDir();
  const disabledDir = getPluginsDisabledDir();
  fs.mkdirSync(enabledDir, { recursive: true });
  fs.mkdirSync(disabledDir, { recursive: true });

  const srcDir = params.enable ? disabledDir : enabledDir;
  const dstDir = params.enable ? enabledDir : disabledDir;
  const srcPath = resolveSafeChild(srcDir, params.fileName);
  const dstPath = resolveSafeChild(dstDir, params.fileName);

  if (!fs.existsSync(srcPath)) {
    throw new Error(`No se encontro ${params.fileName} en ${params.enable ? config.pluginsDisabledDirName : config.pluginsDirName}/`);
  }
  if (fs.existsSync(dstPath)) {
    throw new Error(`Ya existe ${params.fileName} en ${params.enable ? config.pluginsDirName : config.pluginsDisabledDirName}/`);
  }

  fs.renameSync(srcPath, dstPath);

  store.addAudit({
    actor: params.actor,
    action: params.enable ? 'plugin.enable' : 'plugin.disable',
    target: params.fileName,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: `Movido a ${params.enable ? config.pluginsDirName : config.pluginsDisabledDirName}/`,
  });

  return { ok: true, from: srcPath, to: dstPath };
}

export function saveUploadedPluginJar(params: {
  tempFilePath: string;
  originalName: string;
  actor: string;
}): { fileName: string; inspection: ReturnType<typeof inspectJarFile> } {
  const safeName = sanitizeFileName(path.basename(params.originalName));
  if (!config.allowedJarFilePattern.test(safeName)) {
    throw new Error('Solo se permiten archivos .jar con nombre alfanumerico seguro.');
  }

  const inspection = inspectJarFile(params.tempFilePath, {
    requirePluginDescriptor: true,
    minBytes: 128,
  });
  if (!inspection.valid) {
    throw new Error(`JAR rechazado: ${inspection.errors.join('; ')}`);
  }

  fs.mkdirSync(getPluginsDir(), { recursive: true });
  const targetPath = resolveSafeChild(getPluginsDir(), safeName);
  const backupPath = `${targetPath}.bak`;

  if (fs.existsSync(targetPath)) {
    fs.copyFileSync(targetPath, backupPath);
  }
  fs.renameSync(params.tempFilePath, targetPath);

  store.addAudit({
    actor: params.actor,
    action: 'plugin.upload',
    target: safeName,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: `${inspection.descriptor?.name ?? safeName} v${inspection.descriptor?.version ?? '?'} · sha256:${inspection.sha256.slice(0, 12)}`,
  });

  return { fileName: safeName, inspection };
}

export function updatePluginPin(params: {
  pluginName: string;
  pin: Partial<PluginPinEntry>;
  actor: string;
}): PluginPinEntry {
  const current = defaultPinForPlugin(params.pluginName);
  const updated: PluginPinEntry = {
    pinnedVersion: params.pin.pinnedVersion !== undefined ? params.pin.pinnedVersion : current.pinnedVersion,
    sourceType: params.pin.sourceType ?? current.sourceType,
    sourceProject: params.pin.sourceProject !== undefined ? params.pin.sourceProject : current.sourceProject,
    customUrl: params.pin.customUrl !== undefined ? params.pin.customUrl : current.customUrl,
    autoUpdate: params.pin.autoUpdate !== undefined ? params.pin.autoUpdate : current.autoUpdate,
  };
  store.update((s) => {
    s.pluginPins[params.pluginName] = updated;
  });
  store.addAudit({
    actor: params.actor,
    action: 'plugin.pin',
    target: params.pluginName,
    result: 'ok',
    detail: `source=${updated.sourceType}:${updated.sourceProject ?? '-'} pin=${updated.pinnedVersion ?? 'auto'}`,
  });
  return updated;
}

export async function installPluginUpdate(params: {
  fileName: string;
  actor: string;
  targetVersion?: string;
  overrideCompatibility?: boolean;
  simulatedRequiresMcMin?: string | null;
  simulatedRequiresProtocol?: number | null;
}): Promise<{ ok: boolean; dryRun: boolean; compatibility: CompatibilityReport; backupFile: string | null; message: string }> {
  const { plugins } = listInstalledPlugins();
  const plugin = plugins.find((p) => p.fileName === params.fileName);
  if (!plugin) throw new Error(`Plugin no encontrado: ${params.fileName}`);

  const latest = await checkPluginLatest({
    pluginName: plugin.name,
    sourceType: plugin.pin.sourceType,
    sourceProject: plugin.pin.sourceProject,
  });

  const targetVersion = params.targetVersion || latest.latestVersion || plugin.version;
  const coreVersion = getDetectedCoreVersion();
  const via = plugins.find((p) => p.name.toLowerCase().includes('viaversion'));

  const compatibility = evaluatePluginUpdateCompatibility({
    pluginName: plugin.name,
    currentPluginVersion: plugin.version,
    targetPluginVersion: targetVersion,
    coreVersion,
    viaVersion: via?.version ?? null,
    viaSupportedMaxMc: via ? '26.2' : null,
    targetRequiresMcMin: params.simulatedRequiresMcMin ?? latest.requiresMcMin,
    targetRequiresProtocol: params.simulatedRequiresProtocol ?? latest.requiresProtocol,
    currentConfigVersion: plugin.configVersion,
  });

  if (!compatibility.canProceed && !(params.overrideCompatibility && config.allowCompatibilityOverride)) {
    store.addAudit({
      actor: params.actor,
      action: 'plugin.update',
      target: plugin.name,
      result: 'blocked',
      detail: compatibility.summary,
    });
    const err = new Error(compatibility.summary) as Error & { compatibility?: CompatibilityReport; statusCode?: number };
    err.compatibility = compatibility;
    err.statusCode = 409;
    throw err;
  }

  let backupFile: string | null = null;
  try {
    const snap = await createBackup({
      kind: 'pre-plugin-update',
      actor: params.actor,
      note: `Backup previo a actualizar ${plugin.name} → ${targetVersion}`,
    });
    backupFile = snap.fileName;
  } catch (err) {
    throw new Error(`No se pudo crear el backup obligatorio previo: ${err instanceof Error ? err.message : String(err)}`);
  }

  const targetDir = plugin.enabled ? getPluginsDir() : getPluginsDisabledDir();
  const currentJarPath = resolveSafeChild(targetDir, plugin.fileName);
  const stagingPath = `${currentJarPath}.new`;
  const bakPath = `${currentJarPath}.bak`;

  try {
    if (config.dryRun) {
      const dummyJar = buildZipBuffer({
        'META-INF/MANIFEST.MF': `Manifest-Version: 1.0\r\nImplementation-Title: ${plugin.name}\r\nImplementation-Version: ${targetVersion}\r\n\r\n`,
        'plugin.yml': [
          `name: ${plugin.name}`,
          `version: ${targetVersion}`,
          `main: ${plugin.main ?? 'org.example.Plugin'}`,
          plugin.apiVersion ? `api-version: "${plugin.apiVersion}"` : '',
        ].filter(Boolean).join('\n'),
        'org/example/Plugin.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
      });
      fs.writeFileSync(stagingPath, dummyJar);
    } else {
      if (!latest.downloadUrl) {
        throw new Error(`No hay URL de descarga oficial disponible para ${plugin.name}. Sube el .jar manualmente.`);
      }
      await downloadFileAllowlisted(latest.downloadUrl, stagingPath, config.maxUploadJarBytes);
    }

    const inspection = inspectJarFile(stagingPath, {
      requirePluginDescriptor: true,
      expectedSha256: config.dryRun ? undefined : (latest.sha256 ?? undefined),
      minBytes: 128,
    });
    if (!inspection.valid) {
      throw new Error(`Artefacto descargado invalido: ${inspection.errors.join('; ')}`);
    }

    // Atomic swap with .bak rollback file
    if (fs.existsSync(currentJarPath)) {
      fs.copyFileSync(currentJarPath, bakPath);
    }
    fs.renameSync(stagingPath, currentJarPath);

    store.addAudit({
      actor: params.actor,
      action: 'plugin.update',
      target: plugin.name,
      result: config.dryRun ? 'dry_run' : 'ok',
      detail: `${plugin.version} → ${targetVersion} · backup=${backupFile}`,
    });

    return {
      ok: true,
      dryRun: config.dryRun,
      compatibility,
      backupFile,
      message: `${config.dryRun ? '[DRY-RUN] ' : ''}${plugin.name} actualizado a ${targetVersion} (respaldo: ${backupFile}).`,
    };
  } catch (err) {
    if (fs.existsSync(stagingPath)) {
      try { fs.unlinkSync(stagingPath); } catch { /* ignore */ }
    }
    store.addIncident({
      severity: 'warn',
      category: 'plugin-update',
      title: `Fallo al actualizar ${plugin.name} → ${targetVersion}`,
      detail: err instanceof Error ? err.message : String(err),
      actionTaken: 'Se conservo el JAR anterior y el backup previo sin cambios.',
      relatedFiles: backupFile ? [backupFile] : undefined,
    });
    throw err;
  }
}

/**
 * Moves orphan *.jar.failed files from plugins/ to quarantineDir so they never linger.
 */
export function cleanupFailedJars(
  actor: string,
  pluginsDir = getPluginsDir(),
  quarantineDir = config.quarantineDir,
): { moved: string[]; quarantineDir: string } {
  const failed = scanFailedJarFiles(pluginsDir);
  if (failed.length === 0) return { moved: [], quarantineDir };
  fs.mkdirSync(quarantineDir, { recursive: true });
  const moved: string[] = [];

  for (const name of failed) {
    const src = path.join(pluginsDir, name);
    const dst = path.join(quarantineDir, `${Date.now()}-${name}`);
    try {
      fs.renameSync(src, dst);
      moved.push(name);
    } catch {
      try {
        fs.copyFileSync(src, dst);
        fs.unlinkSync(src);
        moved.push(name);
      } catch {
        // leave if locked
      }
    }
  }

  if (moved.length > 0) {
    store.addAudit({
      actor,
      action: 'plugins.cleanup_failed',
      target: moved.join(', '),
      result: config.dryRun ? 'dry_run' : 'ok',
      detail: `${moved.length} archivo(s) *.jar.failed movidos a cuarentena.`,
    });
  }
  return { moved, quarantineDir };
}

/**
 * Helper used in tests and diagnostics to inspect raw YAML plugins config cleanly.
 */
export function parsePluginYamlSafe(text: string): Record<string, unknown> {
  return parseSimpleYaml(text);
}

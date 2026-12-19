import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { resolveSafeChild, safeExecFile, sha256File } from './security';
import { controlService, getServiceMetrics } from './systemd';
import { store } from './store';

export type BackupKind =
  | 'manual'
  | 'scheduled'
  | 'pre-core-update'
  | 'pre-plugin-update'
  | 'pre-restore';

export interface BackupMetadata {
  fileName: string;
  createdAt: string;
  kind: BackupKind;
  sizeBytes: number;
  sha256: string;
  coreVersion: string | null;
  includedPaths: string[];
  note: string;
  dryRun: boolean;
  verified: boolean;
}

function formatTimestampForFile(date = new Date()): string {
  return date.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19);
}

function collectBackupTargets(serverDir: string): string[] {
  if (!fs.existsSync(serverDir)) return [];
  const entries = fs.readdirSync(serverDir);
  const targets: string[] = [];

  for (const name of entries) {
    if (
      name.startsWith('world') ||
      name === 'DIM-1' ||
      name === 'DIM1' ||
      name === 'config' ||
      name === config.pluginsDirName ||
      name === config.pluginsDisabledDirName ||
      name === config.jarName ||
      name === 'server.properties' ||
      name === 'bukkit.yml' ||
      name === 'spigot.yml' ||
      name === 'purpur.yml' ||
      name === 'paper-global.yml' ||
      name === 'whitelist.json' ||
      name === 'ops.json' ||
      name === 'banned-players.json' ||
      name === 'banned-ips.json'
    ) {
      targets.push(name);
    }
  }
  return targets.sort();
}

function metaFilePathFor(backupFileName: string): string {
  return path.join(config.backupsDir, `${backupFileName}.meta.json`);
}

export async function createBackup(params: {
  kind: BackupKind;
  actor: string;
  note?: string;
  coreVersion?: string | null;
}): Promise<BackupMetadata> {
  fs.mkdirSync(config.backupsDir, { recursive: true });
  const safeKind = params.kind.replace(/[^a-z-]/g, '');
  const fileName = `mc-backup-${formatTimestampForFile()}-${safeKind}.tar.gz`;
  const archivePath = resolveSafeChild(config.backupsDir, fileName);

  const targets = collectBackupTargets(config.serverDir);
  if (targets.length === 0) {
    throw new Error(`No se encontraron archivos respaldables en ${config.serverDir}`);
  }

  // Always use tar via execFile (works on Ubuntu GNU tar and Windows bsdtar)
  const res = await safeExecFile('tar', ['-czf', archivePath, '-C', config.serverDir, ...targets], {
    timeoutMs: 300_000,
  });
  if (res.exitCode !== 0 || !fs.existsSync(archivePath)) {
    throw new Error(`Error al crear snapshot tar.gz: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
  }

  const stat = fs.statSync(archivePath);
  const sha256 = await sha256File(archivePath);
  const verified = await verifyTarArchiveSafety(archivePath);

  const meta: BackupMetadata = {
    fileName,
    createdAt: new Date().toISOString(),
    kind: params.kind,
    sizeBytes: stat.size,
    sha256,
    coreVersion: params.coreVersion ?? store.get().pinnedCore.version,
    includedPaths: targets,
    note: params.note ?? `Snapshot ${params.kind} generado por ${params.actor}`,
    dryRun: config.dryRun,
    verified,
  };

  fs.writeFileSync(metaFilePathFor(fileName), JSON.stringify(meta, null, 2), 'utf8');

  store.addAudit({
    actor: params.actor,
    action: 'backup.create',
    target: fileName,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: `${Math.round(stat.size / 1024)} KB · ${targets.length} elementos · sha256:${sha256.slice(0, 12)}`,
  });

  enforceRetentionPolicy(params.actor);
  return meta;
}

export async function verifyTarArchiveSafety(archivePath: string): Promise<boolean> {
  try {
    const res = await safeExecFile('tar', ['-tzf', archivePath], { timeoutMs: 60_000 });
    if (res.exitCode !== 0) return false;
    const entries = res.stdout.split(/\r?\n/).filter(Boolean);
    if (entries.length === 0) return false;
    for (const entry of entries) {
      const normalized = entry.replace(/\\/g, '/');
      if (
        normalized.startsWith('/') ||
        /^[a-zA-Z]:/.test(normalized) ||
        normalized.split('/').includes('..')
      ) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export async function listBackups(): Promise<BackupMetadata[]> {
  if (!fs.existsSync(config.backupsDir)) return [];
  const files = fs
    .readdirSync(config.backupsDir)
    .filter((f) => config.allowedBackupFilePattern.test(f));

  const results: BackupMetadata[] = [];
  for (const fileName of files) {
    const fullPath = resolveSafeChild(config.backupsDir, fileName);
    const stat = fs.statSync(fullPath);
    const metaPath = metaFilePathFor(fileName);
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as BackupMetadata;
        results.push({ ...meta, fileName, sizeBytes: stat.size });
        continue;
      } catch {
        // fallback below
      }
    }
    results.push({
      fileName,
      createdAt: stat.mtime.toISOString(),
      kind: 'manual',
      sizeBytes: stat.size,
      sha256: await sha256File(fullPath),
      coreVersion: null,
      includedPaths: [],
      note: 'Backup detectado en disco sin archivo de metadatos.',
      dryRun: config.dryRun,
      verified: false,
    });
  }

  return results.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

export function deleteBackup(fileName: string, actor: string): void {
  if (!config.allowedBackupFilePattern.test(fileName)) {
    throw new Error('Nombre de archivo de backup no valido');
  }
  const archivePath = resolveSafeChild(config.backupsDir, fileName);
  if (!fs.existsSync(archivePath)) {
    throw new Error('Backup no encontrado');
  }
  fs.unlinkSync(archivePath);
  const metaPath = metaFilePathFor(fileName);
  if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);

  store.addAudit({
    actor,
    action: 'backup.delete',
    target: fileName,
    result: config.dryRun ? 'dry_run' : 'ok',
    detail: 'Backup eliminado por usuario.',
  });
}

export async function restoreBackup(params: {
  fileName: string;
  actor: string;
  createPreRestoreSnapshot?: boolean;
  restartAfter?: boolean;
}): Promise<{ ok: boolean; preRestoreBackup: string | null; message: string }> {
  if (!config.allowedBackupFilePattern.test(params.fileName)) {
    throw new Error('Nombre de archivo de backup no valido');
  }
  const archivePath = resolveSafeChild(config.backupsDir, params.fileName);
  if (!fs.existsSync(archivePath)) {
    throw new Error('El backup solicitado no existe');
  }

  const safeArchive = await verifyTarArchiveSafety(archivePath);
  if (!safeArchive) {
    throw new Error('El archivo tar.gz fallo la validacion de seguridad (corrupto o path traversal).');
  }

  const beforeMetrics = await getServiceMetrics();
  const wasRunning = beforeMetrics.activeState === 'active';

  // Stop minecraft.service cleanly before restoring files
  if (wasRunning) {
    await controlService('stop', params.actor);
  }

  let preRestoreBackup: string | null = null;
  try {
    if (params.createPreRestoreSnapshot !== false) {
      const snap = await createBackup({
        kind: 'pre-restore',
        actor: params.actor,
        note: `Respaldo de seguridad previo a restaurar ${params.fileName}`,
      });
      preRestoreBackup = snap.fileName;
    }

    const extractRes = await safeExecFile(
      'tar',
      ['-xzf', archivePath, '-C', config.serverDir, '--no-same-owner'],
      { timeoutMs: 300_000 },
    );
    if (extractRes.exitCode !== 0) {
      throw new Error(`Fallo al extraer backup: ${extractRes.stderr.trim() || `exit ${extractRes.exitCode}`}`);
    }

    if (params.restartAfter !== false && wasRunning) {
      await controlService('start', params.actor);
    }

    store.addAudit({
      actor: params.actor,
      action: 'backup.restore',
      target: params.fileName,
      result: config.dryRun ? 'dry_run' : 'ok',
      detail: `Restaurado con snapshot previo: ${preRestoreBackup ?? 'ninguno'}`,
    });

    return {
      ok: true,
      preRestoreBackup,
      message: `${config.dryRun ? '[DRY-RUN] ' : ''}Restauracion de ${params.fileName} completada.`,
    };
  } catch (err) {
    store.addIncident({
      severity: 'critical',
      category: 'rollback',
      title: `Fallo al restaurar ${params.fileName}`,
      detail: err instanceof Error ? err.message : String(err),
      actionTaken: preRestoreBackup
        ? `El snapshot previo ${preRestoreBackup} permanece disponible en ${config.backupsDir}.`
        : 'Revisa manualmente los archivos del servidor antes de iniciar.',
      relatedFiles: [params.fileName, ...(preRestoreBackup ? [preRestoreBackup] : [])],
    });
    throw err;
  }
}

function enforceRetentionPolicy(actor: string): void {
  const maxKeep = config.backupRetentionCount;
  if (!fs.existsSync(config.backupsDir)) return;
  const files = fs
    .readdirSync(config.backupsDir)
    .filter((f) => config.allowedBackupFilePattern.test(f))
    .map((name) => {
      const fullPath = path.join(config.backupsDir, name);
      return { name, mtime: fs.statSync(fullPath).mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);

  if (files.length <= maxKeep) return;
  for (const old of files.slice(maxKeep)) {
    try {
      deleteBackup(old.name, actor);
    } catch {
      // ignore cleanup errors
    }
  }
}

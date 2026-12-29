import fs from 'node:fs';
import os from 'node:os';
import { config, getLogFilePath } from '../config';
import { assertAllowedSystemctlArgs, safeExecFile } from './security';
import { store } from './store';

export interface ServiceMetrics {
  serviceName: string;
  activeState: 'active' | 'inactive' | 'failed' | 'activating' | 'deactivating' | 'unknown';
  subState: string;
  pid: number | null;
  memoryBytes: number | null;
  memoryMb: number | null;
  cpuPercent: number | null;
  uptimeSeconds: number | null;
  startedAt: string | null;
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
}

export async function getDiskSpaceMb(targetPath: string): Promise<{ freeMb: number | null; totalMb: number | null }> {
  if (!fs.existsSync(targetPath)) {
    return { freeMb: null, totalMb: null };
  }
  // Prefer Node 20+ fs.statfsSync (cross-platform, zero shell!)
  try {
    const stat = fs.statfsSync(targetPath);
    const totalMb = Math.round((stat.blocks * stat.bsize) / (1024 * 1024));
    const freeMb = Math.round((stat.bavail * stat.bsize) / (1024 * 1024));
    return { freeMb, totalMb };
  } catch {
    // Fallback to allowlisted df on Linux
    if (process.platform === 'linux') {
      try {
        const res = await safeExecFile('df', ['-Pm', targetPath], { timeoutMs: 5000 });
        if (res.exitCode === 0) {
          const lines = res.stdout.trim().split(/\r?\n/);
          if (lines.length >= 2) {
            const cols = lines[1].trim().split(/\s+/);
            return {
              totalMb: Number.parseInt(cols[1], 10) || null,
              freeMb: Number.parseInt(cols[3], 10) || null,
            };
          }
        }
      } catch {
        // ignore
      }
    }
    return { freeMb: null, totalMb: null };
  }
}

export async function getServiceMetrics(): Promise<ServiceMetrics> {
  const totalMemMb = Math.round(os.totalmem() / (1024 * 1024));
  const freeMemMb = Math.round(os.freemem() / (1024 * 1024));
  const loadAvg1m = Number(os.loadavg()[0].toFixed(2));
  const [serverDisk, backupsDisk] = await Promise.all([
    getDiskSpaceMb(config.serverDir),
    getDiskSpaceMb(config.backupsDir),
  ]);

  if (config.dryRun) {
    const sim = store.get().dryRunService;
    const active = sim.status === 'active';
    const startedMs = sim.startedAt ? Date.parse(sim.startedAt) : null;
    const uptimeSeconds = active && startedMs ? Math.max(0, Math.floor((Date.now() - startedMs) / 1000)) : 0;
    const simMemMb = active ? 2480 : 0;
    return {
      serviceName: config.serviceName,
      activeState: active ? 'active' : 'inactive',
      subState: active ? 'running (dry-run)' : 'dead (dry-run)',
      pid: active ? (sim.pid ?? 18432) : null,
      memoryBytes: active ? simMemMb * 1024 * 1024 : 0,
      memoryMb: simMemMb,
      cpuPercent: active ? 14.2 : 0,
      uptimeSeconds,
      startedAt: sim.startedAt,
      dryRun: true,
      host: {
        platform: `${process.platform} (${os.release()})`,
        totalMemMb,
        freeMemMb,
        loadAvg1m,
        serverDiskFreeMb: serverDisk.freeMb,
        serverDiskTotalMb: serverDisk.totalMb,
        backupsDiskFreeMb: backupsDisk.freeMb,
        backupsDiskTotalMb: backupsDisk.totalMb,
      },
    };
  }

  const args = [
    'show',
    '-p',
    'ActiveState',
    '-p',
    'SubState',
    '-p',
    'MainPID',
    '-p',
    'MemoryCurrent',
    '-p',
    'ActiveEnterTimestampMonotonic',
    '-p',
    'ExecMainStartTimestamp',
    config.serviceName,
  ];
  assertAllowedSystemctlArgs(args, config.serviceName);

  try {
    const res = await safeExecFile('systemctl', args, { timeoutMs: 8000 });
    const kv: Record<string, string> = {};
    for (const line of res.stdout.split(/\r?\n/)) {
      const idx = line.indexOf('=');
      if (idx !== -1) kv[line.slice(0, idx)] = line.slice(idx + 1).trim();
    }

    const activeStateRaw = kv.ActiveState || 'unknown';
    const validStates = ['active', 'inactive', 'failed', 'activating', 'deactivating'];
    const activeState = validStates.includes(activeStateRaw)
      ? (activeStateRaw as ServiceMetrics['activeState'])
      : 'unknown';

    const pid = kv.MainPID && Number.parseInt(kv.MainPID, 10) > 0 ? Number.parseInt(kv.MainPID, 10) : null;
    const memRaw = kv.MemoryCurrent;
    const memoryBytes =
      memRaw && memRaw !== '[not set]' && /^\d+$/.test(memRaw) ? Number.parseInt(memRaw, 10) : null;
    const memoryMb = memoryBytes !== null ? Math.round(memoryBytes / (1024 * 1024)) : null;

    let cpuPercent: number | null = null;
    if (pid) {
      try {
        const psRes = await safeExecFile('ps', ['-p', String(pid), '-o', '%cpu='], { timeoutMs: 4000 });
        if (psRes.exitCode === 0) {
          const parsedCpu = Number.parseFloat(psRes.stdout.trim().replace(',', '.'));
          if (Number.isFinite(parsedCpu)) cpuPercent = parsedCpu;
        }
      } catch {
        // ignore ps failure
      }
    }

    const startedAt = kv.ExecMainStartTimestamp && kv.ExecMainStartTimestamp !== '' ? kv.ExecMainStartTimestamp : null;
    let uptimeSeconds: number | null = null;
    if (activeState === 'active' && startedAt) {
      const parsedTs = Date.parse(startedAt);
      if (Number.isFinite(parsedTs)) {
        uptimeSeconds = Math.max(0, Math.floor((Date.now() - parsedTs) / 1000));
      }
    }

    return {
      serviceName: config.serviceName,
      activeState,
      subState: kv.SubState || 'unknown',
      pid,
      memoryBytes,
      memoryMb,
      cpuPercent,
      uptimeSeconds,
      startedAt,
      dryRun: false,
      host: {
        platform: `${process.platform} (${os.release()})`,
        totalMemMb,
        freeMemMb,
        loadAvg1m,
        serverDiskFreeMb: serverDisk.freeMb,
        serverDiskTotalMb: serverDisk.totalMb,
        backupsDiskFreeMb: backupsDisk.freeMb,
        backupsDiskTotalMb: backupsDisk.totalMb,
      },
    };
  } catch (err) {
    return {
      serviceName: config.serviceName,
      activeState: 'unknown',
      subState: err instanceof Error ? err.message : 'systemctl no disponible',
      pid: null,
      memoryBytes: null,
      memoryMb: null,
      cpuPercent: null,
      uptimeSeconds: null,
      startedAt: null,
      dryRun: false,
      host: {
        platform: `${process.platform} (${os.release()})`,
        totalMemMb,
        freeMemMb,
        loadAvg1m,
        serverDiskFreeMb: serverDisk.freeMb,
        serverDiskTotalMb: serverDisk.totalMb,
        backupsDiskFreeMb: backupsDisk.freeMb,
        backupsDiskTotalMb: backupsDisk.totalMb,
      },
    };
  }
}

export async function isServiceActive(): Promise<boolean> {
  if (config.dryRun) {
    return store.get().dryRunService.status === 'active';
  }
  const args = ['is-active', config.serviceName];
  assertAllowedSystemctlArgs(args, config.serviceName);
  try {
    const res = await safeExecFile('systemctl', args, { timeoutMs: 8000 });
    return res.exitCode === 0 && res.stdout.trim() === 'active';
  } catch {
    return false;
  }
}

export async function waitForServiceActive(
  timeoutMs = 30_000,
  pollIntervalMs = 2000,
): Promise<boolean> {
  if (config.dryRun) {
    return store.get().dryRunService.status === 'active';
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isServiceActive()) return true;
    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }
  return await isServiceActive();
}

export async function controlService(
  action: 'start' | 'stop' | 'restart',
  actor: string,
): Promise<{ ok: boolean; dryRun: boolean; message: string }> {
  const args = [action, config.serviceName];
  assertAllowedSystemctlArgs(args, config.serviceName);

  if (config.dryRun) {
    const now = new Date();
    const hhmmss = now.toTimeString().slice(0, 8);
    store.update((s) => {
      if (action === 'stop') {
        s.dryRunService = {
          status: 'inactive',
          startedAt: null,
          pid: null,
          lastAction: `stop simulado por ${actor}`,
        };
      } else {
        s.dryRunService = {
          status: 'active',
          startedAt: now.toISOString(),
          pid: 18000 + Math.floor(Math.random() * 5000),
          lastAction: `${action} simulado por ${actor}`,
        };
      }
    });

    // Append realistic line into sandbox latest.log
    try {
      const logPath = getLogFilePath();
      if (fs.existsSync(logPath)) {
        const line =
          action === 'stop'
            ? `[${hhmmss}] [Server thread/INFO]: [DRY-RUN] Stopping server (${config.serviceName})\n`
            : `[${hhmmss}] [Server thread/INFO]: [DRY-RUN] ${action === 'restart' ? 'Restarted' : 'Started'} ${config.serviceName}\n[${hhmmss}] [Server thread/INFO]: Done (6.412s)! For help, type "help"\n`;
        fs.appendFileSync(logPath, line, 'utf8');
      }
    } catch {
      // ignore sandbox log write error
    }

    store.addAudit({
      actor,
      action: `service.${action}`,
      target: config.serviceName,
      result: 'dry_run',
      detail: `Accion ${action} simulada en modo DRY_RUN.`,
    });

    return {
      ok: true,
      dryRun: true,
      message: `[DRY-RUN] systemctl ${action} ${config.serviceName} simulado correctamente.`,
    };
  }

  const res = await safeExecFile('systemctl', args, { timeoutMs: 45_000 });
  const ok = res.exitCode === 0;
  store.addAudit({
    actor,
    action: `service.${action}`,
    target: config.serviceName,
    result: ok ? 'ok' : 'error',
    detail: ok ? `systemctl ${action} OK` : res.stderr || `exitCode ${res.exitCode}`,
  });

  if (!ok) {
    throw new Error(`Fallo systemctl ${action} ${config.serviceName}: ${res.stderr.trim() || `exit ${res.exitCode}`}`);
  }

  return {
    ok: true,
    dryRun: false,
    message: `systemctl ${action} ${config.serviceName} ejecutado correctamente.`,
  };
}

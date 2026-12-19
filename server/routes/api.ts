import fs from 'node:fs';
import path from 'node:path';
import express, { type Request, type Response } from 'express';
import multer from 'multer';
import { config, getLogFilePath, getPluginsDir } from '../config';
import {
  clearSessionCookie,
  createSession,
  csrfGuard,
  getAuthenticatedActor,
  getSessionIdFromRequest,
  requireAuth,
  revokeSession,
  setSessionCookie,
  verifyCredentials,
} from '../lib/auth';
import { createRateLimiter } from '../lib/security';
import { analyzeLogs, parseLogLine, readLogTail, scanFailedJarFiles } from '../lib/logParser';
import { controlService, getServiceMetrics } from '../lib/systemd';
import { pingMinecraftJava } from '../lib/mcPing';
import { createBackup, deleteBackup, listBackups, restoreBackup } from '../lib/backups';
import { fetchCoreCatalog } from '../lib/upstream';
import {
  getCoreUpgradeStatus,
  rollbackCoreFromBak,
  runGuidedCoreUpgrade,
} from '../lib/coreManager';
import {
  checkPluginsUpdates,
  cleanupFailedJars,
  installPluginUpdate,
  listInstalledPlugins,
  saveUploadedPluginJar,
  togglePluginEnabled,
  updatePluginPin,
} from '../lib/pluginManager';
import {
  isWithinWindow,
  runSchedulerCheck,
  updateSchedulerConfig,
} from '../lib/scheduler';
import { store } from '../lib/store';

type AuthReq = Request & { actor?: string };

const uploadsDir = path.join(config.dataDir, 'tmp-uploads');
fs.mkdirSync(uploadsDir, { recursive: true });

const upload = multer({
  dest: uploadsDir,
  limits: {
    fileSize: config.maxUploadJarBytes,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    if (!file.originalname.toLowerCase().endsWith('.jar')) {
      cb(new Error('Solo se aceptan archivos con extension .jar'));
      return;
    }
    cb(null, true);
  },
});

export const apiRouter = express.Router();

const apiLimiter = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  max: config.rateLimitMax,
  message: 'Demasiadas solicitudes. Espera unos segundos e intenta de nuevo.',
});

const loginLimiter = createRateLimiter({
  windowMs: config.loginRateLimitWindowMs,
  max: config.loginRateLimitMax,
  message: 'Demasiados intentos de inicio de sesion. Espera unos minutos.',
});

apiRouter.use(apiLimiter);
apiRouter.use(csrfGuard);

// ---------------- Public health & auth routes ----------------

apiRouter.get('/health', (_req, res) => {
  res.json({
    ok: true,
    dryRun: config.dryRun,
    serviceName: config.serviceName,
  });
});

apiRouter.get('/auth/me', (req, res) => {
  const actor = getAuthenticatedActor(req);
  if (!actor) {
    res.json({ authenticated: false, dryRun: config.dryRun });
    return;
  }
  res.json({ authenticated: true, username: actor, dryRun: config.dryRun });
});

apiRouter.post('/auth/login', loginLimiter, (req, res) => {
  const username = typeof req.body?.username === 'string' ? req.body.username.trim() : '';
  const password = typeof req.body?.password === 'string' ? req.body.password : '';

  if (!username || !password || !verifyCredentials(username, password)) {
    store.addAudit({
      actor: username || 'anon',
      action: 'auth.login',
      target: 'panel',
      result: 'error',
      detail: 'Credenciales invalidas',
    });
    res.status(401).json({ error: 'Usuario o contrasena incorrectos.' });
    return;
  }

  const sess = createSession(username);
  setSessionCookie(res, sess);
  store.addAudit({
    actor: username,
    action: 'auth.login',
    target: 'panel',
    result: 'ok',
  });
  res.json({ ok: true, username, dryRun: config.dryRun });
});

apiRouter.post('/auth/logout', (req, res) => {
  const sid = getSessionIdFromRequest(req);
  revokeSession(sid);
  clearSessionCookie(res);
  res.json({ ok: true });
});

// ---------------- Protected routes below ----------------
apiRouter.use(requireAuth);

// 1. Dashboard overview
apiRouter.get('/dashboard', async (_req, res) => {
  try {
    const [metrics, javaPing, backups] = await Promise.all([
      getServiceMetrics(),
      config.dryRun
        ? Promise.resolve({
            online: store.get().dryRunService.status === 'active',
            playersOnline: 0,
            playersMax: 20,
            samplePlayers: [] as string[],
            versionName: 'Purpur 26.2',
            protocol: 776,
            latencyMs: 2,
          })
        : pingMinecraftJava('127.0.0.1', config.endpoints.javaPort, 1500),
      listBackups(),
    ]);

    const logLines = readLogTail(getLogFilePath(), config.logTailLines);
    const failedFiles = scanFailedJarFiles(getPluginsDir());
    const logAnalysis = analyzeLogs(logLines, {
      expectedBedrockPort: config.endpoints.bedrockUdpPort,
      failedJarFilesOnDisk: failedFiles,
    });
    const { plugins, geyserConfig } = listInstalledPlugins();
    const state = store.get();

    res.json({
      dryRun: config.dryRun,
      paths: {
        configuredServerDir: config.configuredServerDir,
        configuredBackupsDir: config.configuredBackupsDir,
        effectiveServerDir: config.serverDir,
        effectiveBackupsDir: config.backupsDir,
        usingSandbox: config.dryRunUseSandbox,
      },
      service: metrics,
      players: {
        online: javaPing.online ? javaPing.playersOnline : logAnalysis.playersOnlineEstimate.length,
        max: javaPing.playersMax ?? 20,
        names: javaPing.samplePlayers.length ? javaPing.samplePlayers : logAnalysis.playersOnlineEstimate,
        source: javaPing.online ? (config.dryRun ? 'dry-run' : 'slp') : 'logs',
      },
      core: {
        display: logAnalysis.coreDisplay ?? `${state.pinnedCore.software === 'paper' ? 'Paper' : 'Purpur'} ${state.pinnedCore.version ?? '26.2'}-${state.pinnedCore.build ?? '2632'}`,
        software: logAnalysis.coreName?.toLowerCase() === 'paper' ? 'paper' : state.pinnedCore.software,
        version: logAnalysis.coreVersion ?? state.pinnedCore.version,
        build: logAnalysis.coreBuild ?? state.pinnedCore.build,
        doneDetected: logAnalysis.doneDetected,
        doneDurationSec: logAnalysis.doneDurationSec,
        hasBackupJar: getCoreUpgradeStatus().hasBackupJar,
      },
      endpoints: {
        lanJava: `${config.endpoints.serverLanHost}:${config.endpoints.javaPort}`,
        lanBedrock: `${config.endpoints.serverLanHost}:${config.endpoints.bedrockUdpPort}`,
        stunPublicIp: logAnalysis.stunPublicIp ?? config.endpoints.stunPublicIp,
        stunObservedPort: logAnalysis.stunObservedPort ?? config.endpoints.stunObservedPort,
        bedrockUdpPort: config.endpoints.bedrockUdpPort,
        stunPortMismatch:
          (logAnalysis.stunObservedPort ?? config.endpoints.stunObservedPort) !== config.endpoints.bedrockUdpPort,
        playitBedrockAddr: config.endpoints.playitBedrockAddr,
        playitUdpTarget: config.endpoints.playitUdpTarget,
        panelBind: `${config.panelHost}:${config.panelPort}`,
      },
      geyserConfig,
      plugins,
      failedJarFiles: failedFiles,
      diagnostics: logAnalysis.diagnostics,
      counts: {
        backups: backups.length,
        unresolvedIncidents: state.incidents.filter((i) => !i.resolved).length,
        warnLogs: logAnalysis.counts.warn,
        errorLogs: logAnalysis.counts.error,
      },
      scheduler: {
        mode: state.scheduler.mode,
        windowStart: state.scheduler.windowStart,
        windowEnd: state.scheduler.windowEnd,
        timezone: state.scheduler.timezone,
        lockedOut: state.scheduler.lockedOut,
        lastCheckAt: state.scheduler.lastCheckAt,
      },
      lastBackup: backups[0] ?? null,
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error cargando dashboard' });
  }
});

// Service controls
apiRouter.post('/service/:action', async (req: AuthReq, res) => {
  const action = req.params.action;
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    res.status(400).json({ error: 'Accion no permitida. Usa start, stop o restart.' });
    return;
  }
  try {
    const result = await controlService(action, req.actor ?? 'admin');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error controlando servicio' });
  }
});

// 2. Logs & diagnostics + SSE stream
apiRouter.get('/logs', (req, res) => {
  const limitRaw = Number.parseInt(String(req.query.limit ?? config.logTailLines), 10);
  const limit = Number.isFinite(limitRaw) ? Math.max(20, Math.min(2000, limitRaw)) : config.logTailLines;
  const logPath = getLogFilePath();
  const rawLines = readLogTail(logPath, limit);
  const failedFiles = scanFailedJarFiles(getPluginsDir());
  const parsedLines = rawLines.map((line, i) => parseLogLine(line, i));
  const analysis = analyzeLogs(rawLines, {
    expectedBedrockPort: config.endpoints.bedrockUdpPort,
    failedJarFilesOnDisk: failedFiles,
  });

  res.json({
    logPath,
    lines: parsedLines,
    analysis,
    failedFiles,
  });
});

apiRouter.get('/logs/stream', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const logPath = getLogFilePath();
  let lastSize = 0;
  let lineIndex = 0;

  const sendEvent = (event: string, payload: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  // Send initial tail
  const initialLines = readLogTail(logPath, 150);
  if (fs.existsSync(logPath)) {
    lastSize = fs.statSync(logPath).size;
  }
  sendEvent(
    'init',
    initialLines.map((line) => parseLogLine(line, lineIndex++)),
  );

  // Poll file growth every 1s (rock-solid across Windows, Linux, logrotate truncation!)
  const poll = setInterval(() => {
    if (!fs.existsSync(logPath)) return;
    try {
      const stat = fs.statSync(logPath);
      if (stat.size < lastSize) {
        // Log rotated / truncated
        lastSize = 0;
        sendEvent('reset', { reason: 'log_rotated' });
      }
      if (stat.size > lastSize) {
        const len = Math.min(stat.size - lastSize, 512 * 1024);
        const fd = fs.openSync(logPath, 'r');
        let chunk = '';
        try {
          const buf = Buffer.alloc(len);
          fs.readSync(fd, buf, 0, len, lastSize);
          chunk = buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        lastSize += len;
        const newLines = chunk.split(/\r?\n/).filter((l) => l.length > 0);
        if (newLines.length > 0) {
          sendEvent(
            'lines',
            newLines.map((line) => parseLogLine(line, lineIndex++)),
          );
        }
      }
    } catch {
      // ignore transient read race
    }
  }, 1000);

  const heartbeat = setInterval(() => {
    res.write(': keepalive\n\n');
  }, 15_000);

  req.on('close', () => {
    clearInterval(poll);
    clearInterval(heartbeat);
    res.end();
  });
});

// 3. Backups & restore
apiRouter.get('/backups', async (_req, res) => {
  try {
    const backups = await listBackups();
    res.json({ backups, backupsDir: config.backupsDir, dryRun: config.dryRun });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error listando backups' });
  }
});

apiRouter.post('/backups', async (req: AuthReq, res) => {
  const note = typeof req.body?.note === 'string' ? req.body.note.slice(0, 200) : undefined;
  try {
    const meta = await createBackup({
      kind: 'manual',
      actor: req.actor ?? 'admin',
      note,
    });
    res.status(201).json({ ok: true, backup: meta });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error creando backup' });
  }
});

apiRouter.delete('/backups/:fileName', (req: AuthReq, res) => {
  try {
    deleteBackup(req.params.fileName, req.actor ?? 'admin');
    res.json({ ok: true });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Error eliminando backup' });
  }
});

apiRouter.post('/backups/:fileName/restore', async (req: AuthReq, res) => {
  try {
    const result = await restoreBackup({
      fileName: req.params.fileName,
      actor: req.actor ?? 'admin',
      createPreRestoreSnapshot: req.body?.createPreRestoreSnapshot !== false,
      restartAfter: req.body?.restartAfter !== false,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error restaurando backup' });
  }
});

// 4. Core version manager (Purpur / Paper, 5-step upgrade, rollback)
apiRouter.get('/core/status', (_req, res) => {
  const state = store.get();
  res.json({
    pinnedCore: state.pinnedCore,
    history: state.coreHistory,
    upgrade: getCoreUpgradeStatus(),
    dryRun: config.dryRun,
  });
});

apiRouter.get('/core/catalog', async (req, res) => {
  const software = req.query.software === 'paper' ? 'paper' : 'purpur';
  const version = typeof req.query.version === 'string' && req.query.version.trim()
    ? req.query.version.trim()
    : undefined;
  try {
    const catalog = await fetchCoreCatalog(software, version);
    res.json(catalog);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error consultando builds' });
  }
});

apiRouter.post('/core/pin', (req: AuthReq, res) => {
  const software = req.body?.software === 'paper' ? 'paper' : req.body?.software === 'purpur' ? 'purpur' : null;
  const locked = typeof req.body?.locked === 'boolean' ? req.body.locked : undefined;
  const version = typeof req.body?.version === 'string' ? req.body.version.trim() : undefined;
  const build = typeof req.body?.build === 'string' ? req.body.build.trim() : undefined;

  const next = store.update((s) => {
    if (software) s.pinnedCore.software = software;
    if (version) s.pinnedCore.version = version;
    if (build) s.pinnedCore.build = build;
    if (locked !== undefined) s.pinnedCore.locked = locked;
  });

  store.addAudit({
    actor: req.actor ?? 'admin',
    action: 'core.pin',
    target: `${next.pinnedCore.software} ${next.pinnedCore.version}-${next.pinnedCore.build}`,
    result: 'ok',
    detail: `locked=${next.pinnedCore.locked}`,
  });

  res.json({ ok: true, pinnedCore: next.pinnedCore });
});

apiRouter.post('/core/upgrade', async (req: AuthReq, res) => {
  const software = req.body?.software === 'paper' ? 'paper' : req.body?.software === 'purpur' ? 'purpur' : null;
  const version = typeof req.body?.version === 'string' ? req.body.version.trim() : '';
  const build = typeof req.body?.build === 'string' ? req.body.build.trim() : '';

  if (!software || !version || !build || !/^[a-zA-Z0-9._-]+$/.test(version) || !/^[a-zA-Z0-9._-]+$/.test(build)) {
    res.status(400).json({ error: 'Parametros de nucleo invalidos (software, version, build).' });
    return;
  }

  try {
    const job = await runGuidedCoreUpgrade({
      software,
      version,
      build,
      actor: req.actor ?? 'admin',
      source: 'manual',
      confirmCompatibilityOverride: Boolean(req.body?.confirmCompatibilityOverride),
      simulateStartupFailure: Boolean(req.body?.simulateStartupFailure) && config.dryRun,
    });
    const code = job.status === 'blocked' ? 409 : 200;
    res.status(code).json({ ok: job.status === 'completed', job });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error en actualizacion de nucleo' });
  }
});

apiRouter.post('/core/rollback', async (req: AuthReq, res) => {
  try {
    const result = await rollbackCoreFromBak(req.actor ?? 'admin');
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error ejecutando rollback' });
  }
});

// 5. Plugin / mod manager
apiRouter.get('/plugins', (_req, res) => {
  res.json(listInstalledPlugins());
});

apiRouter.post('/plugins/check-updates', async (_req, res) => {
  try {
    const plugins = await checkPluginsUpdates();
    res.json({ plugins, failedFiles: scanFailedJarFiles(getPluginsDir()) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Error comprobando actualizaciones' });
  }
});

apiRouter.post('/plugins/cleanup-failed', (req: AuthReq, res) => {
  const result = cleanupFailedJars(req.actor ?? 'admin');
  res.json({ ok: true, ...result });
});

apiRouter.post('/plugins/:fileName/toggle', (req: AuthReq, res) => {
  const enable = Boolean(req.body?.enable);
  try {
    const result = togglePluginEnabled({
      fileName: req.params.fileName,
      enable,
      actor: req.actor ?? 'admin',
    });
    res.json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Error cambiando estado del plugin' });
  }
});

apiRouter.post('/plugins/:pluginName/pin', (req: AuthReq, res) => {
  const pin = updatePluginPin({
    pluginName: req.params.pluginName,
    pin: req.body ?? {},
    actor: req.actor ?? 'admin',
  });
  res.json({ ok: true, pin });
});

apiRouter.post('/plugins/:fileName/update', async (req: AuthReq, res) => {
  try {
    const result = await installPluginUpdate({
      fileName: req.params.fileName,
      actor: req.actor ?? 'admin',
      targetVersion: typeof req.body?.targetVersion === 'string' ? req.body.targetVersion.trim() : undefined,
      overrideCompatibility: Boolean(req.body?.overrideCompatibility),
      simulatedRequiresMcMin:
        config.dryRun && typeof req.body?.simulatedRequiresMcMin === 'string'
          ? req.body.simulatedRequiresMcMin
          : undefined,
      simulatedRequiresProtocol:
        config.dryRun && typeof req.body?.simulatedRequiresProtocol === 'number'
          ? req.body.simulatedRequiresProtocol
          : undefined,
    });
    res.json(result);
  } catch (err) {
    const typed = err as Error & { statusCode?: number; compatibility?: unknown };
    res.status(typed.statusCode ?? 500).json({
      error: typed.message,
      compatibility: typed.compatibility,
    });
  }
});

apiRouter.post('/plugins/upload', upload.single('jar'), (req: AuthReq, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'Adjunta un archivo .jar en el campo "jar".' });
    return;
  }
  try {
    const result = saveUploadedPluginJar({
      tempFilePath: req.file.path,
      originalName: req.file.originalname,
      actor: req.actor ?? 'admin',
    });
    res.status(201).json({ ok: true, ...result });
  } catch (err) {
    if (fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch { /* ignore */ }
    }
    res.status(400).json({ error: err instanceof Error ? err.message : 'JAR invalido' });
  }
});

// 6. Scheduler, incidents & audit
apiRouter.get('/scheduler', (_req, res) => {
  const s = store.get();
  res.json({
    scheduler: s.scheduler,
    inWindowNow: isWithinWindow(
      s.scheduler.windowStart,
      s.scheduler.windowEnd,
      s.scheduler.daysOfWeek,
      s.scheduler.timezone,
    ),
    incidents: s.incidents,
    auditLog: s.auditLog.slice(0, 60),
    dryRun: config.dryRun,
  });
});

apiRouter.put('/scheduler', (req: AuthReq, res) => {
  const updated = updateSchedulerConfig(req.body ?? {}, req.actor ?? 'admin');
  res.json({ ok: true, scheduler: updated });
});

apiRouter.post('/scheduler/run', async (req: AuthReq, res) => {
  try {
    const summary = await runSchedulerCheck({
      actor: req.actor ?? 'admin',
      forceDryRun: req.body?.dryRun !== false,
      bypassWindow: Boolean(req.body?.bypassWindow),
    });
    res.json({ ok: true, summary });
  } catch (err) {
    res.status(409).json({ error: err instanceof Error ? err.message : 'Error ejecutando scheduler' });
  }
});

apiRouter.post('/incidents/:id/resolve', (req: AuthReq, res) => {
  const id = req.params.id;
  store.update((s) => {
    const found = s.incidents.find((i) => i.id === id);
    if (found) found.resolved = true;
  });
  store.addAudit({
    actor: req.actor ?? 'admin',
    action: 'incident.resolve',
    target: id,
    result: 'ok',
  });
  res.json({ ok: true });
});

// Multer & fallback JSON error handler
apiRouter.use((err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
  res.status(400).json({ error: err.message || 'Solicitud invalida' });
});

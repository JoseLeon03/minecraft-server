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
import { AppError, sendAppError } from '../lib/errors';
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
import {
  applyUpdate,
  checkAllUpdates,
  getUpdateStatus,
} from '../lib/updatesManager';
import { getWorldInfo, updateWorldSeed } from '../lib/worldManager';
import {
  executePlayerAction,
  getPlayersOverview,
  type PlayerActionType,
} from '../lib/playersManager';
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
      cb(new Error('Solo se aceptan archivos con extensión .jar'));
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
  message: 'Demasiados intentos de inicio de sesión. Espera unos minutos.',
});

apiRouter.use(apiLimiter);
apiRouter.use(csrfGuard);

// ---------------- Public health & auth routes ----------------

apiRouter.get('/health', (_req, res) => {
  const logPath = getLogFilePath();
  res.json({
    ok: true,
    dryRun: config.dryRun,
    dryRunReason: config.dryRunReason,
    mode: config.dryRun ? 'dry-run' : 'production',
    serviceName: config.serviceName,
    usingSandbox: config.dryRunUseSandbox,
    logExists: fs.existsSync(logPath),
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
      detail: 'Credenciales inválidas',
    });
    sendAppError(
      res,
      new AppError({
        statusCode: 401,
        code: 'INVALID_CREDENTIALS',
        title: 'Usuario o contraseña incorrectos',
        message: 'No se pudo iniciar sesión con esas credenciales.',
        cause: 'El usuario o la contraseña no coinciden con ADMIN_USERNAME / ADMIN_PASSWORD_HASH del archivo .env.',
        nextStep: 'Revisa tus credenciales e inténtalo de nuevo.',
      }),
    );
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
      config.dryRunUseSandbox
        ? Promise.resolve({
            online: store.get().dryRunService.status === 'active',
            playersOnline: 0,
            playersMax: 20,
            samplePlayers: [] as string[],
            versionName: 'Simulación DRY-RUN',
            protocol: 776,
            latencyMs: 0,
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
        source: config.dryRunUseSandbox ? 'dry-run-sandbox' : javaPing.online ? 'slp' : 'logs',
      },
      core: {
        display:
          logAnalysis.coreDisplay ??
          `${state.pinnedCore.software === 'paper' ? 'Paper' : 'Purpur'} ${state.pinnedCore.version ?? '26.2'}-${state.pinnedCore.build ?? '2632'}`,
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
      updateStatus: getUpdateStatus(),
      lastBackup: backups[0] ?? null,
    });
  } catch (err) {
    sendAppError(res, err, {
      code: 'DASHBOARD_ERROR',
      title: 'No se pudo cargar el resumen del servidor',
    });
  }
});

// Service controls
apiRouter.post('/service/:action', async (req: AuthReq, res) => {
  const action = req.params.action;
  if (action !== 'start' && action !== 'stop' && action !== 'restart') {
    sendAppError(
      res,
      new AppError({
        statusCode: 400,
        code: 'INVALID_SERVICE_ACTION',
        title: 'Acción de servicio no válida',
        message: `La acción "${action}" no está permitida.`,
        cause: 'Solo se admiten start, stop y restart sobre minecraft.service.',
        nextStep: 'Usa los botones Iniciar, Detener o Reiniciar del panel.',
      }),
    );
    return;
  }
  try {
    const result = await controlService(action, req.actor ?? 'admin');
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'SERVICE_CONTROL_FAILED',
      title: `No se pudo ejecutar "${action}" en ${config.serviceName}`,
      cause: 'systemctl devolvió un error o el usuario del panel no tiene permisos para controlar la unidad.',
      nextStep: 'Revisa los logs con journalctl -u minecraft.service y verifica el estado en la pestaña "Backups / Logs".',
    });
  }
});

// 2. Unified Updates API (Core + Plugins)
apiRouter.get('/updates/check', async (_req, res) => {
  try {
    const result = await checkAllUpdates();
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'UPDATE_CHECK_FAILED',
      title: 'No se pudieron comprobar las actualizaciones',
      cause: 'Las APIs oficiales (Purpur, Paper, GeyserMC o Hangar) no respondieron o hubo un error al leer los JAR locales.',
      nextStep: 'Espera unos segundos y pulsa "Buscar actualizaciones" otra vez.',
    });
  }
});

apiRouter.get('/updates/status', (_req, res) => {
  res.json({ ok: true, ...getUpdateStatus() });
});

apiRouter.post('/updates/apply', async (req: AuthReq, res) => {
  const target = req.body?.target === 'core' ? 'core' : req.body?.target === 'plugin' ? 'plugin' : null;
  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
  const version = typeof req.body?.version === 'string' ? req.body.version.trim() : undefined;
  const confirm = req.body?.confirm === true;

  if (!target || !name) {
    sendAppError(
      res,
      new AppError({
        statusCode: 400,
        code: 'INVALID_UPDATE_PARAMS',
        title: 'Datos de actualización incompletos',
        message: 'Debes indicar target ("core" o "plugin") y name.',
        cause: 'La petición no incluyó los campos obligatorios para identificar qué componente actualizar.',
        nextStep: 'Pulsa "Actualizar" directamente desde la lista en la pestaña Actualizaciones.',
      }),
    );
    return;
  }

  try {
    const result = await applyUpdate({
      target,
      name,
      version,
      confirm,
      actor: req.actor ?? 'admin',
      simulateFailure: Boolean(req.body?.simulateFailure) && config.dryRun,
    });
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'UPDATE_APPLY_FAILED',
      title: `No se pudo actualizar ${name}`,
      nextStep: 'Revisa los pasos del asistente y los logs en "Backups / Logs".',
    });
  }
});

// 3. World management (seed & safe rotation)
apiRouter.get('/world', (_req, res) => {
  try {
    res.json({ ok: true, ...getWorldInfo() });
  } catch (err) {
    sendAppError(res, err, {
      code: 'WORLD_READ_FAILED',
      title: 'No se pudo leer la información del mundo',
      cause: 'server.properties o las carpetas del mundo no están accesibles en MC_SERVER_DIR.',
      nextStep: 'Verifica que MC_SERVER_DIR en .env apunte a /root/minecraft-server y tenga permisos de lectura.',
    });
  }
});

apiRouter.put('/world/seed', async (req: AuthReq, res) => {
  try {
    const result = await updateWorldSeed({
      seed: req.body?.seed,
      resetWorld: Boolean(req.body?.resetWorld),
      confirm: req.body?.confirm === true,
      actor: req.actor ?? 'admin',
    });
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'WORLD_SEED_FAILED',
      title: 'No se pudo actualizar la semilla del mundo',
    });
  }
});

// 4. Players management (Java + Bedrock/Floodgate)
apiRouter.get('/players', async (_req, res) => {
  try {
    const overview = await getPlayersOverview();
    res.json(overview);
  } catch (err) {
    sendAppError(res, err, {
      code: 'PLAYERS_READ_FAILED',
      title: 'No se pudo leer la lista de jugadores',
      cause: 'Error al leer ops.json, whitelist.json, banned-players.json o usercache.json.',
      nextStep: 'Verifica que los archivos JSON en MC_SERVER_DIR sean válidos y legibles.',
    });
  }
});

apiRouter.post('/players/action', async (req: AuthReq, res) => {
  const action = String(req.body?.action ?? '') as PlayerActionType;
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
  try {
    const result = await executePlayerAction({
      action,
      target: req.body?.target,
      reason,
      actor: req.actor ?? 'admin',
    });
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'PLAYER_ACTION_FAILED',
      title: 'No se pudo aplicar la acción al jugador',
    });
  }
});

// 5. Audit & events history
apiRouter.get('/audit', (_req, res) => {
  const s = store.get();
  res.json({
    ok: true,
    auditLog: s.auditLog,
    incidents: s.incidents,
  });
});

// 6. Logs & diagnostics + SSE stream
apiRouter.get('/logs', (req, res) => {
  try {
    const limitRaw = Number.parseInt(String(req.query.limit ?? config.logTailLines), 10);
    const limit = Number.isFinite(limitRaw) ? Math.max(20, Math.min(2000, limitRaw)) : config.logTailLines;
    const logPath = getLogFilePath();
    const exists = fs.existsSync(logPath);
    let sizeBytes = 0;
    let mtimeIso: string | null = null;
    if (exists) {
      const st = fs.statSync(logPath);
      sizeBytes = st.size;
      mtimeIso = st.mtime.toISOString();
    }
    const rawLines = exists ? readLogTail(logPath, limit) : [];
    const failedFiles = scanFailedJarFiles(getPluginsDir());
    const parsedLines = rawLines.map((line, i) => parseLogLine(line, i));
    const analysis = analyzeLogs(rawLines, {
      expectedBedrockPort: config.endpoints.bedrockUdpPort,
      failedJarFilesOnDisk: failedFiles,
    });

    res.json({
      ok: true,
      dryRun: config.dryRun,
      usingSandbox: config.dryRunUseSandbox,
      logPath,
      exists,
      sizeBytes,
      mtimeIso,
      lines: parsedLines,
      analysis,
      failedFiles,
    });
  } catch (err) {
    sendAppError(res, err, {
      code: 'LOGS_READ_FAILED',
      title: 'No se pudieron leer los logs',
    });
  }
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
  let hadFile = fs.existsSync(logPath);

  const sendEvent = (event: string, payload: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
  };

  sendEvent('status', {
    logPath,
    exists: hadFile,
    dryRun: config.dryRun,
    usingSandbox: config.dryRunUseSandbox,
  });

  const initialLines = hadFile ? readLogTail(logPath, 150) : [];
  if (hadFile) {
    try {
      lastSize = fs.statSync(logPath).size;
    } catch {
      lastSize = 0;
    }
  }
  sendEvent(
    'init',
    initialLines.map((line) => parseLogLine(line, lineIndex++)),
  );

  const poll = setInterval(() => {
    const existsNow = fs.existsSync(logPath);
    if (existsNow !== hadFile) {
      hadFile = existsNow;
      sendEvent('status', {
        logPath,
        exists: existsNow,
        dryRun: config.dryRun,
        usingSandbox: config.dryRunUseSandbox,
      });
      if (!existsNow) {
        lastSize = 0;
        return;
      }
    }
    if (!existsNow) return;

    try {
      const stat = fs.statSync(logPath);
      if (stat.size < lastSize) {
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
    } catch (err) {
      sendEvent('status', {
        logPath,
        exists: false,
        error: err instanceof Error ? err.message : 'Error leyendo latest.log',
      });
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

// 7. Backups & restore
apiRouter.get('/backups', async (_req, res) => {
  try {
    const backups = await listBackups();
    res.json({ ok: true, backups, backupsDir: config.backupsDir, dryRun: config.dryRun });
  } catch (err) {
    sendAppError(res, err, {
      code: 'BACKUPS_LIST_FAILED',
      title: 'No se pudieron listar los respaldos',
    });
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
    sendAppError(res, err, {
      code: 'BACKUP_CREATE_FAILED',
      title: 'No se pudo crear el respaldo',
      cause: 'Puede faltar espacio en disco o permisos en BACKUP_DIR (/root/backups).',
      nextStep: 'Libera espacio o verifica los permisos de /root/backups e inténtalo de nuevo.',
    });
  }
});

apiRouter.delete('/backups/:fileName', (req: AuthReq, res) => {
  try {
    deleteBackup(req.params.fileName, req.actor ?? 'admin');
    res.json({ ok: true });
  } catch (err) {
    sendAppError(res, err, {
      code: 'BACKUP_DELETE_FAILED',
      title: 'No se pudo eliminar el respaldo',
    });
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
    sendAppError(res, err, {
      code: 'BACKUP_RESTORE_FAILED',
      title: 'No se pudo restaurar el respaldo',
      nextStep: 'Revisa los logs de restauración antes de iniciar el servidor manualmente.',
    });
  }
});

// 8. Legacy core & plugin routes (maintained cleanly with standardized errors)
apiRouter.get('/core/status', (_req, res) => {
  const state = store.get();
  res.json({
    ok: true,
    pinnedCore: state.pinnedCore,
    history: state.coreHistory,
    upgrade: getCoreUpgradeStatus(),
    dryRun: config.dryRun,
  });
});

apiRouter.get('/core/catalog', async (req, res) => {
  const software = req.query.software === 'paper' ? 'paper' : 'purpur';
  const version =
    typeof req.query.version === 'string' && req.query.version.trim()
      ? req.query.version.trim()
      : undefined;
  try {
    const catalog = await fetchCoreCatalog(software, version);
    res.json(catalog);
  } catch (err) {
    sendAppError(res, err, {
      code: 'CORE_CATALOG_FAILED',
      title: 'No se pudo consultar el catálogo de Purpur/Paper',
    });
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
    sendAppError(
      res,
      new AppError({
        statusCode: 400,
        code: 'INVALID_CORE_PARAMS',
        title: 'Parámetros de núcleo inválidos',
        message: 'Debes indicar software, versión y build válidos.',
        cause: 'Alguno de los parámetros de la solicitud faltaba o contenía caracteres no permitidos.',
        nextStep: 'Selecciona una build desde la pestaña Actualizaciones.',
      }),
    );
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
    sendAppError(res, err, {
      code: 'CORE_UPGRADE_FAILED',
      title: 'Falló la actualización del núcleo',
    });
  }
});

apiRouter.post('/core/rollback', async (req: AuthReq, res) => {
  try {
    const result = await rollbackCoreFromBak(req.actor ?? 'admin');
    res.json(result);
  } catch (err) {
    sendAppError(res, err, {
      code: 'CORE_ROLLBACK_FAILED',
      title: 'No se pudo revertir paper.jar.bak',
    });
  }
});

apiRouter.get('/plugins', (_req, res) => {
  res.json({ ok: true, ...listInstalledPlugins() });
});

apiRouter.post('/plugins/check-updates', async (_req, res) => {
  try {
    const plugins = await checkPluginsUpdates();
    res.json({ ok: true, plugins, failedFiles: scanFailedJarFiles(getPluginsDir()) });
  } catch (err) {
    sendAppError(res, err, {
      code: 'PLUGIN_CHECK_FAILED',
      title: 'No se pudieron comprobar actualizaciones de plugins',
    });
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
    sendAppError(res, err, {
      code: 'PLUGIN_TOGGLE_FAILED',
      title: 'No se pudo habilitar/deshabilitar el plugin',
    });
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
    sendAppError(res, err, {
      code: 'PLUGIN_UPDATE_FAILED',
      title: `No se pudo actualizar ${req.params.fileName}`,
    });
  }
});

apiRouter.post('/plugins/upload', upload.single('jar'), (req: AuthReq, res: Response) => {
  if (!req.file) {
    sendAppError(
      res,
      new AppError({
        statusCode: 400,
        code: 'JAR_FILE_REQUIRED',
        title: 'No se recibió ningún archivo .jar',
        message: 'Adjunta un archivo .jar válido para instalarlo en plugins/.',
        cause: 'El formulario no incluyó el campo "jar" o la selección estaba vacía.',
        nextStep: 'Elige un archivo .jar desde tu equipo y vuelve a subirlo.',
      }),
    );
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
    sendAppError(res, err, {
      code: 'JAR_UPLOAD_REJECTED',
      title: 'Archivo .jar rechazado',
      cause: 'El archivo no es un ZIP/JAR válido o no contiene plugin.yml / paper-plugin.yml.',
      nextStep: 'Descarga el archivo oficial desde Hangar, Modrinth o GeyserMC e inténtalo de nuevo.',
    });
  }
});

// 9. Scheduler & incidents
apiRouter.get('/scheduler', (_req, res) => {
  const s = store.get();
  res.json({
    ok: true,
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
    sendAppError(res, err, {
      code: 'SCHEDULER_RUN_FAILED',
      title: 'No se pudo ejecutar la revisión automática',
    });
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

// Multer & fallback JSON error handler (ALWAYS standardized!)
apiRouter.use((err: Error, _req: Request, res: Response, _next: express.NextFunction) => {
  sendAppError(res, err, {
    code: 'REQUEST_ERROR',
    title: 'Solicitud inválida',
  });
});

import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import cookieParser from 'cookie-parser';
import { config } from './config';
import { ensureDryRunSandbox } from './lib/dryRunSeed';
import { getAuthStatus } from './lib/auth';
import { startSchedulerLoop, stopSchedulerLoop } from './lib/scheduler';
import { apiRouter } from './routes/api';

const app = express();

if (config.trustProxy) {
  app.set('trust proxy', 1);
}

// Security headers (zero extra dep)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());

// Initialize dry-run sandbox if enabled
ensureDryRunSandbox();
getAuthStatus();

// API routes
app.use('/api', apiRouter);

// Serve built React frontend in production
const webDistPath = path.resolve(process.cwd(), 'web', 'dist');
if (fs.existsSync(webDistPath)) {
  app.use(express.static(webDistPath));
  app.get('*', (req, res) => {
    if (req.path.startsWith('/api/')) {
      res.status(404).json({ error: 'Endpoint no encontrado' });
      return;
    }
    res.sendFile(path.join(webDistPath, 'index.html'));
  });
} else {
  app.get('/', (_req, res) => {
    res.json({
      name: 'CraftOps Panel API',
      status: 'running',
      dryRun: config.dryRun,
      note: 'Ejecuta `npm run build:web` para compilar la interfaz web.',
    });
  });
}

startSchedulerLoop();

const server = app.listen(config.panelPort, config.panelHost, () => {
  console.log('====================================================================');
  console.log(`CraftOps Panel iniciado en http://${config.panelHost}:${config.panelPort}`);
  console.log(`Modo operativo: ${config.dryRun ? 'DRY-RUN (simulacion)' : 'PRODUCCION (servidor real)'} — ${config.dryRunReason}`);
  console.log(`Servidor MC:    ${config.serverDir}`);
  console.log(`Backups:        ${config.backupsDir}`);
  console.log(`Servicio unit:  ${config.serviceName}`);
  console.log('====================================================================');
});

function shutdown(signal: string) {
  console.log(`[CraftOps] Recibido ${signal}, cerrando...`);
  stopSchedulerLoop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

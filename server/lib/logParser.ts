import fs from 'node:fs';
import path from 'node:path';

export type LogLevel = 'INFO' | 'WARN' | 'ERROR' | 'FATAL' | 'DEBUG';

export type LogTag =
  | 'Geyser'
  | 'Floodgate'
  | 'ViaVersion'
  | 'STUN'
  | 'NetherNet'
  | 'Server';

export interface ParsedLogLine {
  index: number;
  raw: string;
  timestamp: string | null;
  thread: string | null;
  level: LogLevel;
  source: string | null;
  message: string;
  tags: LogTag[];
}

export type DiagnosticSeverity = 'critical' | 'warn' | 'info';

export type DiagnosticKind =
  | 'version-mismatch'
  | 'config-mismatch'
  | 'jar-failed'
  | 'stun-port-mismatch'
  | 'plugin-disabled'
  | 'plugin-load-error'
  | 'server-crash';

export interface LogDiagnostic {
  id: string;
  kind: DiagnosticKind;
  severity: DiagnosticSeverity;
  title: string;
  detail: string;
  recommendation: string;
  line: string;
  lineIndex: number | null;
  metadata?: Record<string, string | number>;
}

export interface LogAnalysisResult {
  coreName: string | null;
  coreVersion: string | null;
  coreBuild: string | null;
  coreDisplay: string | null;
  doneDetected: boolean;
  doneDurationSec: number | null;
  geyserVersion: string | null;
  geyserTransport: string | null;
  floodgateVersion: string | null;
  viaVersion: string | null;
  stunPublicIp: string | null;
  stunObservedPort: number | null;
  bedrockPort: number | null;
  disabledPlugins: string[];
  failedJarMentions: string[];
  playersOnlineEstimate: string[];
  diagnostics: LogDiagnostic[];
  counts: {
    total: number;
    warn: number;
    error: number;
    geyser: number;
    floodgate: number;
    viaversion: number;
    stun: number;
  };
}

const LOG_LINE_RE = /^\[(\d{2}:\d{2}:\d{2})\]\s+\[([^/]+)\/([A-Z]+)\]:\s*(.*)$/;
const PLUGIN_PREFIX_RE = /^\[([A-Za-z0-9._-]+)\]\s*(.*)$/;

function detectLevel(rawLevel: string | null, raw: string): LogLevel {
  if (rawLevel === 'WARN' || rawLevel === 'WARNING') return 'WARN';
  if (rawLevel === 'ERROR') return 'ERROR';
  if (rawLevel === 'FATAL') return 'FATAL';
  if (rawLevel === 'DEBUG' || rawLevel === 'TRACE') return 'DEBUG';
  if (/\b(FATAL|OutOfMemoryError|crash report)\b/i.test(raw)) return 'FATAL';
  if (/\b(ERROR|Exception:|Caused by:|Could not load)\b/i.test(raw)) return 'ERROR';
  if (/\bWARN\b/i.test(raw)) return 'WARN';
  return 'INFO';
}

function detectTags(raw: string, source: string | null): LogTag[] {
  const tags: LogTag[] = [];
  const hay = `${source ?? ''} ${raw}`.toLowerCase();
  if (hay.includes('geyser')) tags.push('Geyser');
  if (hay.includes('floodgate')) tags.push('Floodgate');
  if (hay.includes('viaversion')) tags.push('ViaVersion');
  if (hay.includes('stun')) tags.push('STUN');
  if (hay.includes('nethernet')) tags.push('NetherNet');
  if (tags.length === 0) tags.push('Server');
  return tags;
}

export function parseLogLine(raw: string, index = 0): ParsedLogLine {
  const match = raw.match(LOG_LINE_RE);
  let timestamp: string | null = null;
  let thread: string | null = null;
  let levelRaw: string | null = null;
  let body = raw;

  if (match) {
    timestamp = match[1];
    thread = match[2];
    levelRaw = match[3];
    body = match[4];
  }

  let source: string | null = null;
  let message = body;
  const srcMatch = body.match(PLUGIN_PREFIX_RE);
  if (srcMatch) {
    source = srcMatch[1];
    message = srcMatch[2];
  }

  const level = detectLevel(levelRaw, raw);
  const tags = detectTags(raw, source);

  return {
    index,
    raw,
    timestamp,
    thread,
    level,
    source,
    message,
    tags,
  };
}

export function analyzeLogs(
  lines: string[],
  options: {
    expectedBedrockPort?: number;
    failedJarFilesOnDisk?: string[];
  } = {},
): LogAnalysisResult {
  const expectedBedrockPort = options.expectedBedrockPort ?? 19132;
  const result: LogAnalysisResult = {
    coreName: null,
    coreVersion: null,
    coreBuild: null,
    coreDisplay: null,
    doneDetected: false,
    doneDurationSec: null,
    geyserVersion: null,
    geyserTransport: null,
    floodgateVersion: null,
    viaVersion: null,
    stunPublicIp: null,
    stunObservedPort: null,
    bedrockPort: null,
    disabledPlugins: [],
    failedJarMentions: [],
    playersOnlineEstimate: [],
    diagnostics: [],
    counts: {
      total: lines.length,
      warn: 0,
      error: 0,
      geyser: 0,
      floodgate: 0,
      viaversion: 0,
      stun: 0,
    },
  };

  const seenDiagKeys = new Set<string>();
  const playersSet = new Set<string>();
  const disabledSet = new Set<string>();
  const failedMentionsSet = new Set<string>();

  const pushDiag = (diag: LogDiagnostic, dedupeKey: string) => {
    if (seenDiagKeys.has(dedupeKey)) return;
    seenDiagKeys.add(dedupeKey);
    result.diagnostics.push(diag);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const parsed = parseLogLine(raw, i);

    if (parsed.level === 'WARN') result.counts.warn += 1;
    if (parsed.level === 'ERROR' || parsed.level === 'FATAL') result.counts.error += 1;
    if (parsed.tags.includes('Geyser')) result.counts.geyser += 1;
    if (parsed.tags.includes('Floodgate')) result.counts.floodgate += 1;
    if (parsed.tags.includes('ViaVersion')) result.counts.viaversion += 1;
    if (parsed.tags.includes('STUN') || parsed.tags.includes('NetherNet')) result.counts.stun += 1;

    // 1. Core detection: e.g. "This server is running Purpur version 26.2-2632-abc123" or "git-Purpur-2632 (MC: 26.2)"
    const coreRunning = raw.match(
      /This server is running\s+(Purpur|Paper|Spigot|Pufferfish)\s+version\s+([0-9][0-9a-zA-Z._-]*)/i,
    );
    if (coreRunning) {
      result.coreName = coreRunning[1];
      const fullVer = coreRunning[2];
      const verBuild = fullVer.match(/^(\d+\.\d+(?:\.\d+)?)-(\d+)/);
      if (verBuild) {
        result.coreVersion = verBuild[1];
        result.coreBuild = verBuild[2];
        result.coreDisplay = `${coreRunning[1]} ${verBuild[1]}-${verBuild[2]}`;
      } else {
        result.coreVersion = fullVer;
        result.coreDisplay = `${coreRunning[1]} ${fullVer}`;
      }
    }
    const coreGit = raw.match(/git-(Purpur|Paper)-(\d+)\s+\(MC:\s*([0-9.]+)\)/i);
    if (coreGit) {
      result.coreName = coreGit[1];
      result.coreBuild = coreGit[2];
      result.coreVersion = coreGit[3];
      result.coreDisplay = `${coreGit[1]} ${coreGit[3]}-${coreGit[2]}`;
    }

    // 2. Startup Done detection
    const doneMatch = raw.match(/Done\s+\(([0-9.]+)s\)!\s+For help, type\s+"help"/i);
    if (doneMatch) {
      result.doneDetected = true;
      result.doneDurationSec = Number.parseFloat(doneMatch[1]);
    }

    // 3. Key plugin versions
    const geyserLoad = raw.match(/(?:Loading|Enabling)\s+Geyser-Spigot\s+v?([0-9][0-9a-zA-Z._+-]*)/i);
    if (geyserLoad) result.geyserVersion = geyserLoad[1];

    const geyserBanner = raw.match(/Geyser\s+version\s+([0-9][0-9a-zA-Z._+-]*)/i);
    if (geyserBanner && !result.geyserVersion) result.geyserVersion = geyserBanner[1];

    const transportMatch = raw.match(/(?:transport|NetherNet\s+transport)\s*[:=]\s*([a-zA-Z0-9_-]+)/i);
    if (transportMatch) result.geyserTransport = transportMatch[1].toLowerCase();
    if (!result.geyserTransport && /using\s+nethernet|nethernet\s+signaling|nethernet\s+transport/i.test(raw)) {
      result.geyserTransport = 'nethernet';
    }

    const floodgateLoad = raw.match(/(?:Loading|Enabling)\s+floodgate\s+v?([0-9][0-9a-zA-Z._+-]*)/i);
    if (floodgateLoad) result.floodgateVersion = floodgateLoad[1];

    const viaLoad = raw.match(/(?:Loading|Enabling)\s+ViaVersion\s+v?([0-9][0-9a-zA-Z._+-]*)/i);
    if (viaLoad) result.viaVersion = viaLoad[1];

    // 4. STUN / NetherNet IP & port mapping
    const bedrockPortMatch = raw.match(
      /(?:Started Geyser on|listening on|Bedrock.*port)\s+(?:[0-9.]+|\[::\]|0\.0\.0\.0)?:(\d{2,5})/i,
    );
    if (bedrockPortMatch) {
      result.bedrockPort = Number.parseInt(bedrockPortMatch[1], 10);
    }

    const stunMatch = raw.match(
      /(?:STUN|mapped|reflexive|external|public)\s+(?:address|endpoint|candidate)?[^0-9]*(\d{1,3}(?:\.\d{1,3}){3}):(\d{2,5})/i,
    );
    if (stunMatch && /stun|nethernet|reflexive|mapped/i.test(raw)) {
      const ip = stunMatch[1];
      const port = Number.parseInt(stunMatch[2], 10);
      result.stunPublicIp = ip;
      result.stunObservedPort = port;
      const refPort = result.bedrockPort ?? expectedBedrockPort;
      if (port !== refPort) {
        pushDiag(
          {
            id: `stun-mismatch-${ip}-${port}`,
            kind: 'stun-port-mismatch',
            severity: 'warn',
            title: `Puerto STUN distinto (${port} vs udp/${refPort})`,
            detail: `NetherNet/STUN mapeo ${ip}:${port}, distinto al puerto Bedrock configurado udp/${refPort}.`,
            recommendation:
              'Verifica NAT/UPnP o usa el tunel playit.gg activo para clientes Bedrock externos sin depender de port-forwarding simetrico.',
            line: raw,
            lineIndex: i,
            metadata: { ip, observedPort: port, expectedPort: refPort },
          },
          `stun-${ip}-${port}-${refPort}`,
        );
      }
    }

    // 5. Version mismatch detection (e.g. "26.2 vs 26.3", "requires 26.3", "Unsupported server version")
    const vsMismatch = raw.match(/\b(\d+\.\d+(?:\.\d+)?)\s*(?:vs\.?|!=|\/)\s*(\d+\.\d+(?:\.\d+)?)\b/i);
    if (vsMismatch && /version|server|protocol|minecraft|mismatch|outdated|compatib|geyser|viaversion/i.test(raw)) {
      const a = vsMismatch[1];
      const b = vsMismatch[2];
      if (a !== b) {
        pushDiag(
          {
            id: `ver-mismatch-${a}-${b}`,
            kind: 'version-mismatch',
            severity: 'critical',
            title: `Desface de version detectado (${a} vs ${b})`,
            detail: parsed.message,
            recommendation:
              'Revisa la compatibilidad entre el nucleo Purpur/Paper, Geyser-Spigot y ViaVersion antes de actualizar.',
            line: raw,
            lineIndex: i,
            metadata: { detected: a, expected: b },
          },
          `ver-${a}-${b}`,
        );
      }
    }

    const requiresMatch = raw.match(
      /(?:requires|expects?|supports?\s+only|needs?)\s+(?:Minecraft|server\s+version|version)?\s*(\d+\.\d+(?:\.\d+)?)/i,
    );
    if (requiresMatch && result.coreVersion && requiresMatch[1] !== result.coreVersion) {
      pushDiag(
        {
          id: `ver-req-${result.coreVersion}-${requiresMatch[1]}`,
          kind: 'version-mismatch',
          severity: 'critical',
          title: `Version incompatible (${result.coreVersion} vs ${requiresMatch[1]})`,
          detail: `El plugin/componente exige ${requiresMatch[1]}, pero el nucleo detectado es ${result.coreVersion}.`,
          recommendation: 'Fija la version compatible del plugin o actualiza ViaVersion/nucleo usando el flujo de 5 pasos.',
          line: raw,
          lineIndex: i,
          metadata: { coreVersion: result.coreVersion, requiredVersion: requiresMatch[1] },
        },
        `ver-req-${result.coreVersion}-${requiresMatch[1]}`,
      );
    }

    if (/outdated server|unsupported server version|incompatible version/i.test(raw)) {
      pushDiag(
        {
          id: `ver-unsupported-${i}`,
          kind: 'version-mismatch',
          severity: 'warn',
          title: 'Aviso de version no soportada / desactualizada',
          detail: parsed.message,
          recommendation: 'Comprueba actualizaciones compatibles de ViaVersion, Geyser-Spigot o nucleo.',
          line: raw,
          lineIndex: i,
        },
        `ver-unsup-${parsed.source ?? 'srv'}-${parsed.message.slice(0, 40)}`,
      );
    }

    // 6. Config version mismatch detection (e.g. "config (33 > 31)", "config version 33 is newer than 31")
    const cfgGt = raw.match(
      /config(?:uration|\s+version|-version)?[^0-9]{0,25}\(?(\d+)\s*(?:>|!=|is newer than|expected)\s*(\d+)\)?/i,
    );
    if (cfgGt) {
      const foundCfg = Number.parseInt(cfgGt[1], 10);
      const expectedCfg = Number.parseInt(cfgGt[2], 10);
      if (foundCfg !== expectedCfg) {
        pushDiag(
          {
            id: `cfg-mismatch-${foundCfg}-${expectedCfg}`,
            kind: 'config-mismatch',
            severity: 'warn',
            title: `Desface de configuracion (${foundCfg} > ${expectedCfg})`,
            detail: parsed.message,
            recommendation:
              'Un plugin antiguo leyo un config.yml mas nuevo (o viceversa). Restaura el backup previo o regenera el archivo config.yml tras respaldarlo.',
            line: raw,
            lineIndex: i,
            metadata: { currentConfig: foundCfg, expectedConfig: expectedCfg },
          },
          `cfg-${foundCfg}-${expectedCfg}`,
        );
      }
    }

    // 7. *.jar.failed mentions in logs
    const failedJarMatch = raw.match(/([a-zA-Z0-9._+-]+\.jar\.failed)/gi);
    if (failedJarMatch) {
      for (const fileName of failedJarMatch) {
        failedMentionsSet.add(fileName);
        pushDiag(
          {
            id: `jar-failed-log-${fileName}`,
            kind: 'jar-failed',
            severity: 'critical',
            title: `Artefacto fallido detectado: ${fileName}`,
            detail: parsed.message,
            recommendation:
              'Limpia o mueve el archivo *.jar.failed a cuarentena y verifica el ultimo cambio/rollback.',
            line: raw,
            lineIndex: i,
            metadata: { fileName },
          },
          `jar-failed-${fileName}`,
        );
      }
    }

    // 8. Disabled plugins / load errors
    const disableMatch = raw.match(/Disabling\s+([A-Za-z0-9._-]+)\s+v?([0-9][0-9a-zA-Z._+-]*)?/i);
    if (disableMatch) {
      const pName = disableMatch[1];
      const isStopping = lines.slice(Math.max(0, i - 6), i).some((prev) => /Stopping server|Stopping the server/i.test(prev));
      if (!isStopping) {
        disabledSet.add(pName);
        const isCriticalCrossplay = /geyser|floodgate/i.test(pName);
        pushDiag(
          {
            id: `plugin-disabled-${pName}`,
            kind: 'plugin-disabled',
            severity: isCriticalCrossplay ? 'critical' : 'warn',
            title: `Plugin deshabilitado durante arranque: ${pName}`,
            detail: parsed.message,
            recommendation: isCriticalCrossplay
              ? 'Geyser/Floodgate es critico para cross-play Bedrock. Ejecuta rollback automatico o restaura el backup.'
              : 'Revisa dependencias y compatibilidad del plugin con el nucleo actual.',
            line: raw,
            lineIndex: i,
            metadata: { plugin: pName },
          },
          `disabled-${pName}`,
        );
      }
    }

    const loadErrorMatch = raw.match(/(?:Could not load|Error occurred while enabling)\s+['"]?([A-Za-z0-9._+-]+)['"]?/i);
    if (loadErrorMatch) {
      const target = loadErrorMatch[1];
      const isCritical = /geyser|floodgate/i.test(target);
      pushDiag(
        {
          id: `plugin-load-err-${target}`,
          kind: 'plugin-load-error',
          severity: isCritical ? 'critical' : 'warn',
          title: `Error al cargar ${target}`,
          detail: parsed.message,
          recommendation: 'Inspecciona la traza en consola, verifica dependencias y SHA-256 del JAR.',
          line: raw,
          lineIndex: i,
          metadata: { target },
        },
        `load-err-${target}`,
      );
    }

    // 9. Crash signature
    if (/OutOfMemoryError|Crash report saved to|Encountered an unexpected exception/i.test(raw)) {
      pushDiag(
        {
          id: `server-crash-${i}`,
          kind: 'server-crash',
          severity: 'critical',
          title: 'Fallo critico del servidor detectado',
          detail: parsed.message,
          recommendation: 'Revisa el crash-report y considera rollback del ultimo cambio aplicado.',
          line: raw,
          lineIndex: i,
        },
        'server-crash',
      );
    }

    // 10. Player join/leave tracking
    const joined = raw.match(/:\s+([A-Za-z0-9._]{3,32})\s+joined the game/);
    if (joined) playersSet.add(joined[1]);
    const left = raw.match(/:\s+([A-Za-z0-9._]{3,32})\s+left the game/);
    if (left) playersSet.delete(left[1]);
  }

  // Add disk-detected *.jar.failed files
  if (options.failedJarFilesOnDisk && options.failedJarFilesOnDisk.length > 0) {
    for (const fileName of options.failedJarFilesOnDisk) {
      failedMentionsSet.add(fileName);
      pushDiag(
        {
          id: `jar-failed-disk-${fileName}`,
          kind: 'jar-failed',
          severity: 'critical',
          title: `Archivo huerfano en disco: ${fileName}`,
          detail: `Se encontro ${fileName} dentro del directorio plugins/.`,
          recommendation: 'Muevelo a cuarentena o eliminalo para evitar errores recurrentes al iniciar.',
          line: `plugins/${fileName}`,
          lineIndex: null,
          metadata: { fileName },
        },
        `jar-failed-${fileName}`,
      );
    }
  }

  result.disabledPlugins = Array.from(disabledSet);
  result.failedJarMentions = Array.from(failedMentionsSet);
  result.playersOnlineEstimate = Array.from(playersSet);

  return result;
}

export function scanFailedJarFiles(pluginsDir: string): string[] {
  if (!fs.existsSync(pluginsDir)) return [];
  try {
    return fs
      .readdirSync(pluginsDir)
      .filter((name) => name.toLowerCase().endsWith('.jar.failed'))
      .sort();
  } catch {
    return [];
  }
}

export function readLogTail(logPath: string, maxLines: number): string[] {
  if (!fs.existsSync(logPath)) return [];
  const stat = fs.statSync(logPath);
  const maxBytes = Math.min(stat.size, 2 * 1024 * 1024);
  const fd = fs.openSync(logPath, 'r');
  try {
    const buffer = Buffer.alloc(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, Math.max(0, stat.size - maxBytes));
    const text = buffer.toString('utf8');
    const allLines = text.split(/\r?\n/);
    if (allLines.length > 0 && allLines[allLines.length - 1] === '') allLines.pop();
    return allLines.slice(-maxLines);
  } finally {
    fs.closeSync(fd);
  }
}

export function readPluginDirectoryFailedSummary(pluginsDir: string): {
  failedCount: number;
  files: Array<{ name: string; fullPath: string }>;
} {
  const names = scanFailedJarFiles(pluginsDir);
  return {
    failedCount: names.length,
    files: names.map((name) => ({ name, fullPath: path.join(pluginsDir, name) })),
  };
}

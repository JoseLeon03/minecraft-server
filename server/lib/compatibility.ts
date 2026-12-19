export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  build?: number;
  isSnapshot: boolean;
  raw: string;
}

export type CompatibilityStatus = 'compatible' | 'warning' | 'blocked';

export interface CompatibilityCheckItem {
  component: string;
  currentVersion: string;
  targetVersion: string;
  status: CompatibilityStatus;
  reason: string;
}

export interface CompatibilityReport {
  overall: CompatibilityStatus;
  canProceed: boolean;
  requiresOverride: boolean;
  summary: string;
  checks: CompatibilityCheckItem[];
}

export function parseVersion(raw: string | null | undefined): ParsedSemver | null {
  if (!raw) return null;
  const cleaned = raw.trim().replace(/^v/i, '');
  const match = cleaned.match(/(\d+)\.(\d+)(?:\.(\d+))?(?:[-+](\d+))?/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
    build: match[4] ? Number.parseInt(match[4], 10) : undefined,
    isSnapshot: /snapshot|dev|alpha|beta|rc|nightly/i.test(cleaned),
    raw: cleaned,
  };
}

export function compareVersions(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.build !== undefined && b.build !== undefined && a.build !== b.build) {
    return a.build - b.build;
  }
  return 0;
}

export interface InstalledPluginMeta {
  name: string;
  version: string;
  apiVersion?: string | null;
  configVersion?: number | null;
  expectedConfigVersion?: number | null;
  enabled: boolean;
  supportedMcMax?: string | null;
  requiredMcMin?: string | null;
  requiredProtocol?: number | null;
  coreProtocol?: number | null;
}

/**
 * Rough protocol mapping helper for modern Minecraft Java releases (1.21.x + calendar versioning 26.x).
 * Unknown versions can also carry explicit protocol numbers from upstream metadata.
 */
export function inferProtocolForMcVersion(mcVersion: string | null | undefined): number | null {
  const v = parseVersion(mcVersion);
  if (!v) return null;
  const key = `${v.major}.${v.minor}.${v.patch}`;
  const known: Record<string, number> = {
    '1.20.4': 765,
    '1.20.6': 766,
    '1.21.0': 767,
    '1.21.1': 767,
    '1.21.3': 768,
    '1.21.4': 769,
    '1.21.5': 770,
    '1.21.6': 771,
    '1.21.7': 772,
    '1.21.8': 772,
    '26.1.0': 775,
    '26.1.1': 775,
    '26.2.0': 776,
    '26.3.0': 777,
    '26.4.0': 778,
  };
  if (known[key] !== undefined) return known[key];
  // Heuristic monotonic mapping for future 26.x / 27.x drops
  if (v.major >= 26) {
    return 774 + (v.major - 26) * 4 + v.minor;
  }
  return null;
}

function worstStatus(a: CompatibilityStatus, b: CompatibilityStatus): CompatibilityStatus {
  const rank: Record<CompatibilityStatus, number> = { compatible: 0, warning: 1, blocked: 2 };
  return rank[b] > rank[a] ? b : a;
}

export function evaluateCoreCompatibility(params: {
  currentCoreVersion: string | null;
  targetCoreSoftware: 'purpur' | 'paper';
  targetCoreVersion: string;
  currentCoreSoftware?: string | null;
  plugins: InstalledPluginMeta[];
  configVersionCurrent?: number | null;
  configVersionTarget?: number | null;
}): CompatibilityReport {
  const checks: CompatibilityCheckItem[] = [];
  let overall: CompatibilityStatus = 'compatible';

  const curCore = parseVersion(params.currentCoreVersion);
  const tgtCore = parseVersion(params.targetCoreVersion);

  // Software change warning (e.g. Purpur -> Paper)
  if (
    params.currentCoreSoftware &&
    params.currentCoreSoftware.toLowerCase() !== params.targetCoreSoftware.toLowerCase()
  ) {
    const status: CompatibilityStatus = 'warning';
    overall = worstStatus(overall, status);
    checks.push({
      component: 'Nucleo',
      currentVersion: `${params.currentCoreSoftware} ${params.currentCoreVersion ?? 'desconocida'}`,
      targetVersion: `${params.targetCoreSoftware} ${params.targetCoreVersion}`,
      status,
      reason: `Cambio de software (${params.currentCoreSoftware} → ${params.targetCoreSoftware}). Algunas opciones de purpur.yml podrian ignorarse.`,
    });
  }

  // Downgrade warning
  if (curCore && tgtCore && compareVersions(tgtCore, curCore) < 0) {
    const status: CompatibilityStatus = 'warning';
    overall = worstStatus(overall, status);
    checks.push({
      component: 'Rama de mundo',
      currentVersion: curCore.raw,
      targetVersion: tgtCore.raw,
      status,
      reason:
        'Downgrade de version de Minecraft detectado. Los mundos guardados en una version superior pueden corromperse; se requiere backup verificado.',
    });
  }

  // Config version mismatch check (e.g. 33 > 31)
  if (
    params.configVersionCurrent != null &&
    params.configVersionTarget != null &&
    params.configVersionCurrent > params.configVersionTarget
  ) {
    const status: CompatibilityStatus = 'warning';
    overall = worstStatus(overall, status);
    checks.push({
      component: 'Configuracion',
      currentVersion: `config ${params.configVersionCurrent}`,
      targetVersion: `config ${params.configVersionTarget}`,
      status,
      reason: `Desface de configuracion (${params.configVersionCurrent} > ${params.configVersionTarget}). El nucleo destino espera un esquema mas antiguo.`,
    });
  }

  const tgtProtocol = inferProtocolForMcVersion(params.targetCoreVersion);

  // Evaluate key plugins against target core
  for (const plugin of params.plugins) {
    if (!plugin.enabled) continue;
    const lowName = plugin.name.toLowerCase();

    if (lowName.includes('geyser') || lowName.includes('floodgate') || lowName.includes('viaversion')) {
      const isSnapshot = parseVersion(plugin.version)?.isSnapshot ?? false;
      const curMajorMinor = curCore ? `${curCore.major}.${curCore.minor}` : null;
      const tgtMajorMinor = tgtCore ? `${tgtCore.major}.${tgtCore.minor}` : null;

      if (plugin.supportedMcMax) {
        const maxVer = parseVersion(plugin.supportedMcMax);
        if (maxVer && tgtCore && compareVersions(tgtCore, maxVer) > 0) {
          const status: CompatibilityStatus = lowName.includes('geyser') || lowName.includes('floodgate')
            ? 'blocked'
            : 'warning';
          overall = worstStatus(overall, status);
          checks.push({
            component: plugin.name,
            currentVersion: plugin.version,
            targetVersion: params.targetCoreVersion,
            status,
            reason: `${plugin.name} ${plugin.version} solo declara soporte hasta ${plugin.supportedMcMax}, inferior al nucleo destino ${params.targetCoreVersion}.`,
          });
          continue;
        }
      }

      if (plugin.requiredProtocol && tgtProtocol && plugin.requiredProtocol > tgtProtocol) {
        const status: CompatibilityStatus = 'blocked';
        overall = worstStatus(overall, status);
        checks.push({
          component: plugin.name,
          currentVersion: plugin.version,
          targetVersion: params.targetCoreVersion,
          status,
          reason: `${plugin.name} requiere protocolo ${plugin.requiredProtocol}, pero ${params.targetCoreVersion} usa protocolo ${tgtProtocol}.`,
        });
        continue;
      }

      if (curMajorMinor && tgtMajorMinor && curMajorMinor !== tgtMajorMinor) {
        const status: CompatibilityStatus = 'warning';
        overall = worstStatus(overall, status);
        checks.push({
          component: plugin.name,
          currentVersion: plugin.version,
          targetVersion: params.targetCoreVersion,
          status,
          reason: `Cambio de rama (${curMajorMinor} → ${tgtMajorMinor}). Verifica que ${plugin.name} (${plugin.version}) soporte ${params.targetCoreVersion} antes de reiniciar en produccion.`,
        });
      } else {
        checks.push({
          component: plugin.name,
          currentVersion: plugin.version,
          targetVersion: params.targetCoreVersion,
          status: isSnapshot ? 'compatible' : 'compatible',
          reason: isSnapshot
            ? `Build snapshot activa compatible con la rama ${tgtMajorMinor ?? params.targetCoreVersion}.`
            : `Compatible con ${params.targetCoreVersion}.`,
        });
      }
    }
  }

  const summary =
    overall === 'blocked'
      ? 'Actualizacion bloqueada por incompatibilidad critica con plugins cross-play.'
      : overall === 'warning'
        ? 'Actualizacion permitida con advertencias de compatibilidad; revisa los detalles.'
        : 'Todas las comprobaciones de compatibilidad pasaron sin conflictos.';

  return {
    overall,
    canProceed: overall !== 'blocked',
    requiresOverride: overall === 'blocked',
    summary,
    checks,
  };
}

/**
 * Evaluates updating a plugin (especially Geyser-Spigot) against the current server core & ViaVersion.
 * Blocks by default when Geyser requires a protocol/Minecraft version higher than the core or ViaVersion.
 */
export function evaluatePluginUpdateCompatibility(params: {
  pluginName: string;
  currentPluginVersion: string;
  targetPluginVersion: string;
  coreVersion: string | null;
  coreProtocol?: number | null;
  viaVersion?: string | null;
  viaSupportedMaxMc?: string | null;
  viaSupportedMaxProtocol?: number | null;
  targetRequiresMcMin?: string | null;
  targetRequiresProtocol?: number | null;
  currentConfigVersion?: number | null;
  targetConfigVersion?: number | null;
}): CompatibilityReport {
  const checks: CompatibilityCheckItem[] = [];
  let overall: CompatibilityStatus = 'compatible';

  const lowName = params.pluginName.toLowerCase();
  const isGeyser = lowName.includes('geyser');
  const coreVer = parseVersion(params.coreVersion);
  const coreProto = params.coreProtocol ?? inferProtocolForMcVersion(params.coreVersion);
  const reqMinVer = parseVersion(params.targetRequiresMcMin);
  const viaMaxVer = parseVersion(params.viaSupportedMaxMc);
  const reqProto =
    params.targetRequiresProtocol ??
    (params.targetRequiresMcMin ? inferProtocolForMcVersion(params.targetRequiresMcMin) : null);
  const viaMaxProto =
    params.viaSupportedMaxProtocol ??
    (params.viaSupportedMaxMc ? inferProtocolForMcVersion(params.viaSupportedMaxMc) : null);

  // Check required Minecraft version vs Core
  if (reqMinVer && coreVer && compareVersions(reqMinVer, coreVer) > 0) {
    const canViaBridge =
      viaMaxVer && compareVersions(viaMaxVer, reqMinVer) >= 0;

    if (isGeyser && !canViaBridge) {
      overall = worstStatus(overall, 'blocked');
      checks.push({
        component: 'Nucleo vs Geyser',
        currentVersion: params.coreVersion ?? 'desconocida',
        targetVersion: `${params.pluginName} ${params.targetPluginVersion} (req. ${reqMinVer.raw})`,
        status: 'blocked',
        reason: `Geyser ${params.targetPluginVersion} exige Minecraft ${reqMinVer.raw} (superior al nucleo ${coreVer.raw})${params.viaVersion ? ` y ViaVersion ${params.viaVersion} no cubre ese salto` : ' y ViaVersion no tiene cobertura confirmada'}.`,
      });
    } else if (isGeyser && canViaBridge) {
      overall = worstStatus(overall, 'warning');
      checks.push({
        component: 'Nucleo vs Geyser + ViaVersion',
        currentVersion: params.coreVersion ?? 'desconocida',
        targetVersion: `${params.pluginName} ${params.targetPluginVersion} (req. ${reqMinVer.raw})`,
        status: 'warning',
        reason: `Geyser exige ${reqMinVer.raw} (nucleo actual ${coreVer.raw}), pero ViaVersion ${params.viaVersion ?? ''} cubre hasta ${viaMaxVer.raw}. Verifica en staging.`,
      });
    } else {
      overall = worstStatus(overall, 'blocked');
      checks.push({
        component: params.pluginName,
        currentVersion: params.coreVersion ?? 'desconocida',
        targetVersion: `${params.targetPluginVersion} (req. ${reqMinVer.raw})`,
        status: 'blocked',
        reason: `${params.pluginName} ${params.targetPluginVersion} exige Minecraft ${reqMinVer.raw}, superior al nucleo ${coreVer.raw}.`,
      });
    }
  }

  // Check required protocol explicitly vs Core and ViaVersion
  if (reqProto !== null && coreProto !== null && reqProto > coreProto) {
    const viaCovers = viaMaxProto !== null && viaMaxProto >= reqProto;
    if (isGeyser && !viaCovers) {
      overall = worstStatus(overall, 'blocked');
      checks.push({
        component: 'Protocolo Geyser vs Nucleo/ViaVersion',
        currentVersion: `proto ${coreProto}${viaMaxProto ? ` (Via hasta ${viaMaxProto})` : ''}`,
        targetVersion: `proto ${reqProto}`,
        status: 'blocked',
        reason: `Esta build de Geyser requiere protocolo ${reqProto}, superior al nucleo (${coreProto})${viaMaxProto ? ` y a ViaVersion (${viaMaxProto})` : ''}.`,
      });
    } else if (!viaCovers) {
      overall = worstStatus(overall, 'warning');
      checks.push({
        component: 'Protocolo',
        currentVersion: `proto ${coreProto}`,
        targetVersion: `proto ${reqProto}`,
        status: 'warning',
        reason: `El plugin solicita protocolo ${reqProto}, mayor al nucleo (${coreProto}).`,
      });
    }
  }

  // Check config schema downgrade/mismatch
  if (
    params.currentConfigVersion != null &&
    params.targetConfigVersion != null &&
    params.currentConfigVersion > params.targetConfigVersion
  ) {
    overall = worstStatus(overall, 'warning');
    checks.push({
      component: 'Configuracion del plugin',
      currentVersion: `config ${params.currentConfigVersion}`,
      targetVersion: `config ${params.targetConfigVersion}`,
      status: 'warning',
      reason: `Desface de config (${params.currentConfigVersion} > ${params.targetConfigVersion}): podria fallar al leer el config.yml existente.`,
    });
  }

  if (checks.length === 0) {
    checks.push({
      component: params.pluginName,
      currentVersion: params.currentPluginVersion,
      targetVersion: params.targetPluginVersion,
      status: 'compatible',
      reason: `Compatible con el nucleo ${params.coreVersion ?? 'actual'} y configuracion vigente.`,
    });
  }

  const summary =
    overall === 'blocked'
      ? `Actualizacion de ${params.pluginName} bloqueada preventivamente por incompatibilidad de protocolo/version.`
      : overall === 'warning'
        ? `Actualizacion de ${params.pluginName} con advertencias; revisa compatibilidad antes de aplicar.`
        : `${params.pluginName} ${params.targetPluginVersion} es compatible con el entorno actual.`;

  return {
    overall,
    canProceed: overall !== 'blocked',
    requiresOverride: overall === 'blocked',
    summary,
    checks,
  };
}

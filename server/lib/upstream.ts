import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config';
import { isAllowedUpstreamUrl } from './security';

export interface CoreBuildInfo {
  software: 'purpur' | 'paper';
  version: string;
  build: string;
  downloadUrl: string;
  sha256: string | null;
  releaseDate: string | null;
  channel: 'default' | 'experimental';
  fromCache: boolean;
  isFallback: boolean;
}

export interface CoreCatalogResult {
  software: 'purpur' | 'paper';
  versions: string[];
  selectedVersion: string;
  builds: CoreBuildInfo[];
  source: 'live' | 'cache' | 'fallback';
  warning?: string;
}

export interface PluginLatestInfo {
  pluginName: string;
  sourceType: 'geysermc' | 'hangar' | 'modrinth' | 'custom' | 'none';
  latestVersion: string | null;
  buildNumber: string | null;
  downloadUrl: string | null;
  sha256: string | null;
  requiresMcMin: string | null;
  requiresProtocol: number | null;
  supportedMaxMc: string | null;
  channel: string | null;
  releaseUrl: string | null;
  fromCache: boolean;
  isFallback: boolean;
  warning?: string;
}

interface CacheEntry<T> {
  expiresAt: number;
  data: T;
}

const memCache = new Map<string, CacheEntry<unknown>>();

function getCached<T>(key: string): T | null {
  const entry = memCache.get(key) as CacheEntry<T> | undefined;
  if (entry && entry.expiresAt > Date.now()) {
    return entry.data;
  }
  return null;
}

function setCached<T>(key: string, data: T): void {
  memCache.set(key, {
    expiresAt: Date.now() + config.upstream.cacheTtlMs,
    data,
  });
}

async function fetchJsonAllowlisted<T>(url: string): Promise<T> {
  if (!config.upstream.enabled) {
    throw new Error('Consultas upstream deshabilitadas (UPSTREAM_FETCH_ENABLED=false)');
  }
  if (!isAllowedUpstreamUrl(url, config.allowedUpstreamHosts)) {
    throw new Error(`URL upstream bloqueada por allowlist: ${url}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.upstream.timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'CraftOps-Panel/1.0 (Self-Hosted Minecraft Admin)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} desde ${new URL(url).hostname}`);
    }
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadFileAllowlisted(
  url: string,
  destPath: string,
  maxBytes = 350 * 1024 * 1024,
  options: { requireJarMagic?: boolean; minBytes?: number } = {},
): Promise<{ sizeBytes: number; contentType: string }> {
  if (!isAllowedUpstreamUrl(url, config.allowedUpstreamHosts)) {
    throw new Error(`URL de descarga bloqueada por allowlist: ${url}`);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(config.upstream.timeoutMs, 60_000));
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: { 'User-Agent': 'CraftOps-Panel/1.0 (Self-Hosted Minecraft Admin)' },
    });
    if (!res.ok) {
      throw new Error(`Descarga fallida (HTTP ${res.status}) desde ${new URL(url).hostname}`);
    }
    const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
    if (
      contentType.includes('text/html') ||
      contentType.includes('application/xhtml') ||
      contentType.includes('application/json') ||
      contentType.includes('text/plain')
    ) {
      throw new Error(
        `El servidor remoto devolvio una pagina/texto de error (${contentType}) en lugar de un archivo .jar binario.`,
      );
    }
    const contentLen = res.headers.get('content-length');
    if (contentLen && Number.parseInt(contentLen, 10) > maxBytes) {
      throw new Error(`El artefacto excede el tamano maximo permitido (${Math.round(maxBytes / 1024 / 1024)} MB)`);
    }
    const arrayBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrayBuf);
    if (buf.byteLength > maxBytes) {
      throw new Error('El artefacto descargado excede el tamano maximo permitido');
    }
    const minBytes = options.minBytes ?? (options.requireJarMagic ? 1024 : 1);
    if (buf.byteLength < minBytes) {
      throw new Error(
        `Archivo descargado demasiado pequeno (${buf.byteLength} bytes). Posible descarga truncada o respuesta vacia.`,
      );
    }
    const headAscii = buf.subarray(0, 64).toString('utf8').trimStart().toLowerCase();
    if (
      headAscii.startsWith('<!doctype') ||
      headAscii.startsWith('<html') ||
      headAscii.startsWith('<?xml') ||
      headAscii.startsWith('{"error')
    ) {
      throw new Error(
        'El archivo descargado contiene HTML/XML/JSON en vez de un archivo .jar valido (se aborto para no corromper el servidor).',
      );
    }
    if (options.requireJarMagic) {
      // ZIP/JAR magic bytes: PK\x03\x04
      if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
        throw new Error('El archivo descargado no tiene firma binaria ZIP/JAR (PK) valida.');
      }
    }
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, buf);
    return { sizeBytes: buf.byteLength, contentType };
  } finally {
    clearTimeout(timer);
  }
}

function fallbackCoreCatalog(software: 'purpur' | 'paper', requestedVersion?: string): CoreCatalogResult {
  const versions = ['26.2', '26.1', '1.21.8', '1.21.5', '1.21.4'];
  const selectedVersion = requestedVersion && versions.includes(requestedVersion)
    ? requestedVersion
    : requestedVersion || '26.2';

  const baseBuilds =
    software === 'purpur'
      ? [
          { build: '2635', sha256: null, releaseDate: '2026-12-18T02:10:00Z' },
          { build: '2632', sha256: null, releaseDate: '2026-12-10T04:00:00Z' },
          { build: '2628', sha256: null, releaseDate: '2026-12-01T01:45:00Z' },
        ]
      : [
          { build: '198', sha256: null, releaseDate: '2026-12-17T18:00:00Z' },
          { build: '194', sha256: null, releaseDate: '2026-12-08T12:20:00Z' },
          { build: '189', sha256: null, releaseDate: '2026-11-29T20:15:00Z' },
        ];

  return {
    software,
    versions,
    selectedVersion,
    builds: baseBuilds.map((b) => ({
      software,
      version: selectedVersion,
      build: b.build,
      downloadUrl:
        software === 'purpur'
          ? `${config.upstream.purpurApiBase}/purpur/${encodeURIComponent(selectedVersion)}/${b.build}/download`
          : `${config.upstream.paperApiBase}/projects/paper/versions/${encodeURIComponent(selectedVersion)}/builds/${b.build}/downloads/paper-${encodeURIComponent(selectedVersion)}-${b.build}.jar`,
      sha256: b.sha256,
      releaseDate: b.releaseDate,
      channel: 'default',
      fromCache: false,
      isFallback: true,
    })),
    source: 'fallback',
    warning: 'Mostrando catalogo de respaldo (API upstream inaccesible o en modo DRY_RUN).',
  };
}

export async function fetchCoreCatalog(
  software: 'purpur' | 'paper',
  requestedVersion?: string,
): Promise<CoreCatalogResult> {
  const cacheKey = `core:${software}:${requestedVersion ?? 'latest'}`;
  const cached = getCached<CoreCatalogResult>(cacheKey);
  if (cached) {
    return { ...cached, source: 'cache', builds: cached.builds.map((b) => ({ ...b, fromCache: true })) };
  }

  try {
    if (software === 'purpur') {
      const proj = await fetchJsonAllowlisted<{ versions: string[] }>(
        `${config.upstream.purpurApiBase}/purpur`,
      );
      const versions = [...(proj.versions ?? [])].reverse().slice(0, 15);
      const selectedVersion = requestedVersion && proj.versions.includes(requestedVersion)
        ? requestedVersion
        : versions[0] ?? '26.2';

      const verData = await fetchJsonAllowlisted<{ builds: { latest?: string; all?: string[] } }>(
        `${config.upstream.purpurApiBase}/purpur/${encodeURIComponent(selectedVersion)}`,
      );
      const buildIds = [...(verData.builds?.all ?? [])].reverse().slice(0, 12);
      const builds: CoreBuildInfo[] = buildIds.map((build) => ({
        software: 'purpur',
        version: selectedVersion,
        build,
        downloadUrl: `${config.upstream.purpurApiBase}/purpur/${encodeURIComponent(selectedVersion)}/${encodeURIComponent(build)}/download`,
        sha256: null,
        releaseDate: null,
        channel: 'default',
        fromCache: false,
        isFallback: false,
      }));

      const out: CoreCatalogResult = { software, versions, selectedVersion, builds, source: 'live' };
      setCached(cacheKey, out);
      return out;
    }

    // PaperMC v2 API
    const proj = await fetchJsonAllowlisted<{ versions: string[] }>(
      `${config.upstream.paperApiBase}/projects/paper`,
    );
    const versions = [...(proj.versions ?? [])].reverse().slice(0, 15);
    const selectedVersion = requestedVersion && proj.versions.includes(requestedVersion)
      ? requestedVersion
      : versions[0] ?? '26.2';

    const buildsData = await fetchJsonAllowlisted<{
      builds: Array<{
        build: number;
        time?: string;
        channel?: string;
        downloads?: { application?: { name?: string; sha256?: string } };
      }>;
    }>(`${config.upstream.paperApiBase}/projects/paper/versions/${encodeURIComponent(selectedVersion)}/builds`);

    const builds: CoreBuildInfo[] = [...(buildsData.builds ?? [])]
      .reverse()
      .slice(0, 12)
      .map((b) => {
        const appName = b.downloads?.application?.name ?? `paper-${selectedVersion}-${b.build}.jar`;
        return {
          software: 'paper',
          version: selectedVersion,
          build: String(b.build),
          downloadUrl: `${config.upstream.paperApiBase}/projects/paper/versions/${encodeURIComponent(selectedVersion)}/builds/${b.build}/downloads/${encodeURIComponent(appName)}`,
          sha256: b.downloads?.application?.sha256 ?? null,
          releaseDate: b.time ?? null,
          channel: b.channel === 'experimental' ? 'experimental' : 'default',
          fromCache: false,
          isFallback: false,
        };
      });

    const out: CoreCatalogResult = { software, versions, selectedVersion, builds, source: 'live' };
    setCached(cacheKey, out);
    return out;
  } catch (err) {
    const fb = fallbackCoreCatalog(software, requestedVersion);
    fb.warning = `${fb.warning} (${err instanceof Error ? err.message : 'error de red'})`;
    return fb;
  }
}

export async function checkPluginLatest(params: {
  pluginName: string;
  sourceType: 'geysermc' | 'hangar' | 'modrinth' | 'custom' | 'none';
  sourceProject: string | null;
}): Promise<PluginLatestInfo> {
  const lowName = params.pluginName.toLowerCase();
  const cacheKey = `plugin:${params.sourceType}:${params.sourceProject ?? params.pluginName}`;
  const cached = getCached<PluginLatestInfo>(cacheKey);
  if (cached) return { ...cached, fromCache: true };

  const fallback = (warn?: string): PluginLatestInfo => {
    if (lowName.includes('geyser')) {
      return {
        pluginName: params.pluginName,
        sourceType: 'geysermc',
        latestVersion: '2.12.2-SNAPSHOT',
        buildNumber: 'b892',
        downloadUrl: `${config.upstream.geyserApiBase}/projects/geyser/versions/latest/builds/latest/downloads/spigot`,
        sha256: null,
        requiresMcMin: '26.2',
        requiresProtocol: 776,
        supportedMaxMc: '26.2',
        channel: 'snapshot',
        releaseUrl: 'https://geysermc.org/download',
        fromCache: false,
        isFallback: true,
        warning: warn ?? 'Datos locales de referencia (upstream inaccesible).',
      };
    }
    if (lowName.includes('floodgate')) {
      return {
        pluginName: params.pluginName,
        sourceType: 'geysermc',
        latestVersion: '2.2.5-SNAPSHOT',
        buildNumber: 'b122',
        downloadUrl: `${config.upstream.geyserApiBase}/projects/floodgate/versions/latest/builds/latest/downloads/spigot`,
        sha256: null,
        requiresMcMin: null,
        requiresProtocol: null,
        supportedMaxMc: null,
        channel: 'snapshot',
        releaseUrl: 'https://geysermc.org/download',
        fromCache: false,
        isFallback: true,
        warning: warn ?? 'Datos locales de referencia (upstream inaccesible).',
      };
    }
    if (lowName.includes('viaversion')) {
      return {
        pluginName: params.pluginName,
        sourceType: 'hangar',
        latestVersion: '5.13.4-SNAPSHOT',
        buildNumber: null,
        downloadUrl: 'https://hangar.papermc.io/api/v1/projects/ViaVersion/versions/5.13.4/PAPER/download',
        sha256: null,
        requiresMcMin: null,
        requiresProtocol: null,
        supportedMaxMc: '26.2',
        channel: 'Snapshot',
        releaseUrl: 'https://hangar.papermc.io/ViaVersion/ViaVersion',
        fromCache: false,
        isFallback: true,
        warning: warn ?? 'Datos locales de referencia (upstream inaccesible).',
      };
    }
    return {
      pluginName: params.pluginName,
      sourceType: params.sourceType,
      latestVersion: null,
      buildNumber: null,
      downloadUrl: null,
      sha256: null,
      requiresMcMin: null,
      requiresProtocol: null,
      supportedMaxMc: null,
      channel: null,
      releaseUrl: null,
      fromCache: false,
      isFallback: true,
      warning: warn ?? 'Fuente upstream no configurada para este plugin.',
    };
  };

  if (params.sourceType === 'none' || !params.sourceProject) {
    return fallback('Sin fuente configurada. Puedes asignar Hangar o Modrinth desde el panel.');
  }

  try {
    if (params.sourceType === 'geysermc') {
      const proj = await fetchJsonAllowlisted<{ versions: string[] }>(
        `${config.upstream.geyserApiBase}/projects/${encodeURIComponent(params.sourceProject)}`,
      );
      const latestVer = proj.versions?.[proj.versions.length - 1];
      if (!latestVer) return fallback('No se encontraron versiones en GeyserMC API.');

      const verDetail = await fetchJsonAllowlisted<{
        builds: number[];
      }>(`${config.upstream.geyserApiBase}/projects/${encodeURIComponent(params.sourceProject)}/versions/${encodeURIComponent(latestVer)}`);
      const latestBuild = verDetail.builds?.[verDetail.builds.length - 1];
      if (!latestBuild) return fallback('No se encontraron builds en GeyserMC API.');

      const buildInfo = await fetchJsonAllowlisted<{
        build: number;
        channel?: string;
        downloads?: { spigot?: { name?: string; sha256?: string } };
      }>(
        `${config.upstream.geyserApiBase}/projects/${encodeURIComponent(params.sourceProject)}/versions/${encodeURIComponent(latestVer)}/builds/${latestBuild}`,
      );

      const info: PluginLatestInfo = {
        pluginName: params.pluginName,
        sourceType: 'geysermc',
        latestVersion: `${latestVer}-b${buildInfo.build}`,
        buildNumber: String(buildInfo.build),
        downloadUrl: `${config.upstream.geyserApiBase}/projects/${encodeURIComponent(params.sourceProject)}/versions/${encodeURIComponent(latestVer)}/builds/${buildInfo.build}/downloads/spigot`,
        sha256: buildInfo.downloads?.spigot?.sha256 ?? null,
        requiresMcMin: null,
        requiresProtocol: null,
        supportedMaxMc: null,
        channel: buildInfo.channel ?? 'default',
        releaseUrl: `https://geysermc.org/download`,
        fromCache: false,
        isFallback: false,
      };
      setCached(cacheKey, info);
      return info;
    }

    if (params.sourceType === 'hangar') {
      const data = await fetchJsonAllowlisted<{
        result: Array<{
          name: string;
          channel?: { name?: string };
          downloads?: {
            PAPER?: {
              downloadUrl?: string;
              fileInfo?: { sha256Hash?: string };
            };
          };
          platformDependencies?: { PAPER?: string[] };
        }>;
      }>(`${config.upstream.hangarApiBase}/projects/${encodeURIComponent(params.sourceProject)}/versions?limit=1`);
      const v = data.result?.[0];
      if (!v) return fallback('Sin versiones publicadas en Hangar.');
      const paperDeps = v.platformDependencies?.PAPER ?? [];
      const info: PluginLatestInfo = {
        pluginName: params.pluginName,
        sourceType: 'hangar',
        latestVersion: v.name,
        buildNumber: null,
        downloadUrl: v.downloads?.PAPER?.downloadUrl ?? null,
        sha256: v.downloads?.PAPER?.fileInfo?.sha256Hash ?? null,
        requiresMcMin: null,
        requiresProtocol: null,
        supportedMaxMc: paperDeps.length > 0 ? paperDeps[paperDeps.length - 1] : null,
        channel: v.channel?.name ?? 'Release',
        releaseUrl: `https://hangar.papermc.io/${params.sourceProject}`,
        fromCache: false,
        isFallback: false,
      };
      setCached(cacheKey, info);
      return info;
    }

    if (params.sourceType === 'modrinth') {
      const versions = await fetchJsonAllowlisted<
        Array<{
          version_number: string;
          version_type: string;
          game_versions: string[];
          files: Array<{ url: string; primary: boolean; hashes?: { sha256?: string } }>;
        }>
      >(`${config.upstream.modrinthApiBase}/project/${encodeURIComponent(params.sourceProject)}/version`);
      const v = versions?.[0];
      if (!v) return fallback('Sin versiones publicadas en Modrinth.');
      const primary = v.files.find((f) => f.primary) ?? v.files[0];
      const info: PluginLatestInfo = {
        pluginName: params.pluginName,
        sourceType: 'modrinth',
        latestVersion: v.version_number,
        buildNumber: null,
        downloadUrl: primary?.url ?? null,
        sha256: primary?.hashes?.sha256 ?? null,
        requiresMcMin: null,
        requiresProtocol: null,
        supportedMaxMc: v.game_versions?.length ? v.game_versions[v.game_versions.length - 1] : null,
        channel: v.version_type,
        releaseUrl: `https://modrinth.com/plugin/${params.sourceProject}`,
        fromCache: false,
        isFallback: false,
      };
      setCached(cacheKey, info);
      return info;
    }

    return fallback();
  } catch (err) {
    return fallback(`No se pudo consultar ${params.sourceType}: ${err instanceof Error ? err.message : 'error'}`);
  }
}

import fs from 'node:fs';
import zlib from 'node:zlib';
import { sha256Buffer } from './security';

export interface PluginDescriptor {
  name?: string;
  version?: string;
  main?: string;
  apiVersion?: string;
  description?: string;
  authors?: string[];
  website?: string;
  depend?: string[];
  softdepend?: string[];
  source: 'paper-plugin.yml' | 'plugin.yml' | 'bungee.yml' | 'velocity-plugin.json' | 'manifest';
}

export interface JarInspectionResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  sizeBytes: number;
  sha256: string;
  entryCount: number;
  hasManifest: boolean;
  hasClasses: boolean;
  isPaperOrPluginJar: boolean;
  descriptor: PluginDescriptor | null;
  manifest: Record<string, string>;
}

interface ZipEntry {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CDH_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

function findEocdOffset(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minOffset; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      return i;
    }
  }
  return -1;
}

function readCentralDirectory(buf: Buffer): { entries: ZipEntry[]; errors: string[] } {
  const errors: string[] = [];
  const entries: ZipEntry[] = [];
  const eocdOffset = findEocdOffset(buf);
  if (eocdOffset === -1) {
    return { entries, errors: ['Firma ZIP End-of-Central-Directory (EOCD) no encontrada'] };
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (cdOffset + cdSize > buf.length) {
    return { entries, errors: ['Central Directory corrupto o truncado'] };
  }

  let cursor = cdOffset;
  const maxEntries = Math.min(totalEntries, 150_000);
  for (let i = 0; i < maxEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== CDH_SIG) {
      errors.push(`Entrada corrupta en Central Directory (indice ${i})`);
      break;
    }
    const compressionMethod = buf.readUInt16LE(cursor + 10);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const fileNameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const nameEnd = nameStart + fileNameLen;
    if (nameEnd > buf.length) {
      errors.push('Nombre de entrada truncado en Central Directory');
      break;
    }
    const name = buf.subarray(nameStart, nameEnd).toString('utf8');

    // Security check: Zip Slip path traversal
    if (
      name.includes('\0') ||
      name.startsWith('/') ||
      name.startsWith('\\') ||
      /^[a-zA-Z]:/.test(name) ||
      name.replace(/\\/g, '/').split('/').includes('..')
    ) {
      errors.push(`Entrada insegura detectada en archivo ZIP (Zip Slip): ${name}`);
    }

    entries.push({
      name,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = nameEnd + extraLen + commentLen;
  }

  return { entries, errors };
}

function extractEntryBuffer(buf: Buffer, entry: ZipEntry, maxBytes = 1024 * 1024): Buffer | null {
  if (entry.uncompressedSize > maxBytes) return null;
  if (entry.localHeaderOffset + 30 > buf.length) return null;
  if (buf.readUInt32LE(entry.localHeaderOffset) !== LFH_SIG) return null;

  const fileNameLen = buf.readUInt16LE(entry.localHeaderOffset + 26);
  const extraLen = buf.readUInt16LE(entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + fileNameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > buf.length) return null;

  const compressed = buf.subarray(dataStart, dataEnd);
  if (entry.compressionMethod === 0) {
    return Buffer.from(compressed);
  }
  if (entry.compressionMethod === 8) {
    const out = zlib.inflateRawSync(compressed, { maxOutputLength: maxBytes });
    return out;
  }
  return null;
}

export function parseSimpleYaml(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const lines = text.split(/\r?\n/);
  let currentListKey: string | null = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Handle top-level list items
    if (trimmed.startsWith('- ') && currentListKey && /^\s+/.test(rawLine)) {
      const val = unquoteYaml(trimmed.slice(2).trim());
      const arr = Array.isArray(result[currentListKey]) ? (result[currentListKey] as unknown[]) : [];
      arr.push(val);
      result[currentListKey] = arr;
      continue;
    }

    // Only parse top-level keys (no leading indentation)
    if (/^\s/.test(rawLine)) continue;

    const colonIdx = rawLine.indexOf(':');
    if (colonIdx === -1) continue;
    const key = rawLine.slice(0, colonIdx).trim();
    let valueRaw = rawLine.slice(colonIdx + 1).trim();

    // Strip inline comment outside quotes
    if (!valueRaw.startsWith('"') && !valueRaw.startsWith("'")) {
      const hashIdx = valueRaw.indexOf(' #');
      if (hashIdx !== -1) valueRaw = valueRaw.slice(0, hashIdx).trim();
    }

    currentListKey = null;
    if (valueRaw === '') {
      currentListKey = key;
      result[key] = [];
      continue;
    }
    if (valueRaw.startsWith('[') && valueRaw.endsWith(']')) {
      const inner = valueRaw.slice(1, -1).trim();
      result[key] = inner
        ? inner.split(',').map((item) => unquoteYaml(item.trim())).filter(Boolean)
        : [];
      continue;
    }
    result[key] = unquoteYaml(valueRaw);
  }

  return result;
}

function unquoteYaml(value: string): string {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function parseManifest(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  let lastKey: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      lastKey = null;
      continue;
    }
    if (line.startsWith(' ') && lastKey) {
      out[lastKey] += line.slice(1);
      continue;
    }
    const idx = line.indexOf(':');
    if (idx !== -1) {
      const key = line.slice(0, idx).trim();
      out[key] = line.slice(idx + 1).trim();
      lastKey = key;
    }
  }
  return out;
}

function asStringArray(val: unknown): string[] | undefined {
  if (Array.isArray(val)) return val.map(String).filter(Boolean);
  if (typeof val === 'string' && val.trim()) return [val.trim()];
  return undefined;
}

export function inspectJarBuffer(
  buf: Buffer,
  options: { requirePluginDescriptor?: boolean; expectedSha256?: string; minBytes?: number } = {},
): JarInspectionResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const sha256 = sha256Buffer(buf);
  const sizeBytes = buf.length;
  const minBytes = options.minBytes ?? 22;

  if (sizeBytes < minBytes) {
    return {
      valid: false,
      errors: [`Archivo demasiado pequeno (${sizeBytes} bytes, minimo ${minBytes})`],
      warnings,
      sizeBytes,
      sha256,
      entryCount: 0,
      hasManifest: false,
      hasClasses: false,
      isPaperOrPluginJar: false,
      descriptor: null,
      manifest: {},
    };
  }

  if (options.expectedSha256) {
    if (sha256.toLowerCase() !== options.expectedSha256.trim().toLowerCase()) {
      errors.push(
        `SHA-256 no coincide (obtenido: ${sha256.slice(0, 16)}..., esperado: ${options.expectedSha256.slice(0, 16)}...)`,
      );
    }
  }

  // Check local header magic bytes (PK\x03\x04)
  if (buf.readUInt32LE(0) !== LFH_SIG) {
    errors.push('El archivo no tiene firma ZIP/JAR valida (PK header)');
    return {
      valid: false,
      errors,
      warnings,
      sizeBytes,
      sha256,
      entryCount: 0,
      hasManifest: false,
      hasClasses: false,
      isPaperOrPluginJar: false,
      descriptor: null,
      manifest: {},
    };
  }

  const { entries, errors: cdErrors } = readCentralDirectory(buf);
  errors.push(...cdErrors);

  const byName = new Map<string, ZipEntry>();
  let hasClasses = false;
  for (const e of entries) {
    byName.set(e.name, e);
    if (e.name.endsWith('.class')) hasClasses = true;
  }

  const manifestEntry = byName.get('META-INF/MANIFEST.MF');
  const hasManifest = Boolean(manifestEntry);
  let manifest: Record<string, string> = {};
  if (manifestEntry) {
    try {
      const mBuf = extractEntryBuffer(buf, manifestEntry);
      if (mBuf) manifest = parseManifest(mBuf.toString('utf8'));
    } catch {
      warnings.push('No se pudo descomprimir META-INF/MANIFEST.MF');
    }
  } else {
    warnings.push('El JAR no contiene META-INF/MANIFEST.MF');
  }

  let descriptor: PluginDescriptor | null = null;
  const descriptorOrder: Array<PluginDescriptor['source']> = [
    'paper-plugin.yml',
    'plugin.yml',
    'bungee.yml',
    'velocity-plugin.json',
  ];

  for (const fileName of descriptorOrder) {
    const entry = byName.get(fileName);
    if (!entry) continue;
    try {
      const contentBuf = extractEntryBuffer(buf, entry, 512 * 1024);
      if (!contentBuf) continue;
      const text = contentBuf.toString('utf8');
      if (fileName === 'velocity-plugin.json') {
        const parsed = JSON.parse(text) as Record<string, unknown>;
        descriptor = {
          name: typeof parsed.name === 'string' ? parsed.name : typeof parsed.id === 'string' ? parsed.id : undefined,
          version: typeof parsed.version === 'string' ? parsed.version : undefined,
          main: typeof parsed.main === 'string' ? parsed.main : undefined,
          description: typeof parsed.description === 'string' ? parsed.description : undefined,
          authors: asStringArray(parsed.authors),
          source: 'velocity-plugin.json',
        };
      } else {
        const parsed = parseSimpleYaml(text);
        descriptor = {
          name: typeof parsed.name === 'string' ? parsed.name : undefined,
          version: typeof parsed.version === 'string' ? parsed.version : undefined,
          main: typeof parsed.main === 'string' ? parsed.main : undefined,
          apiVersion: typeof parsed['api-version'] === 'string' ? parsed['api-version'] : undefined,
          description: typeof parsed.description === 'string' ? parsed.description : undefined,
          authors: asStringArray(parsed.authors ?? parsed.author),
          website: typeof parsed.website === 'string' ? parsed.website : undefined,
          depend: asStringArray(parsed.depend),
          softdepend: asStringArray(parsed.softdepend),
          source: fileName,
        };
      }
      break;
    } catch {
      warnings.push(`Error al parsear descriptor ${fileName}`);
    }
  }

  if (!descriptor && hasManifest && (manifest['Implementation-Title'] || manifest['Implementation-Version'])) {
    descriptor = {
      name: manifest['Implementation-Title'],
      version: manifest['Implementation-Version'],
      main: manifest['Main-Class'],
      source: 'manifest',
    };
  }

  if (!hasClasses && !byName.has('META-INF/versions.list') && !byName.has('META-INF/patches.list')) {
    warnings.push('No se detectaron archivos .class ni estructura Paperclip en el JAR');
  }

  if (options.requirePluginDescriptor && !descriptor?.name) {
    errors.push('El archivo no contiene plugin.yml ni paper-plugin.yml valido');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    sizeBytes,
    sha256,
    entryCount: entries.length,
    hasManifest,
    hasClasses,
    isPaperOrPluginJar: hasManifest || Boolean(descriptor) || byName.has('META-INF/versions.list'),
    descriptor,
    manifest,
  };
}

export function inspectJarFile(
  filePath: string,
  options: { requirePluginDescriptor?: boolean; expectedSha256?: string; minBytes?: number } = {},
): JarInspectionResult {
  const buf = fs.readFileSync(filePath);
  return inspectJarBuffer(buf, options);
}

/**
 * Pure-Node minimal CRC32 + ZIP builder (method 0 / stored) for tests and dry-run seeding.
 */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(entries: Record<string, string | Buffer>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(entries);

  for (const name of names) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawData = entries[name];
    const dataBuf = Buffer.isBuffer(rawData) ? rawData : Buffer.from(rawData, 'utf8');
    const crc = crc32(dataBuf);

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    localParts.push(lfh, dataBuf);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(CDH_SIG, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    cdParts.push(cdh);
    offset += lfh.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(names.length, 8);
  eocd.writeUInt16LE(names.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

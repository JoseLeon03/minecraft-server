import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import {
  assertAllowedSystemctlArgs,
  hashPassword,
  isAllowedUpstreamUrl,
  resolveSafeChild,
  safeExecFile,
  verifyPasswordScrypt,
} from '../server/lib/security';
import { buildZipBuffer, inspectJarBuffer } from '../server/lib/zipJar';

describe('security guards & zip/jar validator', () => {
  it('blocks path traversal and absolute paths in resolveSafeChild', () => {
    const base = path.join(os.tmpdir(), 'craftops-base');
    assert.throws(() => resolveSafeChild(base, '../secret.txt'));
    assert.throws(() => resolveSafeChild(base, 'sub/../../etc/passwd'));
    assert.throws(() => resolveSafeChild(base, '/etc/shadow'));
    assert.throws(() => resolveSafeChild(base, 'bad\0file.jar'));
    const ok = resolveSafeChild(base, 'backup-2026.tar.gz');
    assert.equal(ok, path.join(path.resolve(base), 'backup-2026.tar.gz'));
  });

  it('enforces command and systemctl argument allowlists', async () => {
    assert.doesNotThrow(() => assertAllowedSystemctlArgs(['restart', 'minecraft.service'], 'minecraft.service'));
    assert.throws(() => assertAllowedSystemctlArgs(['restart', 'ssh.service'], 'minecraft.service'));
    assert.throws(() => assertAllowedSystemctlArgs(['disable', 'minecraft.service'], 'minecraft.service'));
    assert.throws(() => assertAllowedSystemctlArgs(['start', '../evil.service'], 'minecraft.service'));
    await assert.rejects(() => safeExecFile('sh', ['-c', 'echo hi']));
    await assert.rejects(() => safeExecFile('rm', ['-rf', '/']));
  });

  it('allowlists only HTTPS upstream hosts without credentials', () => {
    const hosts = ['api.purpurmc.org', 'api.papermc.io', 'download.geysermc.org'];
    assert.equal(isAllowedUpstreamUrl('https://api.purpurmc.org/v2/purpur', hosts), true);
    assert.equal(isAllowedUpstreamUrl('http://api.purpurmc.org/v2/purpur', hosts), false);
    assert.equal(isAllowedUpstreamUrl('https://evil.example/purpur', hosts), false);
    assert.equal(isAllowedUpstreamUrl('https://user:pass@api.purpurmc.org/v2', hosts), false);
    assert.equal(isAllowedUpstreamUrl('https://127.0.0.1:8080/internal', hosts), false);
  });

  it('hashes and verifies passwords with scrypt + timingSafeEqual', () => {
    const stored = hashPassword('super-secreto-123');
    assert.ok(stored.startsWith('scrypt$'));
    assert.equal(verifyPasswordScrypt('super-secreto-123', stored), true);
    assert.equal(verifyPasswordScrypt('clave-incorrecta', stored), false);
  });

  it('validates real ZIP/JAR buffers and rejects Zip Slip / corrupt files / bad SHA-256', () => {
    const validJar = buildZipBuffer({
      'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n\r\n',
      'plugin.yml': 'name: Geyser-Spigot\nversion: 2.12.2-SNAPSHOT\napi-version: "1.21"\n',
      'org/geyser/Main.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
    });
    const ok = inspectJarBuffer(validJar, { requirePluginDescriptor: true });
    assert.equal(ok.valid, true);
    assert.equal(ok.descriptor?.name, 'Geyser-Spigot');
    assert.equal(ok.descriptor?.version, '2.12.2-SNAPSHOT');

    const badSha = inspectJarBuffer(validJar, { expectedSha256: '0'.repeat(64) });
    assert.equal(badSha.valid, false);

    const zipSlipJar = buildZipBuffer({
      '../evil.sh': 'echo pwned',
      'plugin.yml': 'name: Evil\nversion: 1.0\n',
    });
    const slipped = inspectJarBuffer(zipSlipJar, { requirePluginDescriptor: true });
    assert.equal(slipped.valid, false);
    assert.ok(slipped.errors.some((e) => e.includes('Zip Slip')));

    const notAZip = inspectJarBuffer(Buffer.from('this is plain text not a jar file'));
    assert.equal(notAZip.valid, false);
  });
});

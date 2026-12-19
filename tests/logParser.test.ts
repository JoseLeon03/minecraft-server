import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { analyzeLogs, parseLogLine } from '../server/lib/logParser';

describe('logParser', () => {
  it('parses standard Paper/Purpur line with tags and level', () => {
    const parsed = parseLogLine(
      '[03:12:14] [NetherNet-STUN/WARN]: [Geyser-Spigot] STUN reflexive endpoint mapped to 153.51.225.160:19352 (udp/19132)',
      0,
    );
    assert.equal(parsed.timestamp, '03:12:14');
    assert.equal(parsed.level, 'WARN');
    assert.equal(parsed.source, 'Geyser-Spigot');
    assert.ok(parsed.tags.includes('Geyser'));
    assert.ok(parsed.tags.includes('STUN'));
    assert.ok(parsed.tags.includes('NetherNet'));
  });

  it('detects core version, Done, plugin versions, version mismatch (26.2 vs 26.3), config mismatch (33 > 31), *.jar.failed and STUN mismatch', () => {
    const sample = [
      '[03:12:05] [Server thread/INFO]: This server is running Purpur version 26.2-2632-c9e1a4b (MC: 26.2)',
      '[03:12:06] [Server thread/INFO]: [ViaVersion] Loading ViaVersion v5.13.3-SNAPSHOT',
      '[03:12:07] [Server thread/INFO]: [floodgate] Loading floodgate v2.2.5-SNAPSHOT',
      '[03:12:07] [Server thread/INFO]: [Geyser-Spigot] Loading Geyser-Spigot v2.12.2-SNAPSHOT',
      '[03:12:08] [Server thread/ERROR]: [PluginLoader] Could not load Geyser-Spigot-old.jar.failed: Invalid zip header',
      '[03:12:13] [Server thread/WARN]: [Geyser-Spigot] Detected config version mismatch: config (33 > 31)',
      '[03:12:14] [Server thread/INFO]: [Geyser-Spigot] Starting Geyser with transport: nethernet',
      '[03:12:15] [Server thread/INFO]: [Geyser-Spigot] Started Geyser on 0.0.0.0:19132',
      '[03:12:16] [NetherNet-STUN/WARN]: [Geyser-Spigot] STUN reflexive endpoint mapped to 153.51.225.160:19352 (udp/19132)',
      '[03:12:18] [Server thread/WARN]: [ViaVersion] Version mismatch detected (26.2 vs 26.3)',
      '[03:12:22] [Server thread/INFO]: Done (21.482s)! For help, type "help"',
    ];

    const analysis = analyzeLogs(sample, {
      expectedBedrockPort: 19132,
      failedJarFilesOnDisk: ['BrokenPlugin.jar.failed'],
    });

    assert.equal(analysis.coreDisplay, 'Purpur 26.2-2632');
    assert.equal(analysis.coreVersion, '26.2');
    assert.equal(analysis.coreBuild, '2632');
    assert.equal(analysis.doneDetected, true);
    assert.equal(analysis.doneDurationSec, 21.482);
    assert.equal(analysis.geyserVersion, '2.12.2-SNAPSHOT');
    assert.equal(analysis.geyserTransport, 'nethernet');
    assert.equal(analysis.floodgateVersion, '2.2.5-SNAPSHOT');
    assert.equal(analysis.viaVersion, '5.13.3-SNAPSHOT');
    assert.equal(analysis.stunPublicIp, '153.51.225.160');
    assert.equal(analysis.stunObservedPort, 19352);

    const kinds = new Set(analysis.diagnostics.map((d) => d.kind));
    assert.ok(kinds.has('version-mismatch'), 'should detect 26.2 vs 26.3 mismatch');
    assert.ok(kinds.has('config-mismatch'), 'should detect config 33 > 31');
    assert.ok(kinds.has('jar-failed'), 'should detect *.jar.failed');
    assert.ok(kinds.has('stun-port-mismatch'), 'should detect STUN 19352 vs 19132');

    assert.ok(analysis.failedJarMentions.includes('Geyser-Spigot-old.jar.failed'));
    assert.ok(analysis.failedJarMentions.includes('BrokenPlugin.jar.failed'));
  });

  it('flags Geyser disabling during boot as critical plugin-disabled diagnostic', () => {
    const sample = [
      '[03:12:10] [Server thread/INFO]: [Geyser-Spigot] Enabling Geyser-Spigot v2.12.2-SNAPSHOT',
      '[03:12:11] [Server thread/ERROR]: [Geyser-Spigot] Incompatible server version',
      '[03:12:11] [Server thread/INFO]: Disabling Geyser-Spigot v2.12.2-SNAPSHOT',
    ];
    const analysis = analyzeLogs(sample);
    assert.ok(analysis.disabledPlugins.includes('Geyser-Spigot'));
    const diag = analysis.diagnostics.find((d) => d.kind === 'plugin-disabled');
    assert.ok(diag);
    assert.equal(diag.severity, 'critical');
  });

  it('ignores normal plugin disable during graceful server stop', () => {
    const sample = [
      '[04:00:00] [Server thread/INFO]: Stopping the server',
      '[04:00:01] [Server thread/INFO]: Disabling Geyser-Spigot v2.12.2-SNAPSHOT',
    ];
    const analysis = analyzeLogs(sample);
    assert.equal(analysis.disabledPlugins.length, 0);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateCoreCompatibility,
  evaluatePluginUpdateCompatibility,
} from '../server/lib/compatibility';

describe('compatibility engine', () => {
  it('blocks Geyser update requiring MC 26.3 when core is 26.2 and ViaVersion does not cover it', () => {
    const report = evaluatePluginUpdateCompatibility({
      pluginName: 'Geyser-Spigot',
      currentPluginVersion: '2.12.2-SNAPSHOT',
      targetPluginVersion: '2.13.0-SNAPSHOT',
      coreVersion: '26.2',
      viaVersion: '5.13.3-SNAPSHOT',
      viaSupportedMaxMc: '26.2',
      targetRequiresMcMin: '26.3',
      targetRequiresProtocol: 777,
    });
    assert.equal(report.overall, 'blocked');
    assert.equal(report.canProceed, false);
    assert.equal(report.requiresOverride, true);
  });

  it('warns (instead of hard block) when Geyser requires higher version but ViaVersion covers it', () => {
    const report = evaluatePluginUpdateCompatibility({
      pluginName: 'Geyser-Spigot',
      currentPluginVersion: '2.12.2-SNAPSHOT',
      targetPluginVersion: '2.13.0-SNAPSHOT',
      coreVersion: '26.2',
      viaVersion: '5.14.0-SNAPSHOT',
      viaSupportedMaxMc: '26.3',
      targetRequiresMcMin: '26.3',
      targetRequiresProtocol: 777,
    });
    assert.equal(report.overall, 'warning');
    assert.equal(report.canProceed, true);
  });

  it('allows compatible Geyser update on matching core version', () => {
    const report = evaluatePluginUpdateCompatibility({
      pluginName: 'Geyser-Spigot',
      currentPluginVersion: '2.12.1-SNAPSHOT',
      targetPluginVersion: '2.12.2-SNAPSHOT',
      coreVersion: '26.2',
      viaVersion: '5.13.3-SNAPSHOT',
      viaSupportedMaxMc: '26.2',
      targetRequiresMcMin: '26.2',
      targetRequiresProtocol: 776,
    });
    assert.equal(report.overall, 'compatible');
    assert.equal(report.canProceed, true);
  });

  it('warns on core software change and config downgrade (33 > 31)', () => {
    const report = evaluateCoreCompatibility({
      currentCoreSoftware: 'Purpur',
      currentCoreVersion: '26.2',
      targetCoreSoftware: 'paper',
      targetCoreVersion: '26.1',
      configVersionCurrent: 33,
      configVersionTarget: 31,
      plugins: [
        { name: 'Geyser-Spigot', version: '2.12.2-SNAPSHOT', enabled: true },
        { name: 'floodgate', version: '2.2.5-SNAPSHOT', enabled: true },
      ],
    });
    assert.equal(report.overall, 'warning');
    assert.ok(report.checks.some((c) => c.component === 'Configuracion'));
    assert.ok(report.checks.some((c) => c.component === 'Rama de mundo'));
    assert.ok(report.checks.some((c) => c.component === 'Nucleo'));
  });
});

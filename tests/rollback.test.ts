import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeAtomicCoreSwapWithRollback } from '../server/lib/coreManager';
import { cleanupFailedJars } from '../server/lib/pluginManager';
import { isWithinWindow } from '../server/lib/scheduler';

describe('atomic core swap & automatic rollback', () => {
  it('promotes paper-new.jar atomically, keeps paper.jar.bak, and cleans *.jar.failed on success', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftops-swap-ok-'));
    try {
      const pluginsDir = path.join(dir, 'plugins');
      const quarantineDir = path.join(dir, 'quarantine');
      fs.mkdirSync(pluginsDir);

      const coreJar = path.join(dir, 'paper.jar');
      const stagingJar = path.join(dir, 'paper-new.jar');
      const bakJar = path.join(dir, 'paper.jar.bak');
      fs.writeFileSync(coreJar, 'OLD_CORE_2632');
      fs.writeFileSync(stagingJar, 'NEW_CORE_2635');
      fs.writeFileSync(path.join(pluginsDir, 'orphan.jar.failed'), 'bad');

      const events: string[] = [];
      const res = await executeAtomicCoreSwapWithRollback({
        coreJarPath: coreJar,
        stagingJarPath: stagingJar,
        backupJarPath: bakJar,
        pluginsDir,
        stopService: async () => { events.push('stop'); },
        startService: async () => { events.push('start'); },
        waitForHealthyStartup: async () => ({ ok: true }),
        cleanupFailedOrphans: () => cleanupFailedJars('test', pluginsDir, quarantineDir).moved,
      });

      assert.equal(res.outcome, 'success');
      assert.equal(fs.readFileSync(coreJar, 'utf8'), 'NEW_CORE_2635');
      assert.equal(fs.readFileSync(bakJar, 'utf8'), 'OLD_CORE_2632');
      assert.equal(fs.existsSync(stagingJar), false);
      assert.deepEqual(events, ['stop', 'start']);
      assert.deepEqual(res.cleanedFailedJars, ['orphan.jar.failed']);
      assert.equal(fs.existsSync(path.join(pluginsDir, 'orphan.jar.failed')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rolls back automatically to paper.jar.bak when Geyser disables during startup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'craftops-swap-rb-'));
    try {
      const pluginsDir = path.join(dir, 'plugins');
      const quarantineDir = path.join(dir, 'quarantine');
      fs.mkdirSync(pluginsDir);

      const coreJar = path.join(dir, 'paper.jar');
      const stagingJar = path.join(dir, 'paper-new.jar');
      const bakJar = path.join(dir, 'paper.jar.bak');
      fs.writeFileSync(coreJar, 'OLD_GOOD_CORE');
      fs.writeFileSync(stagingJar, 'NEW_BROKEN_CORE');
      fs.writeFileSync(path.join(pluginsDir, 'Geyser-Spigot.jar.failed'), 'failed-artifact');

      const events: string[] = [];
      const res = await executeAtomicCoreSwapWithRollback({
        coreJarPath: coreJar,
        stagingJarPath: stagingJar,
        backupJarPath: bakJar,
        pluginsDir,
        stopService: async () => { events.push('stop'); },
        startService: async () => { events.push('start'); },
        waitForHealthyStartup: async () => ({
          ok: false,
          reason: 'Geyser-Spigot deshabilitado tras arranque',
          disabledCriticalPlugins: ['Geyser-Spigot'],
        }),
        cleanupFailedOrphans: () => cleanupFailedJars('test', pluginsDir, quarantineDir).moved,
      });

      assert.equal(res.outcome, 'rolled_back');
      assert.equal(fs.readFileSync(coreJar, 'utf8'), 'OLD_GOOD_CORE');
      assert.equal(fs.readFileSync(bakJar, 'utf8'), 'OLD_GOOD_CORE');
      assert.deepEqual(events, ['stop', 'start', 'stop', 'start']);
      assert.deepEqual(res.disabledCriticalPlugins, ['Geyser-Spigot']);
      assert.ok(res.cleanedFailedJars.includes('Geyser-Spigot.jar.failed'));
      assert.equal(fs.existsSync(path.join(pluginsDir, 'Geyser-Spigot.jar.failed')), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates overnight and standard scheduler windows properly', () => {
    const at0400Utc = new Date('2026-12-19T04:00:00Z');
    assert.equal(isWithinWindow('03:30', '05:00', [0, 1, 2, 3, 4, 5, 6], 'UTC', at0400Utc), true);
    assert.equal(isWithinWindow('05:30', '07:00', [0, 1, 2, 3, 4, 5, 6], 'UTC', at0400Utc), false);
    // Overnight window 23:00 - 05:00
    assert.equal(isWithinWindow('23:00', '05:00', [0, 1, 2, 3, 4, 5, 6], 'UTC', at0400Utc), true);
  });
});

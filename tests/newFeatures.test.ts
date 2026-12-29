import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureDryRunSandbox } from '../server/lib/dryRunSeed';
import { AppError, normalizeErrorPayload } from '../server/lib/errors';
import { applyUpdate, isNewerVersion, isUpdateInProgress } from '../server/lib/updatesManager';
import { parseServerProperties, updateServerPropertyText, validateSeed } from '../server/lib/worldManager';
import {
  buildPlayersFromData,
  detectPlayerPlatform,
  readJsonArraySafe,
  validatePlayerTarget,
} from '../server/lib/playersManager';

describe('standardized error alert payloads', () => {
  it('returns full human-readable AppError payload', () => {
    const err = new AppError({
      statusCode: 409,
      code: 'UPDATE_IN_PROGRESS',
      title: 'Ya hay una actualización en curso',
      message: 'Espera a que termine.',
      cause: 'Bloqueo activo.',
      nextStep: 'Reintenta en unos segundos.',
      details: 'lock=true',
    });
    const norm = normalizeErrorPayload(err);
    assert.equal(norm.statusCode, 409);
    assert.equal(norm.payload.ok, false);
    assert.equal(norm.payload.code, 'UPDATE_IN_PROGRESS');
    assert.ok(norm.payload.title.length > 0);
    assert.ok(norm.payload.cause.length > 0);
    assert.ok(norm.payload.nextStep.length > 0);
    assert.equal(norm.payload.details, 'lock=true');
  });

  it('normalizes generic permission errors into structured alerts', () => {
    const norm = normalizeErrorPayload(new Error('EACCES: permission denied, open /root/minecraft-server/paper.jar'));
    assert.equal(norm.payload.ok, false);
    assert.equal(norm.payload.code, 'PERMISSION_DENIED');
    assert.ok(norm.payload.nextStep.includes('/root/minecraft-server'));
  });
});

describe('version comparison & update lock release (try/finally)', () => {
  it('compares core and plugin versions accurately', () => {
    assert.equal(isNewerVersion('26.2-2632', '26.2-2635'), true);
    assert.equal(isNewerVersion('26.2-2632', '26.2-2632'), false);
    assert.equal(isNewerVersion('26.2-2635', '26.2-2632'), false);
    assert.equal(isNewerVersion('2.12.2-SNAPSHOT', '2.12.3-SNAPSHOT'), true);
    assert.equal(isNewerVersion('2.12.2-b890', '2.12.2-b895'), true);
    assert.equal(isNewerVersion('5.13.3-SNAPSHOT', '5.13.3-SNAPSHOT'), false);
    assert.equal(isNewerVersion('5.13.3-SNAPSHOT', null), false);
  });

  it('always releases isUpdating flag after download error (HTML page saved guard)', async () => {
    ensureDryRunSandbox();
    assert.equal(isUpdateInProgress(), false);

    await assert.rejects(
      () =>
        applyUpdate(
          {
            target: 'core',
            name: 'Purpur',
            version: '26.2-2635',
            confirm: true,
            actor: 'unit-test',
          },
          {
            isDryRun: true,
            downloadFn: async (_url, dest) => {
              // Simulate upstream returning an HTML error page instead of a JAR
              fs.writeFileSync(dest, '<!DOCTYPE html><html><body>502 Bad Gateway</body></html>');
              return { sizeBytes: 58 };
            },
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, 'INVALID_JAR_ARTIFACT');
        return true;
      },
    );

    assert.equal(isUpdateInProgress(), false, 'isUpdating MUST be false after failure');
  });

  it('releases isUpdating flag and rolls back when health check fails', async () => {
    ensureDryRunSandbox();
    let calls: string[] = [];
    await assert.rejects(
      () =>
        applyUpdate(
          {
            target: 'core',
            name: 'Purpur',
            version: '26.2-2635',
            confirm: true,
            actor: 'unit-test',
          },
          {
            isDryRun: true,
            stopServiceFn: async () => { calls.push('stop'); },
            startServiceFn: async () => { calls.push('start'); },
            verifyActiveFn: async () => ({ ok: false, reason: 'systemctl is-active devolvió failed' }),
          },
        ),
      (err: unknown) => {
        assert.ok(err instanceof AppError);
        assert.equal(err.code, 'POST_UPDATE_HEALTH_FAILED');
        return true;
      },
    );
    assert.equal(isUpdateInProgress(), false, 'isUpdating MUST be false after rollback');
    // Stop/Start for install + Stop/Start for rollback
    assert.deepEqual(calls, ['stop', 'start', 'stop', 'start']);
  });
});

describe('world seed validation & server.properties helper', () => {
  it('validates valid and invalid seeds', () => {
    assert.equal(validateSeed('').valid, true);
    assert.equal(validateSeed('-491827364512345').valid, true);
    assert.equal(validateSeed('mi-semilla-cool').valid, true);
    assert.equal(validateSeed('line1\nline2').valid, false);
    assert.equal(validateSeed('x'.repeat(129)).valid, false);
    assert.equal(validateSeed('9999999999999999999999999').valid, false);
  });

  it('updates level-seed without losing other server.properties keys', () => {
    const raw = 'server-port=25565\nlevel-seed=111\ndifficulty=hard\n';
    const next = updateServerPropertyText(raw, 'level-seed', '-222');
    const parsed = parseServerProperties(next);
    assert.equal(parsed['server-port'], '25565');
    assert.equal(parsed['level-seed'], '-222');
    assert.equal(parsed['difficulty'], 'hard');
  });
});

describe('players management (Java + Bedrock/Floodgate)', () => {
  it('validates Java and Floodgate Bedrock usernames safely', () => {
    assert.equal(validatePlayerTarget('SteveJava').valid, true);
    assert.equal(validatePlayerTarget('.JoseBedrock').valid, true);
    assert.equal(validatePlayerTarget('a').valid, false);
    assert.equal(validatePlayerTarget('bad;rm -rf /').valid, false);
    assert.equal(detectPlayerPlatform('.JoseBedrock'), 'Bedrock');
    assert.equal(detectPlayerPlatform('Other', '00000000-0000-0000-0009-01f8c4d2e101'), 'Bedrock');
    assert.equal(detectPlayerPlatform('SteveJava', '853c80ef-3c37-49fd-aa49-938b674adae6'), 'Java');
  });

  it('reads ops.json, whitelist.json, banned-players.json and combines them properly', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'craftops-players-'));
    try {
      fs.writeFileSync(
        path.join(tmp, 'ops.json'),
        JSON.stringify([{ uuid: '853c80ef-3c37-49fd-aa49-938b674adae6', name: 'SteveJava', level: 4 }]),
      );
      fs.writeFileSync(
        path.join(tmp, 'whitelist.json'),
        JSON.stringify([{ uuid: '00000000-0000-0000-0009-01f8c4d2e101', name: '.JoseBedrock' }]),
      );
      fs.writeFileSync(path.join(tmp, 'banned-players.json'), JSON.stringify([]));
      fs.writeFileSync(path.join(tmp, 'usercache.json'), JSON.stringify([]));

      const ops = readJsonArraySafe<{ uuid: string; name: string }>(path.join(tmp, 'ops.json'));
      const wl = readJsonArraySafe<{ uuid: string; name: string }>(path.join(tmp, 'whitelist.json'));
      const banned = readJsonArraySafe<{ uuid: string; name: string; reason?: string }>(
        path.join(tmp, 'banned-players.json'),
      );
      const players = buildPlayersFromData({
        ops,
        whitelist: wl,
        banned,
        usercache: [],
        recentLogNames: ['AlexMC'],
        onlineNames: ['SteveJava'],
      });

      const steve = players.find((p) => p.name === 'SteveJava');
      const jose = players.find((p) => p.name === '.JoseBedrock');
      assert.equal(steve?.isOp, true);
      assert.equal(steve?.online, true);
      assert.equal(steve?.platform, 'Java');
      assert.equal(jose?.isWhitelisted, true);
      assert.equal(jose?.platform, 'Bedrock');
      assert.equal(players.length, 3);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

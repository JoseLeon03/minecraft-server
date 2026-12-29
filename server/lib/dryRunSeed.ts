import fs from 'node:fs';
import path from 'node:path';
import { config, getLogFilePath, getPluginsDir, getPluginsDisabledDir } from '../config';
import { buildZipBuffer } from './zipJar';

export function ensureDryRunSandbox(): void {
  if (!config.dryRun || !config.dryRunUseSandbox || !config.dryRunSeed) return;

  const marker = path.join(config.serverDir, '.dry-run-seeded');
  if (fs.existsSync(marker)) return;

  fs.mkdirSync(config.serverDir, { recursive: true });
  fs.mkdirSync(config.backupsDir, { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'config'), { recursive: true });
  fs.mkdirSync(getPluginsDir(), { recursive: true });
  fs.mkdirSync(getPluginsDisabledDir(), { recursive: true });
  fs.mkdirSync(path.join(getPluginsDir(), 'Geyser-Spigot'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'world', 'region'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'world_nether', 'DIM-1'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'world_the_end', 'DIM1'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'DIM-1'), { recursive: true });
  fs.mkdirSync(path.join(config.serverDir, 'DIM1'), { recursive: true });
  fs.mkdirSync(config.quarantineDir, { recursive: true });

  // Core JARs (valid minimal ZIP/JAR structure with manifest)
  const coreJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': [
      'Manifest-Version: 1.0',
      'Main-Class: io.papermc.paperclip.Main',
      'Implementation-Title: Purpur',
      'Implementation-Version: 26.2-2632',
      '',
    ].join('\r\n'),
    'META-INF/versions.list': '26.2\tpurpur-26.2.jar\n',
    'io/papermc/paperclip/Main.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(config.serverDir, config.jarName), coreJar);

  const coreBakJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': [
      'Manifest-Version: 1.0',
      'Main-Class: io.papermc.paperclip.Main',
      'Implementation-Title: Purpur',
      'Implementation-Version: 26.2-2628',
      '',
    ].join('\r\n'),
    'META-INF/versions.list': '26.2\tpurpur-26.2.jar\n',
    'io/papermc/paperclip/Main.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(config.serverDir, config.jarBackupName), coreBakJar);

  // Key Cross-Play Plugins
  const geyserJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nImplementation-Title: Geyser-Spigot\r\nImplementation-Version: 2.12.2-SNAPSHOT\r\n\r\n',
    'plugin.yml': [
      'name: Geyser-Spigot',
      'version: 2.12.2-SNAPSHOT',
      'main: org.geysermc.geyser.platform.spigot.GeyserSpigotPlugin',
      'api-version: "1.21"',
      'softdepend: [floodgate, ViaVersion]',
      'website: https://geysermc.org',
      'description: Habilita cross-play Bedrock hacia servidores Java.',
    ].join('\n'),
    'org/geysermc/geyser/GeyserMain.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(getPluginsDir(), 'Geyser-Spigot.jar'), geyserJar);

  const floodgateJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nImplementation-Title: floodgate\r\nImplementation-Version: 2.2.5-SNAPSHOT\r\n\r\n',
    'plugin.yml': [
      'name: floodgate',
      'version: 2.2.5-SNAPSHOT',
      'main: org.geysermc.floodgate.SpigotPlugin',
      'api-version: "1.20"',
      'website: https://geysermc.org',
      'description: Permite acceso Bedrock sin cuenta Java.',
    ].join('\n'),
    'org/geysermc/floodgate/SpigotPlugin.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(getPluginsDir(), 'floodgate-spigot.jar'), floodgateJar);

  const viaJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\nImplementation-Title: ViaVersion\r\nImplementation-Version: 5.13.3-SNAPSHOT\r\n\r\n',
    'plugin.yml': [
      'name: ViaVersion',
      'version: 5.13.3-SNAPSHOT',
      'main: com.viaversion.viaversion.ViaVersionPlugin',
      'api-version: "1.13"',
      'website: https://viaversion.com',
      'description: Permite clientes de versiones distintas en Java.',
    ].join('\n'),
    'com/viaversion/viaversion/ViaVersionPlugin.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(getPluginsDir(), 'ViaVersion.jar'), viaJar);

  const disabledJar = buildZipBuffer({
    'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\r\n\r\n',
    'plugin.yml': [
      'name: SparkProfiler',
      'version: 1.10.119',
      'main: me.lucko.spark.bukkit.BukkitSparkPlugin',
      'api-version: "1.20"',
      'description: Profiler de rendimiento (deshabilitado en sandbox).',
    ].join('\n'),
    'me/lucko/spark/Main.class': Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x41]),
  });
  fs.writeFileSync(path.join(getPluginsDisabledDir(), 'spark.jar'), disabledJar);

  // Example *.jar.failed orphan so diagnostics clearly highlight it in dry-run
  fs.writeFileSync(
    path.join(getPluginsDir(), 'Geyser-Spigot-old.jar.failed'),
    Buffer.from('corrupt-download-stub'),
  );

  // Geyser config with transport: nethernet and config-version: 33 (simulated drift vs 31)
  fs.writeFileSync(
    path.join(getPluginsDir(), 'Geyser-Spigot', 'config.yml'),
    [
      'bedrock:',
      '  address: 0.0.0.0',
      `  port: ${config.endpoints.bedrockUdpPort}`,
      '  clone-remote-port: false',
      '  transport: nethernet',
      'remote:',
      '  address: auto',
      `  port: ${config.endpoints.javaPort}`,
      '  auth-type: floodgate',
      'config-version: 33',
      '',
    ].join('\n'),
    'utf8',
  );

  // Server properties & world placeholders
  fs.writeFileSync(
    path.join(config.serverDir, 'server.properties'),
    [
      'server-port=25565',
      'online-mode=true',
      'white-list=false',
      'max-players=20',
      'motd=CraftOps Cross-Play (Java + Bedrock)',
      'level-name=world',
      'level-seed=-491827364512345',
      'gamemode=survival',
      'difficulty=normal',
      'view-distance=10',
      'enable-rcon=false',
      'rcon.port=25575',
      'rcon.password=',
      '',
    ].join('\n'),
    'utf8',
  );

  // Sample players JSON files (Java + Bedrock/Floodgate)
  fs.writeFileSync(
    path.join(config.serverDir, 'ops.json'),
    JSON.stringify(
      [
        { uuid: '853c80ef-3c37-49fd-aa49-938b674adae6', name: 'SteveJava', level: 4, bypassesPlayerLimit: false },
        { uuid: '00000000-0000-0000-0009-01f8c4d2e101', name: '.JoseBedrock', level: 4, bypassesPlayerLimit: false },
      ],
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(config.serverDir, 'whitelist.json'),
    JSON.stringify(
      [
        { uuid: '853c80ef-3c37-49fd-aa49-938b674adae6', name: 'SteveJava' },
        { uuid: '00000000-0000-0000-0009-01f8c4d2e101', name: '.JoseBedrock' },
        { uuid: 'ec561538-f3fd-461d-aff5-086b22154bce', name: 'AlexMC' },
      ],
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(config.serverDir, 'banned-players.json'),
    JSON.stringify([], null, 2),
    'utf8',
  );
  fs.writeFileSync(
    path.join(config.serverDir, 'usercache.json'),
    JSON.stringify(
      [
        { name: 'SteveJava', uuid: '853c80ef-3c37-49fd-aa49-938b674adae6', expiresOn: '2027-01-19 12:00:00 +0000' },
        { name: '.JoseBedrock', uuid: '00000000-0000-0000-0009-01f8c4d2e101', expiresOn: '2027-01-18 22:30:00 +0000' },
        { name: 'AlexMC', uuid: 'ec561538-f3fd-461d-aff5-086b22154bce', expiresOn: '2027-01-15 18:10:00 +0000' },
      ],
      null,
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(path.join(config.serverDir, 'config', 'paper-global.yml'), 'proxies:\n  velocity:\n    enabled: false\n', 'utf8');
  fs.writeFileSync(path.join(config.serverDir, 'config', 'purpur.yml'), 'settings:\n  use-alternate-keepalive: true\n', 'utf8');
  fs.writeFileSync(path.join(config.serverDir, 'world', 'level.dat'), Buffer.from('dry-run-world-level-dat'));
  fs.writeFileSync(path.join(config.serverDir, 'world_nether', 'DIM-1', 'level.dat'), Buffer.from('nether-stub'));
  fs.writeFileSync(path.join(config.serverDir, 'world_the_end', 'DIM1', 'level.dat'), Buffer.from('end-stub'));
  fs.writeFileSync(path.join(config.serverDir, 'DIM-1', 'dim.stub'), Buffer.from('dim-1'));
  fs.writeFileSync(path.join(config.serverDir, 'DIM1', 'dim.stub'), Buffer.from('dim-1-end'));

  // Realistic latest.log reflecting exact environment endpoints & diagnostics
  const sampleLog = [
    '[03:12:01] [ServerMain/INFO]: Environment: Environment[sessionHost=https://sessionserver.mojang.com]',
    '[03:12:04] [Server thread/INFO]: Starting minecraft server version 26.2',
    '[03:12:05] [Server thread/INFO]: This server is running Purpur version 26.2-2632-c9e1a4b (MC: 26.2)',
    '[03:12:06] [Server thread/INFO]: [ViaVersion] Loading ViaVersion v5.13.3-SNAPSHOT',
    '[03:12:07] [Server thread/INFO]: [floodgate] Loading floodgate v2.2.5-SNAPSHOT',
    '[03:12:07] [Server thread/INFO]: [Geyser-Spigot] Loading Geyser-Spigot v2.12.2-SNAPSHOT',
    '[03:12:08] [Server thread/ERROR]: [PluginLoader] Could not load Geyser-Spigot-old.jar.failed: Invalid zip header',
    '[03:12:10] [Server thread/INFO]: [floodgate] Enabling floodgate v2.2.5-SNAPSHOT',
    '[03:12:11] [Server thread/INFO]: [ViaVersion] Enabling ViaVersion v5.13.3-SNAPSHOT',
    '[03:12:12] [Server thread/INFO]: [Geyser-Spigot] Enabling Geyser-Spigot v2.12.2-SNAPSHOT',
    '[03:12:13] [Server thread/WARN]: [Geyser-Spigot] Detected config version mismatch: config (33 > 31). Revisa plugins/Geyser-Spigot/config.yml.',
    '[03:12:14] [Server thread/INFO]: [Geyser-Spigot] Starting Geyser with transport: nethernet',
    `[03:12:15] [Server thread/INFO]: [Geyser-Spigot] Started Geyser on 0.0.0.0:${config.endpoints.bedrockUdpPort}`,
    `[03:12:16] [NetherNet-STUN/WARN]: [Geyser-Spigot] STUN reflexive endpoint mapped to ${config.endpoints.stunPublicIp}:${config.endpoints.stunObservedPort} (udp/${config.endpoints.bedrockUdpPort})`,
    `[03:12:17] [Server thread/INFO]: [playit.gg] Bedrock tunnel activo: ${config.endpoints.playitBedrockAddr} -> ${config.endpoints.playitUdpTarget}`,
    '[03:12:18] [Server thread/WARN]: [ViaVersion] Cliente Bedrock/Java reporto desface de version (26.2 vs 26.3). Considera revisar compatibilidad.',
    '[03:12:22] [Server thread/INFO]: Done (21.482s)! For help, type "help"',
    '[03:15:10] [Server thread/INFO]: SteveJava joined the game',
    '[03:20:44] [Server thread/INFO]: SteveJava left the game',
  ].join('\n') + '\n';

  fs.writeFileSync(getLogFilePath(), sampleLog, 'utf8');
  fs.writeFileSync(marker, new Date().toISOString(), 'utf8');
}

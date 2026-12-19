import net from 'node:net';

export interface McPingResult {
  online: boolean;
  playersOnline: number | null;
  playersMax: number | null;
  samplePlayers: string[];
  versionName: string | null;
  protocol: number | null;
  latencyMs: number | null;
  error?: string;
}

function encodeVarInt(value: number): Buffer {
  const bytes: number[] = [];
  let v = value;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function readVarInt(buf: Buffer, offset: number): { value: number; length: number } | null {
  let numRead = 0;
  let result = 0;
  let read = 0;
  do {
    if (offset + numRead >= buf.length) return null;
    read = buf[offset + numRead];
    result |= (read & 0x7f) << (7 * numRead);
    numRead += 1;
    if (numRead > 5) return null;
  } while ((read & 0x80) !== 0);
  return { value: result, length: numRead };
}

/**
 * Pure TCP Minecraft Server List Ping (SLP 1.7+).
 * Queries local Java port (127.0.0.1:25565) with strict timeout.
 */
export function pingMinecraftJava(
  host: string,
  port: number,
  timeoutMs = 2000,
): Promise<McPingResult> {
  return new Promise((resolve) => {
    const start = Date.now();
    const socket = net.createConnection({ host, port });
    let settled = false;
    let recv = Buffer.alloc(0);

    const finish = (res: McPingResult) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(res);
    };

    socket.setTimeout(timeoutMs);

    socket.on('timeout', () =>
      finish({
        online: false,
        playersOnline: null,
        playersMax: null,
        samplePlayers: [],
        versionName: null,
        protocol: null,
        latencyMs: null,
        error: 'timeout',
      }),
    );

    socket.on('error', (err) =>
      finish({
        online: false,
        playersOnline: null,
        playersMax: null,
        samplePlayers: [],
        versionName: null,
        protocol: null,
        latencyMs: null,
        error: err.message,
      }),
    );

    socket.on('connect', () => {
      const hostBuf = Buffer.from(host, 'utf8');
      const portBuf = Buffer.alloc(2);
      portBuf.writeUInt16BE(port, 0);

      const handshakePayload = Buffer.concat([
        encodeVarInt(0x00), // Packet ID: Handshake
        encodeVarInt(767),  // Protocol (generic modern)
        encodeVarInt(hostBuf.length),
        hostBuf,
        portBuf,
        encodeVarInt(0x01), // Next state: status
      ]);

      const handshakePacket = Buffer.concat([encodeVarInt(handshakePayload.length), handshakePayload]);
      const statusRequest = Buffer.concat([encodeVarInt(1), encodeVarInt(0x00)]);
      socket.write(handshakePacket);
      socket.write(statusRequest);
    });

    socket.on('data', (chunk) => {
      recv = Buffer.concat([recv, chunk]);
      const pktLen = readVarInt(recv, 0);
      if (!pktLen) return;
      if (recv.length < pktLen.length + pktLen.value) return;

      const pktId = readVarInt(recv, pktLen.length);
      if (!pktId || pktId.value !== 0x00) {
        finish({
          online: false,
          playersOnline: null,
          playersMax: null,
          samplePlayers: [],
          versionName: null,
          protocol: null,
          latencyMs: null,
          error: 'unexpected packet id',
        });
        return;
      }

      const strLenOffset = pktLen.length + pktId.length;
      const strLen = readVarInt(recv, strLenOffset);
      if (!strLen) return;
      const jsonStart = strLenOffset + strLen.length;
      const jsonEnd = jsonStart + strLen.value;
      if (recv.length < jsonEnd) return;

      try {
        const json = JSON.parse(recv.subarray(jsonStart, jsonEnd).toString('utf8')) as {
          version?: { name?: string; protocol?: number };
          players?: { online?: number; max?: number; sample?: Array<{ name?: string }> };
        };
        finish({
          online: true,
          playersOnline: json.players?.online ?? 0,
          playersMax: json.players?.max ?? null,
          samplePlayers: (json.players?.sample ?? [])
            .map((p) => p.name)
            .filter((n): n is string => Boolean(n)),
          versionName: json.version?.name ?? null,
          protocol: json.version?.protocol ?? null,
          latencyMs: Date.now() - start,
        });
      } catch (err) {
        finish({
          online: false,
          playersOnline: null,
          playersMax: null,
          samplePlayers: [],
          versionName: null,
          protocol: null,
          latencyMs: null,
          error: err instanceof Error ? err.message : 'invalid JSON response',
        });
      }
    });
  });
}

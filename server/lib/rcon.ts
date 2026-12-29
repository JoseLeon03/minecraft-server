import net from 'node:net';

export interface RconConfig {
  enabled: boolean;
  host: string;
  port: number;
  password: string;
}

const PACKET_TYPE_AUTH = 3;
const PACKET_TYPE_EXEC = 2;

function encodeRconPacket(id: number, type: number, body: string): Buffer {
  const bodyBuf = Buffer.from(body, 'utf8');
  const len = 4 + 4 + bodyBuf.length + 2;
  const buf = Buffer.alloc(4 + len);
  buf.writeInt32LE(len, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  buf.writeInt8(0, 12 + bodyBuf.length);
  buf.writeInt8(0, 13 + bodyBuf.length);
  return buf;
}

function tryDecodeRconPacket(buf: Buffer): { id: number; type: number; body: string; consumed: number } | null {
  if (buf.length < 14) return null;
  const len = buf.readInt32LE(0);
  if (len < 10 || buf.length < 4 + len) return null;
  const id = buf.readInt32LE(4);
  const type = buf.readInt32LE(8);
  const body = buf.subarray(12, 4 + len - 2).toString('utf8');
  return { id, type, body, consumed: 4 + len };
}

/**
 * Pure-Node TCP Minecraft RCON client (zero external deps, zero shell interpolation).
 */
export function sendRconCommand(
  cfg: RconConfig,
  command: string,
  timeoutMs = 4000,
): Promise<{ ok: boolean; response: string }> {
  if (!cfg.enabled) {
    return Promise.reject(new Error('RCON no esta habilitado en server.properties (enable-rcon=true).'));
  }
  if (!cfg.password) {
    return Promise.reject(new Error('rcon.password esta vacio en server.properties.'));
  }
  if (typeof command !== 'string' || /[\r\n\0]/.test(command)) {
    return Promise.reject(new Error('Comando RCON invalido (contiene caracteres de control).'));
  }

  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ host: cfg.host, port: cfg.port });
    let recv = Buffer.alloc(0);
    let phase: 'auth' | 'exec' = 'auth';
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    const succeed = (response: string) => {
      if (settled) return;
      settled = true;
      socket.end();
      socket.destroy();
      resolve({ ok: true, response });
    };

    socket.setTimeout(timeoutMs);
    socket.on('timeout', () => fail(new Error(`Timeout RCON tras ${timeoutMs}ms`)));
    socket.on('error', (err) => fail(new Error(`Error de conexion RCON: ${err.message}`)));

    socket.on('connect', () => {
      socket.write(encodeRconPacket(1, PACKET_TYPE_AUTH, cfg.password));
    });

    socket.on('data', (chunk) => {
      recv = Buffer.concat([recv, chunk]);
      while (true) {
        const pkt = tryDecodeRconPacket(recv);
        if (!pkt) break;
        recv = recv.subarray(pkt.consumed);

        if (phase === 'auth') {
          if (pkt.id === -1) {
            fail(new Error('Autenticacion RCON rechazada (rcon.password incorrecta).'));
            return;
          }
          if (pkt.id === 1) {
            phase = 'exec';
            socket.write(encodeRconPacket(2, PACKET_TYPE_EXEC, command));
          }
        } else if (phase === 'exec' && pkt.id === 2) {
          succeed(pkt.body.trim());
          return;
        }
      }
    });
  });
}

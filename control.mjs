// Loopback-only WebSocket control API used by the in-DSH settings panel.
// It binds 127.0.0.1, rejects foreign browser origins during the WebSocket
// handshake, never accepts or returns a token through GET, and is opt-out for
// minimal/test profiles.
import http from 'node:http';
import crypto from 'node:crypto';

const MAX_BODY = 64 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function originAllowed(origin) {
  if (!origin) return true; // Node clients do not send Origin
  try {
    const url = new URL(origin);
    // DSH Desktop serves its web UI from a custom Electron scheme (dsh-app://).
    if (url.protocol === 'app:' || url.protocol === 'dsh:' || url.protocol === 'dsh-app:') return true;
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const length = payload.length;
  let header;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  return Buffer.concat([header, payload]);
}

function sendJSON(socket, value) {
  if (socket.destroyed) return;
  try { socket.write(encodeFrame(0x1, Buffer.from(JSON.stringify(value), 'utf8'))); } catch { /* peer gone */ }
}

function rejectUpgrade(socket, status, text) {
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  } catch { /* peer gone */ }
}

export class ControlServer {
  constructor({ getStatus, verify, save, getCatalog = null, getLogs = null, clearLogs = null, port = 17891, logger = console }) {
    this.getStatus = getStatus;
    this.verify = verify;
    this.save = save;
    this.getCatalog = getCatalog;
    this.getLogs = getLogs;
    this.clearLogs = clearLogs;
    this.port = port;
    this.logger = logger;
    this.server = null;
    this.sockets = new Set();
  }

  async dispatch(socket, text) {
    let message;
    try {
      message = JSON.parse(text);
      if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('request must be a JSON object');
    } catch (error) {
      sendJSON(socket, { type: 'res', id: '', ok: false, error: { code: 'invalid_json', message: `invalid JSON: ${error.message}` } });
      return;
    }
    const id = typeof message.id === 'string' ? message.id : '';
    if (message.type !== 'req' || !id) {
      sendJSON(socket, { type: 'res', id, ok: false, error: { code: 'invalid_request', message: 'expected {type:"req", id, action, body}' } });
      return;
    }
    const body = message.body && typeof message.body === 'object' && !Array.isArray(message.body) ? message.body : {};
    try {
      let result;
      if (message.action === 'status') {
        result = await this.getStatus();
      } else if (message.action === 'verify') {
        result = { ok: true, ...await this.verify(body) };
      } else if (message.action === 'save') {
        result = { ok: true, ...await this.save(body) };
      } else if (message.action === 'catalog') {
        result = this.getCatalog ? await this.getCatalog(body) : { entries: [], plugins: [], credentials: {}, folders: [], watch: true };
      } else if (message.action === 'logs') {
        result = this.getLogs ? await this.getLogs(body) : { logs: [], total: 0, notices: [] };
      } else if (message.action === 'clear_logs') {
        result = this.clearLogs ? { ok: true, ...await this.clearLogs(body) } : { ok: true };
      } else {
        throw Object.assign(new Error('unknown control action'), { code: 'unknown_action' });
      }
      sendJSON(socket, { type: 'res', id, ok: true, result });
    } catch (error) {
      sendJSON(socket, {
        type: 'res', id, ok: false,
        error: { code: error?.code ?? 'control_error', message: error?.message ?? String(error) },
      });
    }
  }

  attachSocket(socket, head = Buffer.alloc(0)) {
    this.sockets.add(socket);
    let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    let fragments = [];
    let fragmentedOpcode = 0;
    let totalSize = 0;
    let closed = false;
    const close = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      try { socket.write(encodeFrame(0x8, Buffer.concat([Buffer.from([code >> 8, code & 0xff]), Buffer.from(reason)]))); } catch { /* ignore */ }
      socket.end();
      this.sockets.delete(socket);
    };

    const processBuffer = () => {
      while (!closed) {
        if (buffer.length < 2) return;
        const first = buffer[0];
        const second = buffer[1];
        const fin = (first & 0x80) !== 0;
        const opcode = first & 0x0f;
        const masked = (second & 0x80) !== 0;
        let length = second & 0x7f;
        let offset = 2;
        if (length === 126) {
          if (buffer.length < offset + 2) return;
          length = buffer.readUInt16BE(offset);
          offset += 2;
        } else if (length === 127) {
          if (buffer.length < offset + 8) return;
          const big = buffer.readBigUInt64BE(offset);
          if (big > BigInt(MAX_BODY + 4096)) { close(1009, 'message too large'); return; }
          length = Number(big);
          offset += 8;
        }
        if (length > MAX_BODY + 4096) { close(1009, 'message too large'); return; }
        let mask;
        if (masked) {
          if (buffer.length < offset + 4) return;
          mask = buffer.subarray(offset, offset + 4);
          offset += 4;
        }
        if (buffer.length < offset + length) return;
        const payload = Buffer.from(buffer.subarray(offset, offset + length));
        buffer = buffer.subarray(offset + length);
        if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];

        if (opcode === 0x8) { // close
          close(1000, '');
          return;
        }
        if (opcode === 0x9) { // ping
          try { socket.write(encodeFrame(0xA, payload)); } catch { /* ignore */ }
          continue;
        }
        if (opcode === 0xA) continue; // pong
        if (opcode === 0x1 || opcode === 0x2) {
          if (totalSize + payload.length > MAX_BODY) { close(1009, 'message too large'); return; }
          if (fin) {
            if (opcode === 0x1) void this.dispatch(socket, payload.toString('utf8'));
          } else {
            fragments = [payload];
            fragmentedOpcode = opcode;
            totalSize = payload.length;
          }
          continue;
        }
        if (opcode === 0x0) {
          if (!fragmentedOpcode) { close(1002, 'unexpected continuation'); return; }
          fragments.push(payload);
          totalSize += payload.length;
          if (totalSize > MAX_BODY) { close(1009, 'message too large'); return; }
          if (fin) {
            const full = Buffer.concat(fragments);
            fragments = [];
            totalSize = 0;
            if (fragmentedOpcode === 0x1) void this.dispatch(socket, full.toString('utf8'));
            fragmentedOpcode = 0;
          }
          continue;
        }
        close(1002, 'unsupported opcode');
      }
    };

    socket.on('data', chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      processBuffer();
    });
    socket.on('close', () => { closed = true; this.sockets.delete(socket); });
    socket.on('error', () => { closed = true; this.sockets.delete(socket); });
    processBuffer();
  }

  async start() {
    this.server = http.createServer((req, res) => {
      // The control channel is WebSocket-only now. Plain HTTP gets a clear hint.
      res.statusCode = 426;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Upgrade', 'websocket');
      res.end(JSON.stringify({ ok: false, error: { code: 'upgrade_required', message: 'this control endpoint only accepts WebSocket at /ws' } }));
    });
    this.server.on('upgrade', (req, socket, head) => {
      const pathname = (() => { try { return new URL(req.url, 'http://127.0.0.1').pathname; } catch { return ''; } })();
      if (pathname !== '/ws') { rejectUpgrade(socket, 404, 'Not Found'); return; }
      if (!originAllowed(req.headers.origin)) { rejectUpgrade(socket, 403, 'Forbidden'); return; }
      const key = req.headers['sec-websocket-key'];
      if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') { rejectUpgrade(socket, 400, 'Bad Request'); return; }
      const accept = crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
      socket.write([
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n'));
      this.attachSocket(socket, head);
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', resolve);
    });
    return this.port;
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) {
      try { socket.destroy(); } catch { /* ignore */ }
    }
    this.sockets.clear();
    await new Promise(resolve => server.close(resolve));
  }
}

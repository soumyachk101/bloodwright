import { createHash, randomBytes } from 'node:crypto';
import { createConnection } from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME = 128 * 1024 * 1024;
const MAX_WS_FRAGMENTS = 1024;
const MAX_HANDSHAKE_BYTES = 16_384;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function wsFrameSize(len) {
  return 6 + (len >= 126 ? (len <= 65535 ? 2 : 8) : 0) + len;
}

function writeWsFrame(out, offset, opcode, payloadBuf, mask, maskOffset) {
  const len = payloadBuf.length;
  out[offset] = 0x80 | opcode;
  let off = offset + 2;
  if (len < 126) {
    out[offset + 1] = 0x80 | len;
  } else if (len <= 65535) {
    out[offset + 1] = 0x80 | 126;
    out.writeUInt16BE(len, offset + 2);
    off = offset + 4;
  } else {
    out[offset + 1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), offset + 2);
    off = offset + 10;
  }
  const m0 = mask[maskOffset], m1 = mask[maskOffset + 1], m2 = mask[maskOffset + 2], m3 = mask[maskOffset + 3];
  out[off] = m0;
  out[off + 1] = m1;
  out[off + 2] = m2;
  out[off + 3] = m3;
  off += 4;
  let i = 0;
  for (; i + 3 < len; i += 4) {
    out[off + i] = payloadBuf[i] ^ m0;
    out[off + i + 1] = payloadBuf[i + 1] ^ m1;
    out[off + i + 2] = payloadBuf[i + 2] ^ m2;
    out[off + i + 3] = payloadBuf[i + 3] ^ m3;
  }
  for (; i < len; i++) out[off + i] = payloadBuf[i] ^ mask[maskOffset + (i & 3)];
  return off + len;
}

/** The frame a server sends: the same as a client's, without a mask. */
function encodeServerFrame(opcode, payload) {
  const { length } = payload;
  const header = Buffer.alloc(length < 126 ? 2 : length <= 65535 ? 4 : 10);
  header[0] = 0x80 | opcode;
  header[1] = length < 126 ? length : length <= 65535 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(length, 2);
  else if (header.length === 10) header.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([header, payload]);
}

export const webSocketAccept = key => createHash('sha1').update(key + WS_GUID).digest('base64');

function encodeWsFrame(opcode, payloadBuf) {
  const mask = randomBytes(4);
  const frame = Buffer.allocUnsafe(wsFrameSize(payloadBuf.length));
  writeWsFrame(frame, 0, opcode, payloadBuf, mask, 0);
  return frame;
}

function encodeWsTextBatch(payloads) {
  const count = payloads.length;
  const bufs = new Array(count);
  let totalSize = 0;
  for (let i = 0; i < count; i++) {
    const b = Buffer.from(payloads[i], 'utf8');
    bufs[i] = b;
    totalSize += wsFrameSize(b.length);
  }
  const masks = randomBytes(count * 4);
  const out = Buffer.allocUnsafe(totalSize);
  let offset = 0;
  for (let i = 0; i < count; i++) {
    offset = writeWsFrame(out, offset, 0x1, bufs[i], masks, i * 4);
  }
  return out;
}

export async function openRawWebSocketTransport(url, timeout, signal, headers = {}) {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const port = Number(url.port) || 80;
    // WHATWG URL keeps brackets on IPv6 hostnames (`[::1]`), which POSIX getaddrinfo rejects.
    const rawHost = url.hostname;
    const host = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;
    const path = (url.pathname || '/') + (url.search || '');
    const key = randomBytes(16).toString('base64');
    const expectedAccept = webSocketAccept(key);
    const socket = createConnection({ host, port });
    socket.setNoDelay(true);
    let handshakeBuf = Buffer.alloc(0);
    let settled = false;
    const timer = timeout ? setTimeout(() => fail('CDP WebSocket connection timed out'), timeout) : undefined;

    function cleanupHandshake() {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('data', onHandshakeData);
      socket.off('error', onError);
      socket.off('close', onEarlyClose);
      signal?.removeEventListener('abort', onAbort);
    }
    function destroyQuietly() {
      // Keep a no-op error listener so late ECONNRESET after destroy never crashes Node.
      socket.on('error', () => {});
      socket.destroy();
    }
    function fail(msg) {
      if (settled) return;
      settled = true;
      cleanupHandshake();
      destroyQuietly();
      reject(new Error(msg));
    }
    function onError() { fail('CDP WebSocket connection failed'); }
    function onEarlyClose() { fail('CDP WebSocket connection failed'); }
    function onAbort() {
      if (settled) return;
      settled = true;
      cleanupHandshake();
      destroyQuietly();
      reject(signal.reason);
    }
    function onConnect() {
      socket.write(
        `GET ${path} HTTP/1.1\r\n` +
        `Host: ${url.host}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        Object.entries(headers).map(([name, value]) => `${name}: ${value}\r\n`).join('') + '\r\n',
      );
    }
    function onHandshakeData(chunk) {
      handshakeBuf = handshakeBuf.length ? Buffer.concat([handshakeBuf, chunk]) : chunk;
      const sep = handshakeBuf.indexOf('\r\n\r\n');
      if ((sep === -1 && handshakeBuf.length > MAX_HANDSHAKE_BYTES) || sep > MAX_HANDSHAKE_BYTES) {
        fail('CDP WebSocket handshake too large');
        return;
      }
      if (sep === -1) return;
      const head = handshakeBuf.subarray(0, sep).toString('latin1');
      const leftover = Buffer.from(handshakeBuf.subarray(sep + 4));
      handshakeBuf = Buffer.alloc(0);
      const lines = head.split('\r\n');
      if (!/^HTTP\/1\.1 101(?: |$)/.test(lines[0] || '')) {
        fail('CDP WebSocket upgrade failed');
        return;
      }
      let upgradeOk = false;
      let connectionOk = false;
      let acceptCount = 0;
      let acceptOk = false;
      for (let i = 1; i < lines.length; i++) {
        const colon = lines[i].indexOf(':');
        if (colon === -1) continue;
        const name = lines[i].slice(0, colon).trim().toLowerCase();
        const val = lines[i].slice(colon + 1).trim();
        if (name === 'upgrade') {
          if (val.toLowerCase() === 'websocket') upgradeOk = true;
        } else if (name === 'connection') {
          const tokens = val.toLowerCase().split(',').map(t => t.trim());
          if (tokens.includes('upgrade')) connectionOk = true;
        } else if (name === 'sec-websocket-accept') {
          acceptCount++;
          if (val === expectedAccept) acceptOk = true;
        } else if ((name === 'sec-websocket-extensions' || name === 'sec-websocket-protocol') && val.length > 0) {
          fail('CDP WebSocket unexpected ' + name);
          return;
        }
      }
      if (!upgradeOk || !connectionOk || acceptCount !== 1 || !acceptOk) {
        fail('CDP WebSocket invalid handshake response');
        return;
      }
      settled = true;
      cleanupHandshake();
      // Attach transport listeners immediately before resolving so no error/close/data can escape before listen().
      resolve(rawSocketTransport(socket, leftover));
    }

    socket.on('connect', onConnect);
    socket.on('data', onHandshakeData);
    socket.on('error', onError);
    socket.on('close', onEarlyClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export const serverWebSocketTransport = (socket, head) => rawSocketTransport(socket, head, true);

function rawSocketTransport(socket, initialData, server = false) {
  const encodeFrame = server ? encodeServerFrame : encodeWsFrame;
  let closed = false;
  let chunks = initialData && initialData.length ? [initialData] : [];
  let headOffset = 0;
  let totalBytes = initialData ? initialData.length : 0;
  let fragChunks = [];
  let fragBytes = 0;
  let fragOpcode = 0;
  let handlers = null;
  let earlyTerminal = null; // { kind: 'error'|'close', reason: string }

  function releaseBuffers() {
    chunks = [];
    headOffset = 0;
    totalBytes = 0;
    fragChunks = [];
    fragBytes = 0;
    fragOpcode = 0;
  }

  function terminate(kind, reason, destroySocket = true) {
    if (closed) return;
    closed = true;
    releaseBuffers();
    if (destroySocket) socket.destroy();
    if (handlers) {
      const h = handlers;
      handlers = null;
      if (kind === 'error') h.error(reason);
      else h.close(reason);
    } else {
      earlyTerminal = { kind, reason };
    }
  }

  function peekByte(index) {
    let off = index + headOffset;
    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      if (off < c.length) return c[off];
      off -= c.length;
    }
    return 0;
  }

  function consumeBytes(n) {
    if (n === 0) return Buffer.alloc(0);
    const head = chunks[0];
    const headAvail = head.length - headOffset;
    if (headAvail >= n) {
      const out = (headOffset === 0 && head.length === n)
        ? head
        : head.subarray(headOffset, headOffset + n);
      headOffset += n;
      if (headOffset === head.length) {
        chunks.shift();
        headOffset = 0;
      }
      totalBytes -= n;
      return out;
    }
    const out = Buffer.allocUnsafe(n);
    let written = 0;
    while (written < n) {
      const cur = chunks[0];
      const avail = cur.length - headOffset;
      const need = n - written;
      if (avail <= need) {
        cur.copy(out, written, headOffset, cur.length);
        written += avail;
        chunks.shift();
        headOffset = 0;
      } else {
        cur.copy(out, written, headOffset, headOffset + need);
        headOffset += need;
        written += need;
      }
    }
    totalBytes -= n;
    return out;
  }

  function readHeaderInt(offset, byteLen) {
    const tmp = Buffer.allocUnsafe(byteLen);
    for (let i = 0; i < byteLen; i++) tmp[i] = peekByte(offset + i);
    return byteLen === 2 ? tmp.readUInt16BE(0) : tmp.readBigUInt64BE(0);
  }

  function decodeText(buf) {
    try {
      return utf8Decoder.decode(buf);
    } catch {
      terminate('error', 'CDP WebSocket invalid UTF-8');
      return null;
    }
  }

  function processFrames() {
    while (!closed && handlers) {
      if (totalBytes < 2) break;
      const b0 = peekByte(0);
      const b1 = peekByte(1);
      if ((b0 & 0x70) !== 0) {
        terminate('error', 'CDP WebSocket unexpected RSV bits');
        return;
      }
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (masked !== server) {
        terminate('error', server ? 'CDP WebSocket unmasked client frame' : 'CDP WebSocket masked server frame');
        return;
      }
      const isControl = (opcode & 0x8) !== 0;
      let payloadLen = b1 & 0x7f;
      if (isControl) {
        if (!fin || payloadLen > 125 || opcode > 0xA) {
          terminate('error', 'CDP WebSocket invalid control frame');
          return;
        }
      } else if (opcode > 0x2) {
        terminate('error', 'CDP WebSocket reserved opcode');
        return;
      }
      let headerLen = 2;
      if (payloadLen === 126) {
        if (totalBytes < 4) break;
        payloadLen = Number(readHeaderInt(2, 2));
        if (payloadLen < 126) {
          terminate('error', 'CDP WebSocket non-minimal length encoding');
          return;
        }
        headerLen = 4;
      } else if (payloadLen === 127) {
        if (totalBytes < 10) break;
        const big = readHeaderInt(2, 8);
        if (big <= 65535n) {
          terminate('error', 'CDP WebSocket non-minimal length encoding');
          return;
        }
        if (big > BigInt(MAX_WS_FRAME)) {
          terminate('error', 'CDP WebSocket frame too large');
          return;
        }
        payloadLen = Number(big);
        headerLen = 10;
      }
      if (payloadLen > MAX_WS_FRAME) {
        terminate('error', 'CDP WebSocket frame too large');
        return;
      }
      if (totalBytes < headerLen + (server ? 4 : 0) + payloadLen) break;
      consumeBytes(headerLen);
      const mask = server ? Buffer.from(consumeBytes(4)) : undefined;
      const payload = consumeBytes(payloadLen);
      if (mask) for (let i = 0; i < payloadLen; i++) payload[i] ^= mask[i & 3];

      if (opcode === 0x8) { // Close
        if (payload.length === 1) {
          terminate('error', 'CDP WebSocket invalid close frame');
          return;
        }
        if (payload.length >= 2) {
          const code = payload.readUInt16BE(0);
          const validCode = (code >= 1000 && code <= 1015 && code !== 1004 && code !== 1005 && code !== 1006)
            || (code >= 3000 && code <= 4999);
          if (!validCode) {
            terminate('error', 'CDP WebSocket invalid close status code');
            return;
          }
          if (payload.length > 2 && decodeText(payload.subarray(2)) === null) return;
        }
        if (!closed && socket.writable) {
          const closeFrame = encodeFrame(0x8, Buffer.alloc(0));
          const killTimer = setTimeout(() => socket.destroy(), 250);
          killTimer.unref();
          socket.end(closeFrame, () => { clearTimeout(killTimer); socket.destroy(); });
        }
        terminate('close', 'CDP WebSocket closed', false);
        return;
      }
      if (opcode === 0x9) { // Ping -> Pong
        if (!closed && socket.writable) socket.write(encodeFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue; // Pong

      if (opcode === 0x1 || opcode === 0x2) {
        if (fragOpcode !== 0) {
          terminate('error', 'CDP WebSocket unexpected data frame during fragmentation');
          return;
        }
        if (fin) {
          if (opcode === 0x1) {
            const str = decodeText(payload);
            if (str === null) return;
            handlers.message(str);
          } else {
            handlers.message(payload);
          }
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else if (opcode === 0x0) {
        if (fragOpcode === 0) {
          terminate('error', 'CDP WebSocket unexpected continuation frame');
          return;
        }
        if (fragChunks.length >= MAX_WS_FRAGMENTS) {
          terminate('error', 'CDP WebSocket too many fragments');
          return;
        }
        fragBytes += payload.length;
        if (fragBytes > MAX_WS_FRAME) {
          terminate('error', 'CDP WebSocket fragmented message too large');
          return;
        }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const op = fragOpcode;
          fragChunks = [];
          fragBytes = 0;
          fragOpcode = 0;
          if (op === 0x1) {
            const str = decodeText(full);
            if (str === null) return;
            handlers.message(str);
          } else {
            handlers.message(full);
          }
        }
      }
    }
  }

  // Attach socket listeners IMMEDIATELY so errors/closes before listen() never crash Node or vanish.
  socket.on('data', chunk => {
    if (closed || !chunk.length) return;
    chunks.push(chunk);
    totalBytes += chunk.length;
    if (handlers) processFrames();
  });
  socket.on('error', () => terminate('error', 'CDP WebSocket failed'));
  socket.on('close', () => terminate('close', 'CDP WebSocket closed', false));

  return {
    send(payload) {
      if (closed || !socket.writable) throw new Error('CDP WebSocket is closed');
      socket.write(encodeFrame(0x1, Buffer.from(payload, 'utf8')));
    },
    sendBatch(payloads) {
      if (!payloads.length) return;
      if (closed || !socket.writable) throw new Error('CDP WebSocket is closed');
      if (payloads.length === 1) {
        socket.write(encodeFrame(0x1, Buffer.from(payloads[0], 'utf8')));
        return;
      }
      socket.write(server ? Buffer.concat(payloads.map(payload => encodeFrame(0x1, Buffer.from(payload, 'utf8')))) : encodeWsTextBatch(payloads));
    },
    close() {
      if (closed) return;
      closed = true;
      handlers = null;
      releaseBuffers();
      socket.destroy();
    },
    isOpen: () => !closed && socket.writable && !socket.destroyed,
    listen(h) {
      if (closed) {
        const term = earlyTerminal ?? { kind: 'close', reason: 'CDP WebSocket closed' };
        earlyTerminal = null;
        queueMicrotask(() => {
          if (term.kind === 'error') h.error(term.reason);
          else h.close(term.reason);
        });
        return;
      }
      handlers = h;
      if (totalBytes > 0) processFrames();
    },
  };
}

export function webSocketTransport(socket) {
  return {
    send: payload => socket.send(payload),
    sendBatch: payloads => { for (const payload of payloads) socket.send(payload); },
    close: () => socket.close(),
    isOpen: () => socket.readyState === WebSocket.OPEN,
    listen({ message, error, close }) {
      socket.addEventListener('message', ({ data }) => message(data));
      socket.addEventListener('error', () => error('CDP WebSocket failed'));
      socket.addEventListener('close', () => close('CDP WebSocket closed'));
    },
  };
}

export function pipeTransport(pipeIn, pipeOut) {
  let fragments = [];
  let closed = false;
  return {
    send: payload => pipeIn.write(payload + '\0'),
    sendBatch: payloads => {
      if (!payloads.length) return;
      pipeIn.write(payloads.join('\0') + '\0');
    },
    close() {
      closed = true;
      fragments = [];
      pipeIn.destroy();
      pipeOut.destroy();
    },
    isOpen: () => !closed && pipeIn.writable && pipeOut.readable,
    listen({ message, error, close }) {
      pipeOut.on('data', (chunk) => {
        let start = 0;
        while (!closed && start < chunk.length) {
          const end = chunk.indexOf(0, start);
          if (end === -1) {
            fragments.push(chunk.subarray(start));
            return;
          }
          const frame = chunk.subarray(start, end);
          const payload = fragments.length ? Buffer.concat([...fragments, frame]) : frame;
          fragments = [];
          message(payload.toString('utf8'));
          start = end + 1;
        }
      });
      for (const stream of [pipeIn, pipeOut]) {
        stream.on('error', () => error('CDP pipe failed'));
        stream.on('close', () => close('CDP pipe closed'));
      }
      pipeOut.on('end', () => close('CDP pipe closed'));
    },
  };
}

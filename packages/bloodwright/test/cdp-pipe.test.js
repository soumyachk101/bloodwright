import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { openRawWebSocketTransport, pipeTransport } from '../cdp-transport.js';
import { CDPClient } from '../direct.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

async function startRawWsServer(t, onUpgrade) {
  const server = createServer(socket => {
    let buf = Buffer.alloc(0);
    const onData = chunk => {
      buf = Buffer.concat([buf, chunk]);
      const sep = buf.indexOf('\r\n\r\n');
      if (sep === -1) return;
      socket.off('data', onData);
      const head = buf.subarray(0, sep).toString('latin1');
      const leftover = buf.subarray(sep + 4);
      const match = /^Sec-WebSocket-Key:\s*(\S+)/im.exec(head);
      const accept = createHash('sha1').update(match[1] + WS_GUID).digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      onUpgrade(socket, leftover);
    };
    socket.on('data', onData);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return new URL(`ws://127.0.0.1:${server.address().port}/devtools/browser/test`);
}

function serverTextFrame(text) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeClientFrames(buf) {
  const frames = [];
  let off = 0;
  while (off + 2 <= buf.length) {
    const b1 = buf[off + 1];
    assert.ok((b1 & 0x80) !== 0, 'client frames must be masked');
    let len = b1 & 0x7f;
    let hlen = 2;
    if (len === 126) { len = buf.readUInt16BE(off + 2); hlen = 4; }
    else if (len === 127) { len = Number(buf.readBigUInt64BE(off + 2)); hlen = 10; }
    if (off + hlen + 4 + len > buf.length) break;
    const mask = buf.subarray(off + hlen, off + hlen + 4);
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) out[i] = buf[off + hlen + 4 + i] ^ mask[i & 3];
    frames.push(out.toString('utf8'));
    off += hlen + 4 + len;
  }
  return { frames, consumed: off };
}

function fixture(t) {
  const input = new PassThrough();
  const output = new PassThrough();
  const client = new CDPClient(pipeTransport(input, output), 0);
  t.after(() => client.close());
  return { client, input, output };
}

test('frames outgoing CDP commands and reads split and coalesced pipe messages', async (t) => {
  const { client, input, output } = fixture(t);
  const events = [];
  client.on('event', event => events.push(event));
  let written;
  input.on('data', chunk => { written = chunk.toString(); });
  const command = client.send('Runtime.evaluate', { expression: '1' }, 'session');
  assert.equal(written, '{"id":1,"method":"Runtime.evaluate","params":{"expression":"1"},"sessionId":"session"}\0');
  const response = Buffer.from('{"id":1,"result":{"value":"🩸"}}\0');
  const split = response.indexOf(Buffer.from('🩸'));
  output.write(response.subarray(0, split + 1));
  output.write(response.subarray(split + 1, split + 2));
  assert.deepEqual(events, []);
  output.write(Buffer.concat([response.subarray(split + 2),
    Buffer.from('{"method":"first"}\0{"method":"second"}\0{"method":"th')]));
  assert.deepEqual(await command, { value: '🩸' });
  assert.deepEqual(events, [{ method: 'first' }, { method: 'second' }]);
  output.write(Buffer.from('ird"}\0'));
  assert.deepEqual(events.at(-1), { method: 'third' });
});

test('invalid or empty CDP pipe frames reject pending commands and stop processing the chunk', async (t) => {
  for (const frame of ['', '{']) {
    const { client, output } = fixture(t);
    const reject = assert.rejects(client.send('Browser.getVersion'), /Invalid CDP message/);
    client.on('event', () => assert.fail('processed a message after disconnect'));
    output.write(Buffer.from(frame + '\0{"method":"unexpected"}\0'));
    await reject;
    await assert.rejects(client.send('Browser.getVersion'), /closed/);
  }
});

test('pipe EOF, stream errors, and explicit close reject pending commands and disconnect once', async (t) => {
  for (const [action, reason] of [
    [({ output }) => output.end(Buffer.from('{"id":1')), /CDP pipe closed/],
    [({ input }) => input.destroy(new Error('write failed')), /CDP pipe failed/],
    [({ client }) => client.close(), /CDP client is closed/],
  ]) {
    const pipes = fixture(t);
    const { client, input, output } = pipes;
    let disconnects = 0;
    client.on('disconnect', () => { disconnects++; });
    const reject = assert.rejects(client.send('Browser.getVersion'), reason);
    await action(pipes);
    await reject;
    await client.close();
    assert.equal(disconnects, 1);
    assert.ok(input.destroyed);
    assert.ok(output.destroyed);
  }
});

test('sendBatch coalesces multiple CDP commands into one pipe write and supports settled mode', async (t) => {
  const { client, input, output } = fixture(t);
  const chunks = [];
  input.on('data', chunk => chunks.push(chunk.toString()));
  const pending = client.sendBatch([
    ['Page.enable', {}, 's1'],
    ['Runtime.enable', {}, 's1'],
    ['Target.setAutoAttach', { autoAttach: true }, 's1'],
  ], { settled: true });
  assert.equal(chunks.length, 1);
  assert.equal(
    chunks[0],
    '{"id":1,"method":"Page.enable","params":{},"sessionId":"s1"}\0'
      + '{"id":2,"method":"Runtime.enable","params":{},"sessionId":"s1"}\0'
      + '{"id":3,"method":"Target.setAutoAttach","params":{"autoAttach":true},"sessionId":"s1"}\0',
  );
  output.write(Buffer.from(
    '{"id":1,"result":{}}\0'
      + '{"id":2,"result":{"ok":true}}\0'
      + '{"id":3,"error":{"code":-32601,"message":"not supported"}}\0',
  ));
  const results = await pending;
  assert.equal(results[0].status, 'fulfilled');
  assert.deepEqual(results[1], { status: 'fulfilled', value: { ok: true } });
  assert.equal(results[2].status, 'rejected');
  assert.equal(results[2].reason.code, -32601);
});

test('raw ws:// sendBatch coalesces multiple CDP commands into one socket write and supports settled mode', async (t) => {
  const chunks = [];
  let recv = Buffer.alloc(0);
  const url = await startRawWsServer(t, (socket, leftover) => {
    const handle = chunk => {
      if (!chunk.length) return;
      chunks.push(chunk);
      recv = Buffer.concat([recv, chunk]);
      const { frames, consumed } = decodeClientFrames(recv);
      if (frames.length === 3) {
        recv = recv.subarray(consumed);
        assert.deepEqual(frames.map(f => JSON.parse(f)), [
          { id: 1, method: 'Page.enable', params: {}, sessionId: 's1' },
          { id: 2, method: 'Runtime.enable', params: {}, sessionId: 's1' },
          { id: 3, method: 'Target.setAutoAttach', params: { autoAttach: true }, sessionId: 's1' },
        ]);
        socket.write(Buffer.concat([
          serverTextFrame('{"id":1,"result":{}}'),
          serverTextFrame('{"id":2,"result":{"ok":true}}'),
          serverTextFrame('{"id":3,"error":{"code":-32601,"message":"not supported"}}'),
        ]));
      }
    };
    socket.on('data', handle);
    handle(leftover);
  });
  const transport = await openRawWebSocketTransport(url, 5000);
  const client = new CDPClient(transport, 5000);
  t.after(() => client.close());
  const results = await client.sendBatch([
    ['Page.enable', {}, 's1'],
    ['Runtime.enable', {}, 's1'],
    ['Target.setAutoAttach', { autoAttach: true }, 's1'],
  ], { settled: true });
  assert.equal(chunks.length, 1);
  assert.equal(results[0].status, 'fulfilled');
  assert.deepEqual(results[1], { status: 'fulfilled', value: { ok: true } });
  assert.equal(results[2].status, 'rejected');
  assert.equal(results[2].reason.code, -32601);
});

test('raw ws:// parser rejects non-minimal lengths, excessive fragment counts, and invalid close frames', async (t) => {
  const nonMinimal126 = Buffer.concat([Buffer.from([0x81, 126, 0x00, 0x05]), Buffer.from('hello')]);
  const nonMinimal127 = Buffer.concat([
    Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 0, 0x00, 0xc8]),
    Buffer.alloc(200, 0x61),
  ]);
  const closeOneByte = Buffer.from([0x88, 0x01, 0x03]);
  const closeReservedCode = Buffer.from([0x88, 0x02, 0x03, 0xed]); // 1005
  const closeBadUtf8 = Buffer.from([0x88, 0x04, 0x03, 0xe8, 0xff, 0xfe]); // 1000 + invalid UTF-8
  const tooManyFragments = Buffer.concat([
    Buffer.from([0x01, 0x01, 0x7b]), // non-FIN text fragment
    ...Array.from({ length: 1025 }, () => Buffer.from([0x00, 0x01, 0x20])), // 1025 continuations
  ]);

  for (const [label, frame, expected] of [
    ['non-minimal 16-bit length', nonMinimal126, /non-minimal length encoding/],
    ['non-minimal 64-bit length', nonMinimal127, /non-minimal length encoding/],
    ['1-byte close payload', closeOneByte, /invalid close frame/],
    ['reserved close code 1005', closeReservedCode, /invalid close status code/],
    ['invalid UTF-8 close reason', closeBadUtf8, /invalid UTF-8/],
    ['excess fragment count', tooManyFragments, /too many fragments/],
  ]) {
    const url = await startRawWsServer(t, (socket, leftover) => {
      if (leftover.length) socket.write(frame);
      else socket.once('data', () => socket.write(frame));
    });
    const transport = await openRawWebSocketTransport(url, 5000);
    const client = new CDPClient(transport, 5000);
    try {
      const pending = client.send('Browser.getVersion');
      await assert.rejects(pending, expected, label);
    } finally {
      await client.close();
    }
  }
});

test('rejects the commands that a closed page did not answer, and keeps those of other sessions', async () => {
  let receive;
  const client = new CDPClient({
    listen: ({ message }) => { receive = value => message(JSON.stringify(value)); },
    send() {}, sendBatch() {}, isOpen: () => true, close() {},
  }, 5000);
  const closed = /Target page, context or browser has been closed/;
  const single = assert.rejects(client.send('Runtime.evaluate', {}, 'page'), closed);
  const batch = assert.rejects(client.sendBatch([['Input.a', {}, 'page'], ['Input.b', {}, 'page']]), closed);
  const other = client.send('Runtime.evaluate', {}, 'other');
  receive({ method: 'Target.detachedFromTarget', params: { sessionId: 'page' } });
  await Promise.all([single, batch]);
  receive({ id: 4, result: { ok: true } });
  assert.deepEqual(await other, { ok: true });
});

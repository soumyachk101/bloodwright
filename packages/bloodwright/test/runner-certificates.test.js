import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { test } from 'node:test';
import { certificateProxy } from '../runner-certificates.js';

test('the certificate tunnel drops its upstream socket when the browser leaves while it connects', { timeout: 5_000 }, async t => {
  const proxy = createServer().listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  const tunnel = await certificateProxy({ contexts: new Map(), proxy: { server: 'http://127.0.0.1:' + proxy.address().port } });
  let upstream;
  t.after(() => {
    upstream?.destroy();
    tunnel.close();
    proxy.close();
  });
  const browser = connect(Number(new URL(tunnel.params.proxyServer).port), '127.0.0.1');
  browser.write(Buffer.from([5, 1, 0]));
  await once(browser, 'data');
  browser.write(Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 80]));
  [, upstream] = await once(proxy, 'connect');
  browser.resetAndDestroy();
  await once(browser, 'close');
  await new Promise(setImmediate);
  upstream.write('HTTP/1.1 200 OK\r\n\r\n');
  upstream.on('error', () => {}).resume();
  await once(upstream, 'end');
});

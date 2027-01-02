import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect, promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { expect, request as api, test as base } from '@playwright/test';

const close = server => { server.close(); server.closeAllConnections(); };
const test = base.extend({
  server: async ({}, use) => {
    const resets = { count: 0 };
    const server = createServer(async (request, response) => {
      const url = new URL(request.url, 'http://localhost');
      let body = '';
      for await (const chunk of request) body += chunk;
      const redirect = (status, location) => response.writeHead(status, { location }).end();
      if (url.pathname === '/echo') return response.end(JSON.stringify({ method: request.method, url: request.url, headers: request.headers, body }));
      if (url.pathname === '/cookies') return response.writeHead(200, { 'set-cookie': ['s=1', 't=2; Path=/deep', 'gone=1; Max-Age=0'] }).end('set');
      if (url.pathname === '/fail') return response.writeHead(404).end('no such thing');
      if (url.pathname === '/away') return redirect(302, url.searchParams.get('to'));
      if (url.pathname === '/post') return redirect(303, '/echo');
      if (url.pathname === '/cut') return response.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('a text that is cut').subarray(0, -8));
      if (url.pathname === '/empty') return response.writeHead(200, { 'content-encoding': 'gzip' }).end();
      if (url.pathname === '/corrupt') return response.writeHead(200, { 'content-encoding': 'gzip' }).end('not gzip');
      if (url.pathname === '/reset') { resets.count++; return request.socket.destroy(); }
      if (url.pathname !== '/hang') response.end('ok');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await use({ url: 'http://localhost:' + server.address().port, resets });
    close(server);
  },
  secure: async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'api-request-'));
    const [key, cert] = ['key.pem', 'cert.pem'].map(name => join(directory, name));
    await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=parity', '-keyout', key, '-out', cert]);
    const server = createSecureServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => response.end('secure'));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await use('https://localhost:' + server.address().port);
    close(server);
  },
  client: async ({}, use) => {
    const client = await api.newContext();
    await use(client);
    await client.dispose();
  },
});
const failure = promise => promise.then(() => 'no error', error => error);

test('repeats a request of the page', async ({ page, client, server }) => {
  await page.goto(server.url + '/start');
  const [sent] = await Promise.all([
    page.waitForEvent('request'),
    page.evaluate(() => fetch('/echo?x=1', { method: 'POST', body: 'from page', headers: { 'X-Page': 'yes' } }).then(response => response.text())),
  ]);
  const same = await (await client.fetch(sent)).json();
  expect([same.method, same.url, same.body, same.headers['x-page']]).toEqual(['POST', '/echo?x=1', 'from page', 'yes']);
  const changed = await (await client.fetch(sent, { method: 'PUT', headers: { 'x-new': '1' }, data: 'other' })).json();
  expect([changed.method, changed.body, changed.headers['x-page'], changed.headers['x-new']]).toEqual(['PUT', 'other', undefined, '1']);
});

test('keeps cookies of its own', async ({ client, server }) => {
  await client.get(server.url + '/cookies');
  expect(await client.cookies()).toEqual([
    { name: 's', value: '1', domain: 'localhost', path: '/', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
    { name: 't', value: '2', domain: 'localhost', path: '/deep', expires: -1, httpOnly: false, secure: false, sameSite: 'Lax' },
  ]);
  expect((await client.cookies(server.url + '/')).map(({ name }) => name)).toEqual(['s']);
  expect((await client.cookies([server.url + '/deep/er', 'http://other.test'])).map(({ name }) => name)).toEqual(['s', 't']);
  await client.addCookies([{ name: 'u', value: '3', url: server.url }, { name: 's', value: 'new', domain: 'localhost', path: '/' }]);
  expect((await (await client.get(server.url + '/echo')).json()).headers.cookie.split('; ').sort()).toEqual(['s=new', 'u=3']);
  expect((await client.storageState()).cookies).toHaveLength(3);
  await client.clearCookies({ name: /^u/ });
  await client.clearCookies({ path: '/deep' });
  expect((await client.cookies()).map(({ name }) => name)).toEqual(['s']);
  await client.clearCookies();
  expect(await client.cookies()).toEqual([]);
  expect((await failure(client.addCookies([{ name: 'bad', value: '1' }]))).message).toContain('Cookie should have a url or a domain/path pair');
});

test('shares the cookies and the browser user agent of a context', async ({ context, page, server }) => {
  await page.goto(server.url + '/start');
  await context.request.addCookies([{ name: 'a', value: '1', url: server.url }]);
  expect(await page.evaluate(() => document.cookie)).toBe('a=1');
  expect((await page.request.cookies()).map(({ name }) => name)).toEqual(['a']);
  const { headers } = await (await page.request.get(server.url + '/echo')).json();
  expect([headers.cookie, headers['user-agent']]).toEqual(['a=1', await page.evaluate(() => navigator.userAgent)]);
  await context.request.clearCookies({ name: 'a' });
  expect(await context.cookies()).toEqual([]);
});

test('signal and timeout end a request', async ({ client, server }) => {
  const controller = new AbortController();
  const pending = failure(client.get(server.url + '/hang', { signal: controller.signal }));
  controller.abort();
  expect((await pending).name).toBe('AbortError');
  expect((await failure(client.get(server.url + '/echo', { signal: controller.signal }))).name).toBe('AbortError');
  const late = await failure(client.get(server.url + '/hang', { timeout: 50 }));
  expect(late.name).toBe('TimeoutError');
  expect(late.message).toContain('Timeout 50ms exceeded');
});

test('address, timing and disposal', async ({ client, server }) => {
  const response = await client.get(server.url + '/echo');
  expect(await response.serverAddr()).toEqual({ ipAddress: '127.0.0.1', port: Number(new URL(server.url).port) });
  expect(await response.securityDetails()).toBe(null);
  const timing = response.timing();
  expect(Object.keys(timing).sort()).toEqual(['connectEnd', 'connectStart', 'domainLookupEnd', 'domainLookupStart', 'requestStart', 'responseEnd', 'responseStart', 'secureConnectionStart', 'startTime']);
  expect(Math.abs(timing.startTime - Date.now())).toBeLessThan(5_000);
  expect(timing.secureConnectionStart).toBe(-1);
  expect(timing.connectEnd).toBeGreaterThanOrEqual(timing.connectStart);
  expect(timing.responseStart).toBeGreaterThanOrEqual(timing.requestStart);
  expect(timing.responseEnd).toBeGreaterThanOrEqual(timing.responseStart);
  const reused = (await client.get(server.url + '/echo')).timing();
  expect([reused.domainLookupStart, reused.connectStart, reused.connectEnd]).toEqual([-1, -1, -1]);
  expect(reused.requestStart).toBeGreaterThanOrEqual(0);
  expect(inspect(response)).toMatch(/^APIResponse: 200 OK\n  Date: /);
  await response[Symbol.asyncDispose]();
  expect((await failure(response.body())).message).toContain('Response has been disposed');
  const other = await api.newContext();
  await other[Symbol.asyncDispose]();
  expect(await failure(other.get(server.url + '/echo'))).toBeInstanceOf(Error);
});

test('certificate details of new and resumed connections', async ({ secure, server }) => {
  const client = await api.newContext({ ignoreHTTPSErrors: true });
  const details = [];
  for (let i = 0; i < 2; i++) details.push(await (await client.get(secure)).securityDetails());
  expect(details[0]).toEqual({ protocol: 'TLSv1.3', subjectName: 'parity', issuer: 'parity', validFrom: expect.any(Number), validTo: expect.any(Number) });
  expect(details[0].validTo - details[0].validFrom).toBe(2 * 86_400);
  expect(details[1]).toEqual(details[0]);
  expect((await client.get(secure)).timing().startTime).toBeGreaterThan(0);
  await client.dispose();
});

test('encodes bodies and parameters', async ({ client, server }) => {
  const echo = async options => (await client.post(server.url + '/echo?a=1', options)).json();
  const json = { 'content-type': 'application/json' };
  expect((await echo({ data: 'plain', headers: json })).body).toBe('"plain"');
  expect((await echo({ data: '{"b":2}', headers: json })).body).toBe('{"b":2}');
  expect((await echo({ data: 5 })).body).toBe('5');
  const form = new FormData();
  form.append('k', 'v 1');
  form.append('k', 'v 2');
  expect((await echo({ form })).body).toBe('k=v+1&k=v+2');
  expect((await echo({ params: '?q=%20x' })).url).toBe('/echo?a=1&q=%20x');
  expect((await echo({ params: new URLSearchParams([['q', '1'], ['q', '2']]) })).url).toBe('/echo?a=1&q=1&q=2');
  const file = join(await mkdtemp(join(tmpdir(), 'api-request-')), 'up.json');
  await writeFile(file, '{"file":1}');
  const { body } = await echo({ multipart: { upload: createReadStream(file), n: 1 } });
  expect(body).toContain('name="upload"; filename="up.json"');
  expect(body).toMatch(/content-type: application\/json/i);
  expect(body).toContain('{"file":1}');
});

test('redirects, retries, failures and cut bodies', async ({ client, server }) => {
  const posted = await (await client.post(server.url + '/post', { data: { a: 1 } })).json();
  expect([posted.method, posted.body, posted.headers['content-type']]).toEqual(['GET', '', undefined]);
  const other = server.url.replace('localhost', '127.0.0.1');
  const away = await (await client.get(server.url + '/away?to=' + other + '/echo', { headers: { authorization: 'secret', cookie: 'c=1', host: 'fake.test' } })).json();
  expect([away.headers.authorization, away.headers.cookie, away.headers.host]).toEqual([undefined, undefined, new URL(other).host]);
  const near = await (await client.get(server.url + '/away?to=/echo', { headers: { authorization: 'secret', cookie: 'c=1' } })).json();
  expect([near.headers.authorization, near.headers.cookie]).toEqual(['secret', undefined]);
  const missing = (await failure(client.get(server.url + '/fail', { failOnStatusCode: true }))).message;
  expect(missing).toContain('404 Not Found\nResponse text:\nno such thing');
  expect((await failure(client.get(server.url + '/reset', { maxRetries: 1 }))).message).toContain('Failed after 2 attempt(s)');
  expect(server.resets.count).toBe(2);
  expect(await (await client.get(server.url + '/cut')).text()).toBe('a text that is cut');
  expect(await (await client.get(server.url + '/empty')).text()).toBe('');
  expect((await failure(client.get(server.url + '/corrupt'))).message).toContain("failed to decompress 'gzip' encoding");
});

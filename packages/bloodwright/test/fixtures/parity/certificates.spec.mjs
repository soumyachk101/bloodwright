import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { createSecureServer } from 'node:http2';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request } from '@playwright/test';
import { test } from './server.mjs';

const directory = mkdtempSync(join(tmpdir(), 'parity-certificates-'));
const file = name => join(directory, name);
const openssl = (...args) => execFileSync('openssl', args, { stdio: 'pipe' });
for (const name of ['server', 'client']) {
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=' + name, '-keyout', file(name + '.key'), '-out', file(name + '.pem'));
}
openssl('pkcs12', '-export', '-inkey', file('client.key'), '-in', file('client.pem'), '-passout', 'pass:secret', '-out', file('client.pfx'));

const options = { key: readFileSync(file('server.key')), cert: readFileSync(file('server.pem')), ca: readFileSync(file('client.pem')),
  requestCert: true, rejectUnauthorized: false };
const start = create => new Promise(resolve => {
  const server = create(options, (request, response) => {
    const socket = request.stream?.session?.socket ?? request.socket;
    response.writeHead(200, { 'content-type': 'text/html' });
    response.end('<title>' + (socket.getPeerCertificate().subject?.CN ?? 'nobody') + ' ' + request.httpVersion + '</title>');
  });
  server.listen(0, '127.0.0.1', () => { server.unref(); resolve('https://127.0.0.1:' + server.address().port); });
});
const [http1, http2] = await Promise.all([start(createServer), start(createSecureServer)]);
const pem = origin => ({ origin, certPath: file('client.pem'), keyPath: file('client.key') });
const pfx = origin => ({ origin, pfx: readFileSync(file('client.pfx')), passphrase: 'secret' });

test.describe('clientCertificates', () => {
  // Playwright reads a bare array of two objects as [value, fixture options].
  test.use({ ignoreHTTPSErrors: true, clientCertificates: [[pem(http1), pfx(http2)], { option: true }] });
  test('are presented to their origin', async ({ page, context, request, url }) => {
    await page.goto(http1);
    assert.equal(await page.title(), 'client 1.1');
    await page.goto(http2);
    assert.equal(await page.title(), 'client 2.0');
    const [popup] = await Promise.all([page.waitForEvent('popup'), page.evaluate(href => { window.open(href); }, http1)]);
    await popup.waitForURL(/^https:/);
    assert.equal(await popup.title(), 'client 1.1');
    await popup.close();
    await page.goto(url + '/a');
    assert.match(await (await context.request.get(http1)).text(), /client/);
    assert.match(await (await request.get(http1)).text(), /client/);
  });
});

test('other origins get no certificate, and server errors are shown', async ({ browser }) => {
  const context = await browser.newContext({ clientCertificates: [pem('https://example.test')], ignoreHTTPSErrors: true });
  const page = await context.newPage();
  await page.goto(http1);
  assert.equal(await page.title(), 'nobody 1.1');
  await context.close();
  const strict = await browser.newContext({ clientCertificates: [pem(http1)] });
  const refused = await strict.newPage();
  for (const origin of [http1, http2]) {
    // Playwright crashes when the browser cancels an HTTP/2 request here. Frames request no favicon, so nothing is left to cancel.
    const [response] = await Promise.all([refused.waitForResponse(origin + '/'), refused.setContent('<iframe src="' + origin + '"></iframe>')]);
    assert.equal(response.status(), 503);
    assert.match(await response.text(), /Playwright client-certificate error: self-signed certificate/);
  }
  await strict.close();
});

test('a context left open does not keep the run alive', async ({ browser }) => {
  const context = await browser.newContext({ clientCertificates: [pem(http1)], ignoreHTTPSErrors: true });
  await (await context.newPage()).goto(http1);
});

test('bad entries are rejected', async ({ browser }) => {
  await assert.rejects(browser.newContext({ clientCertificates: [{ origin: http1, certPath: file('client.pem') }] }), /cert is specified without key/);
  await assert.rejects(browser.newContext({ clientCertificates: [{ origin: http1 }] }), /None of cert, key, passphrase or pfx/);
  const api = await request.newContext({ ignoreHTTPSErrors: true, clientCertificates: [pem(http1)] });
  assert.match(await (await api.get(http1)).text(), /client/);
  await api.dispose();
});

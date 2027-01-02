import { expect, test } from '@playwright/test';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createServer } from 'node:http';

let origin, server;
test.beforeAll(async () => {
  server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end('<title>keys</title>'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://localhost:' + server.address().port;
});
test.afterAll(() => server.close());

const base64 = value => Buffer.from(value, 'base64url');
const signIn = (page, allow = []) => page.evaluate(async allow => {
  const encode = buffer => btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), letter => letter.charCodeAt(0));
  try {
    const { id, response } = await navigator.credentials.get({ publicKey: {
      challenge: new Uint8Array([1, 2, 3]), rpId: 'localhost', allowCredentials: allow.map(id => ({ type: 'public-key', id: decode(id) })),
    } });
    return { id, ...Object.fromEntries(['clientDataJSON', 'authenticatorData', 'signature', 'userHandle'].map(key => [key, encode(response[key])])) };
  } catch (error) { return error.name; }
}, allow);
const register = (page, { residentKey, exclude = [] } = {}) => page.evaluate(async ({ residentKey, exclude }) => {
  const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), letter => letter.charCodeAt(0));
  try {
    const credential = await navigator.credentials.create({ publicKey: {
      challenge: new Uint8Array([1]), rp: { name: 'x', id: 'localhost' }, user: { id: new Uint8Array([9]), name: 'n', displayName: 'n' },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }], authenticatorSelection: { residentKey },
      excludeCredentials: exclude.map(id => ({ type: 'public-key', id: decode(id) })),
    } });
    return { id: credential.id, type: credential.type, size: credential.response.attestationObject.byteLength };
  } catch (error) { return error.name; }
}, { residentKey, exclude });

test('signs in with a created credential', async ({ page, context }) => {
  await page.goto(origin);
  await context.credentials.install();
  await context.credentials.install();
  expect(await signIn(page)).toBe('NotAllowedError');
  const created = await context.credentials.create('localhost', { signCount: 4 });
  expect(Object.keys(created).sort()).toEqual(['id', 'privateKey', 'publicKey', 'rpId', 'signCount', 'userHandle']);
  const assertion = await signIn(page);
  expect([assertion.id, assertion.userHandle]).toEqual([created.id, created.userHandle]);
  const client = base64(assertion.clientDataJSON);
  expect(JSON.parse(client)).toEqual({ type: 'webauthn.get', challenge: 'AQID', origin, crossOrigin: false });
  const key = createPublicKey({ key: base64(created.publicKey), format: 'der', type: 'spki' });
  const signed = Buffer.concat([base64(assertion.authenticatorData), createHash('sha256').update(client).digest()]);
  expect(verify('sha256', signed, key, base64(assertion.signature))).toBe(true);
  expect((await context.credentials.get({ id: created.id }))[0].signCount).toBe(5);
  await page.reload();
  expect((await signIn(page, [created.id])).id).toBe(created.id);
  await context.credentials.delete(created.id);
  expect(await context.credentials.get()).toEqual([]);
  expect(await signIn(page)).toBe('NotAllowedError');
});

test('registers a credential in the page', async ({ page, context }) => {
  await context.credentials.install();
  await page.goto(origin);
  const hidden = await register(page);
  expect([hidden.type, hidden.size]).toEqual(['public-key', 178]);
  expect(await signIn(page)).toBe('NotAllowedError');
  expect((await signIn(page, [hidden.id])).id).toBe(hidden.id);
  expect(await register(page, { exclude: [hidden.id] })).toBe('InvalidStateError');
  const { id } = await register(page, { residentKey: 'required' });
  expect((await signIn(page)).id).toBe(id);
  expect((await context.credentials.get({ rpId: 'localhost' })).map(({ id, userHandle }) => [id, userHandle])).toEqual([[hidden.id, 'CQ'], [id, 'CQ']]);
  expect(await context.credentials.get({ rpId: 'other' })).toEqual([]);
});

test('rejects a bad sign count', async ({ context }) => {
  await expect(context.credentials.create('localhost', { signCount: -1 })).rejects.toThrow('signCount must be between 0 and 4294967295, got -1');
});

import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

const bindingName = '__pwWebAuthnBinding';
const maxSignCount = 0xffffffff;
const userPresent = 0x01, userVerified = 0x04, attestedData = 0x40;

const base64Url = data => Buffer.from(data).toString('base64url');
const sha256 = data => createHash('sha256').update(data).digest();
const uint32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32BE(value); return bytes; };

function newKeys() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privateKey: base64Url(privateKey.export({ format: 'der', type: 'pkcs8' })),
    publicKey: base64Url(publicKey.export({ format: 'der', type: 'spki' })),
    jwk: publicKey.export({ format: 'jwk' }),
  };
}

/** Encodes the integers, strings, bytes and maps that WebAuthn needs as CBOR. */
function cbor(value) {
  const head = (major, size) => size < 24 ? Buffer.from([major << 5 | size])
    : size < 0x100 ? Buffer.from([major << 5 | 24, size])
      : Buffer.from([major << 5 | 25, size >> 8, size & 0xff]);
  if (typeof value === 'number') return value < 0 ? head(1, -1 - value) : head(0, value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (value instanceof Map) return Buffer.concat([head(5, value.size), ...[...value].flat().map(cbor)]);
  return Buffer.concat([head(2, value.length), value]);
}

const coseKey = ({ x, y }) => cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(x, 'base64url')], [-3, Buffer.from(y, 'base64url')]]));
const clientData = (type, { challenge, origin }) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
const refused = (name, message) => ({ ok: false, name, message });
const visible = ({ resident, ...credential }) => credential;

/** Playwright's virtual authenticator: answers `navigator.credentials` in the pages of a context. */
export class Credentials {
  #context;
  #records = new Map();
  #installing;

  constructor(context) { this.#context = context; }

  install() {
    return this.#installing ??= this.#install().catch(error => {
      this.#installing = undefined;
      throw error;
    });
  }

  async #install() {
    const { webAuthnSource } = await import('./playwright-webauthn.js');
    await this.#context.exposeBinding(bindingName, (_source, request) => {
      try { return request.type === 'create' ? this.#register(request) : this.#sign(request); }
      catch (error) { return refused('NotAllowedError', error.message); }
    });
    await this.#context.addInitScript(webAuthnSource);
    await Promise.all(this.#context.pages().map(page => page.evaluateEverywhere(webAuthnSource)));
  }

  async create(rpId, { id, userHandle, privateKey, publicKey, signCount = 0 } = {}) {
    if (signCount < 0 || signCount > maxSignCount) {
      throw new Error('credentials.create: signCount must be between 0 and ' + maxSignCount + ', got ' + signCount);
    }
    if (!privateKey || !publicKey) ({ privateKey, publicKey } = newKeys());
    const record = {
      id: id || base64Url(randomBytes(16)), rpId, userHandle: userHandle || base64Url(randomBytes(16)),
      privateKey, publicKey, signCount, resident: true,
    };
    this.#records.set(record.id, record);
    return visible(record);
  }

  async get({ id, rpId } = {}) {
    return [...this.#records.values()].filter(record => (!id || record.id === id) && (!rpId || record.rpId === rpId)).map(visible);
  }

  async delete(id) { this.#records.delete(id); }

  #register(request) {
    if (request.excludeCredentials?.some(({ id }) => this.#records.has(id))) return refused('InvalidStateError', 'Credential excluded');
    const rpId = request.rp?.id || new URL(request.origin).hostname;
    const { privateKey, publicKey, jwk } = newKeys();
    const rawId = randomBytes(16);
    const id = base64Url(rawId);
    this.#records.set(id, {
      id, rpId, userHandle: request.user.id, privateKey, publicKey, signCount: 0,
      resident: ['required', 'preferred'].includes(request.residentKey),
    });
    const authenticator = Buffer.concat([
      sha256(rpId), Buffer.from([userPresent | userVerified | attestedData]), uint32(0),
      Buffer.alloc(16), Buffer.from([0, rawId.length]), rawId, coseKey(jwk),
    ]);
    return {
      ok: true, id, publicKey, clientDataJSON: base64Url(clientData('webauthn.create', request)),
      attestationObject: base64Url(cbor(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authenticator]]))),
      authenticatorData: base64Url(authenticator),
    };
  }

  #sign(request) {
    const rpId = request.rpId || new URL(request.origin).hostname;
    const record = request.allowCredentials?.length
      ? request.allowCredentials.map(({ id }) => this.#records.get(id)).find(found => found?.rpId === rpId)
      : [...this.#records.values()].find(found => found.rpId === rpId && found.resident);
    if (!record) return refused('NotAllowedError', 'No matching credential');
    const client = clientData('webauthn.get', request);
    const authenticator = Buffer.concat([sha256(rpId), Buffer.from([userPresent | userVerified]), uint32(++record.signCount)]);
    const key = createPrivateKey({ key: Buffer.from(record.privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
    return {
      ok: true, id: record.id, clientDataJSON: base64Url(client), authenticatorData: base64Url(authenticator),
      signature: base64Url(sign('sha256', Buffer.concat([authenticator, sha256(client)]), key)), userHandle: record.userHandle || null,
    };
  }
}

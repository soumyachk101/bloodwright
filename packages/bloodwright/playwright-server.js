import { createConnection, isIP } from 'node:net';

const mediaOptions = ['colorScheme', 'contrast', 'forcedColors', 'reducedMotion'];
const sameOptions = ['bypassCSP', 'deviceScaleFactor', 'hasTouch', 'ignoreHTTPSErrors', 'isMobile', 'javaScriptEnabled', 'locale', 'offline', 'screen',
  'serviceWorkers', 'timezoneId', 'userAgent'];
const nameValues = headers => Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }));
const credentialList = credentials => credentials ? [credentials].flat() : [];

/** What the server has to set itself, because a popup can run scripts before a client reaches it. */
function contextOptions({ proxyServer, proxyBypassList }, settings) {
  const given = names => Object.fromEntries(names.filter(name => settings[name] !== undefined).map(name => [name, settings[name]]));
  return {
    ...given(sameOptions),
    ...Object.fromEntries(Object.entries(given(mediaOptions)).map(([name, value]) => [name, value ?? 'no-override'])),
    ...settings.viewport === null ? { noDefaultViewport: true } : given(['viewport']),
    ...proxyServer && { proxy: { server: proxyServer, bypass: proxyBypassList } },
    ...settings.geolocation && { geolocation: settings.geolocation },
    extraHTTPHeaders: nameValues(settings.extraHTTPHeaders),
    httpCredentials: credentialList(settings.httpCredentials),
    acceptDownloads: 'internal-browser-default',
  };
}

function networkRules(pattern = '') {
  const rules = pattern.split(',').filter(Boolean).map(rule => {
    const [, host, port] = /^(\[[^\]]+\]|.*?)(?::(\d+))?$/.exec(rule);
    const literal = host.replace(/^\[(.*)\]$/, '$1');
    const wildcard = (host.startsWith('.') ? '*' + host : host).split('*');
    return (name, number) => {
      if (port !== undefined && Number(port) !== number) return false;
      if (host === '*') return true;
      if (host === '<loopback>') return name === 'localhost' || name.endsWith('.localhost') || name === '127.0.0.1' || name === '::1';
      if (isIP(literal)) return name === literal;
      if (wildcard.length === 1) return name === host;
      if (isIP(name) || !name.startsWith(wildcard[0]) || !name.endsWith(wildcard.at(-1))) return false;
      let index = wildcard[0].length;
      for (const part of wildcard.slice(1, -1)) {
        index = name.indexOf(part, index);
        if (index === -1) return false;
        index += part.length;
      }
      return index <= name.length - wildcard.at(-1).length;
    };
  });
  return (host, port) => rules.some(rule => rule(host, port));
}

function networkRelay(pattern, send) {
  const matches = networkRules(pattern);
  const sockets = new Map();
  return {
    close() {
      for (const socket of sockets.values()) socket.destroy();
      sockets.clear();
    },
    receive(method, params) {
      const { uid } = params ?? {};
      if (typeof uid !== 'string') return;
      const socket = sockets.get(uid);
      if (method === 'socksRequested' && !socket) {
        const { host, port } = params;
        const name = typeof host === 'string' && host.replace(/^\[(.*)\]$/, '$1');
        if (!name || !Number.isInteger(port) || port < 1 || port > 65535 || !matches(name, port)) {
          send('socksFailed', { uid, errorCode: 'ERULESET' });
          return;
        }
        const connection = createConnection({ host: name === 'local.playwright' ? 'localhost' : name, port });
        sockets.set(uid, connection);
        const reply = (event, values) => {
          if (sockets.get(uid) === connection) send(event, { uid, ...values });
        };
        let connected = false;
        connection.on('connect', () => {
          connected = true;
          reply('socksConnected', { host: connection.localAddress, port: connection.localPort });
        });
        connection.on('data', data => reply('socksData', { data: data.toString('base64') }));
        connection.on('end', () => reply('socksEnd'));
        connection.on('error', error => {
          if (connected) reply('socksError', { error: error.message });
          else reply('socksFailed', { errorCode: error.code ?? 'EHOSTUNREACH' });
        });
        connection.on('close', () => {
          if (sockets.get(uid) === connection) sockets.delete(uid);
        });
      } else if (method === 'socksClosed') {
        sockets.delete(uid);
        socket?.destroy();
      } else if (method === 'socksData' && socket?.writable && typeof params.data === 'string') {
        socket.write(Buffer.from(params.data, 'base64'));
      }
    },
  };
}

/**
 * Finds out which kind of server answers on an open connection. A Playwright server has its own protocol, so this asks it
 * for a DevTools session of the browser and carries every CDP message inside that. Chrome only refuses `initialize`.
 * @returns A transport that speaks CDP with either kind.
 */
export async function playwrightServerTransport(inner, exposeNetwork, signal) {
  let handlers, ended;
  let receive = () => {};
  let id = 0;
  const calls = new Map();
  const objects = new Map();
  let socksGuid;
  const relay = networkRelay(exposeNetwork, (method, params) => {
    if (!ended && inner.isOpen()) request(socksGuid, method, params);
  });
  const finish = (kind, reason) => {
    if (ended) return;
    ended = { kind, reason };
    relay.close();
    for (const { reject } of calls.values()) reject(new Error(reason));
    calls.clear();
    handlers?.[kind](reason);
  };
  inner.listen({
    message: data => receive(data),
    error: reason => finish('error', reason),
    close: reason => finish('close', reason),
  });
  const request = (guid, method, params) => {
    inner.send(JSON.stringify({ id: ++id, guid, method, params, metadata: {} }));
    return id;
  };
  const call = (guid, method, params) => new Promise((resolve, reject) => {
    if (ended) throw new Error(ended.reason);
    calls.set(request(guid, method, params), { resolve, reject });
  });
  const transport = methods => ({
    ...methods,
    close() {
      finish('close', 'Playwright server connection closed');
      inner.close();
    },
    isOpen: () => !ended && inner.isOpen(),
    listen(given) {
      handlers = given;
      if (ended) queueMicrotask(() => given[ended.kind](ended.reason));
    },
  });

  let tunnel;
  receive = data => {
    if (ended) return;
    const message = JSON.parse(data);
    const { guid, method, params } = message;
    if (message.id) {
      const waiting = calls.get(message.id);
      calls.delete(message.id);
      // Playwright wraps its errors twice, and CDP once.
      const error = message.error?.error ?? message.error;
      if (error) waiting?.reject(Object.assign(new Error(error.message), { code: error.code }));
      else waiting?.resolve(message.result);
    } else if (socksGuid && guid === socksGuid) relay.receive(method, params);
    else if (method === '__create__' && !tunnel) objects.set(params.guid, params);
    else if (tunnel && guid === tunnel.guid) {
      if (method === 'event' && params.method === 'Target.receivedMessageFromTarget' && params.params.sessionId === tunnel.sessionId) {
        handlers?.message(params.params.message);
      } else if (method === 'close' || method === '__dispose__') finish('close', 'Playwright server closed the browser connection');
    }
  };

  const abort = () => finish('close', 'Playwright server connection was canceled');
  signal?.addEventListener('abort', abort, { once: true });
  try {
    signal?.throwIfAborted();
    return await initialize();
  } catch (error) {
    relay.close();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }

  async function initialize() {
    let root;
    try {
      root = (await call('', 'initialize', { sdkLanguage: 'javascript' })).playwright;
    } catch (error) {
      if (error.code !== -32601) throw error;
      receive = data => handlers?.message(data);
      return transport({ send: inner.send, sendBatch: inner.sendBatch });
    }
    const initializer = objects.get(root?.guid)?.initializer;
    const browser = initializer?.preLaunchedBrowser;
    if (!browser) throw new Error('Malformed endpoint. Did you use BrowserType.launchServer method?');
    const name = objects.get(browser.guid)?.initializer.name;
    if (name !== 'chromium') {
      throw new Error(`chromium.connect() reached a Playwright server that runs ${name}. Bloodwright can only use Chromium through a Playwright server`);
    }
    const socks = initializer.socksSupport?.guid;
    if (objects.get(socks)?.type === 'SocksSupport') socksGuid = socks;
    // The server closes a client's contexts when the client goes away, and it leaves browser sessions open. A session of a
    // page that the server owns ends either way, so it can't keep pausing the pages of other clients.
    const { context } = await call(browser.guid, 'newContext', {});
    const { page } = await call(context.guid, 'newPage', {});
    const { session } = await call(context.guid, 'newCDPSession', { page });
    const cdp = async (method, params = {}) => (await call(session.guid, 'send', { method, params })).result;
    const { session: browserSession } = await call(browser.guid, 'newBrowserCDPSession', {});
    const { targetInfo: { targetId } } = (await call(browserSession.guid, 'send', { method: 'Target.getTargetInfo', params: {} })).result;
    tunnel = { guid: session.guid };
    // Chrome allows automatic attachment only to flat sessions. A session of the browser itself carries those.
    tunnel.sessionId = (await cdp('Target.attachToTarget', { targetId, flatten: false })).sessionId;
    // Chrome forgets the browser's target id once nothing is attached to it.
    await call(browserSession.guid, 'detach', {});
    const send = message => {
      request(session.guid, 'send', { method: 'Target.sendMessageToTarget', params: { sessionId: tunnel.sessionId, message } });
    };
    const createContext = async (params, settings) => {
      const given = contextOptions(params, settings);
      const { context } = await call(browser.guid, 'newContext', given);
      const scripts = new Set();
      // Without a listener the server answers dialogs itself.
      await call(context.guid, 'updateSubscription', { event: 'dialog', enabled: true });
      const { page } = await call(context.guid, 'newPage', {});
      const { session } = await call(context.guid, 'newCDPSession', { page });
      const { targetInfo } = (await call(session.guid, 'send', { method: 'Target.getTargetInfo', params: {} })).result;
      await call(page.guid, 'close', {});
      return {
        browserContextId: targetInfo.browserContextId,
        close: () => call(context.guid, 'close', {}),
        setOffline: offline => call(context.guid, 'setOffline', { offline }),
        setGeolocation: geolocation => call(context.guid, 'setGeolocation', { geolocation: geolocation ?? undefined }),
        setExtraHTTPHeaders: headers => call(context.guid, 'setExtraHTTPHeaders', { headers: nameValues(headers) }),
        setHTTPCredentials: credentials => call(context.guid, 'setHTTPCredentials', { httpCredentials: credentialList(credentials) }),
        async addInitScript(source) {
          const { disposable } = await call(context.guid, 'addInitScript', { source });
          const remove = async () => { if (scripts.delete(remove)) await call(disposable.guid, 'dispose', {}); };
          scripts.add(remove);
          return remove;
        },
        /** Takes back what a test changed, for the next test that gets this context. */
        async reset() {
          await Promise.all([
            ...[...scripts].map(remove => remove()),
            call(context.guid, 'setOffline', { offline: Boolean(given.offline) }),
            call(context.guid, 'setGeolocation', { geolocation: given.geolocation }),
            call(context.guid, 'setExtraHTTPHeaders', { headers: given.extraHTTPHeaders }),
            call(context.guid, 'setHTTPCredentials', { httpCredentials: given.httpCredentials }),
          ]);
        },
      };
    };
    return transport({ send, sendBatch: messages => messages.forEach(send), server: { createContext } });
  }
}

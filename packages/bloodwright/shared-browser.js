import { CDPClient, launchDirect } from './direct.js';

/**
 * Gives one more client a share of a browser. The client sees only its own contexts, and `end` closes them.
 * `reply` sends a message to the client, and `closed` tells it that the browser is gone.
 */
export function serveBrowser(getClient, { reply: send, closed }) {
  const sessions = new Set();
  const contexts = new Set();
  const frames = new Map();
  const downloads = new Set();
  let client;

  const reply = message => send(JSON.stringify(message));
  const onEvent = message => {
    const { method, params, sessionId } = message;
    if (sessions.has(sessionId)) {
      if (method === 'Page.frameNavigated' && !params.frame.parentId) frames.set(sessionId, params.frame.id);
      if (method === 'Target.attachedToTarget') sessions.add(params.sessionId);
      else if (method === 'Target.detachedFromTarget') sessions.delete(params.sessionId);
      reply(message);
    } else if (method === 'Browser.downloadWillBegin') {
      if (![...frames.values()].includes(params.frameId)) return;
      downloads.add(params.guid);
      reply(message);
    } else if (method === 'Browser.downloadProgress' && downloads.has(params.guid)) {
      if (params.state !== 'inProgress') downloads.delete(params.guid);
      reply(message);
    } else if (method === 'Target.attachedToTarget' && !sessionId && contexts.has(params.targetInfo.browserContextId)) {
      sessions.add(params.sessionId);
      reply(message);
    } else if (method === 'Target.detachedFromTarget' && sessions.delete(params.sessionId)) {
      frames.delete(params.sessionId);
      if (!sessionId) reply(message);
    }
  };

  async function forward(data) {
    const { id, method, params, sessionId } = JSON.parse(data);
    try {
      if (!client) {
        const launched = await getClient();
        if (!client) {
          client = launched;
          client.on('event', onEvent);
          client.once('disconnect', closed);
        }
      }
      const result = await client.send(method, params, sessionId);
      if (method === 'Target.attachToTarget' || method === 'Target.attachToBrowserTarget') sessions.add(result.sessionId);
      if (method === 'Page.getFrameTree' && sessions.has(sessionId)) frames.set(sessionId, result.frameTree.frame.id);
      if (method === 'Target.createBrowserContext') contexts.add(result.browserContextId);
      if (method === 'Target.disposeBrowserContext') contexts.delete(params.browserContextId);
      reply({ id, result });
    } catch (error) {
      reply({ id, error: { message: error.message, code: error.code } });
    }
  }

  function end() {
    client?.off('event', onEvent);
    client?.off('disconnect', closed);
    for (const browserContextId of contexts) {
      void client.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
    }
  }

  return { forward, end };
}

/**
 * Lets forked test workers drive browsers through their parent's CDP pipe, over the fork IPC channel, so sharing never
 * opens a debugging port. Each worker keeps its own BrowserContexts. Up to `limit` workers use the same browser, which
 * starts with the first of them that needs it and closes after the last one exits.
 */
export function shareBrowser(options, signal, limit = Infinity) {
  const browsers = new Set();

  function open() {
    const browser = { workers: 0, isLost: false };
    browser.launch = () => browser.client ??= launchDirect(options, signal).catch(error => {
      browser.isLost = true;
      throw error;
    });
    browser.close = () => browser.closing ??= Promise.resolve(browser.client).then(client => client?.close(), () => {});
    browsers.add(browser);
    return browser;
  }

  /** Serves a worker. `onLost` is called when the browser ends while the worker uses it. */
  function serve(child, onLost) {
    const browser = [...browsers].find(({ workers, isLost, closing }) => workers < limit && !isLost && !closing) ?? open();
    const send = message => { if (child.connected) child.send(message, () => {}); };
    const { forward, end } = serveBrowser(browser.launch, {
      reply: data => send({ type: 'cdp', data }),
      closed: () => {
        browser.isLost = true;
        onLost();
        send({ type: 'cdp-closed' });
      },
    });
    browser.workers++;
    child.on('message', message => { if (message.type === 'cdp') void forward(message.data); });
    child.once('exit', () => {
      end();
      if (--browser.workers === 0) void browser.close().then(() => browsers.delete(browser), () => {});
    });
  }

  const close = async () => { await Promise.all([...browsers].map(browser => browser.close())); };

  return { serve, close };
}

export function sharedBrowserClient(timeout) {
  let listener;
  let closed = false;
  const transport = {
    send: data => process.send({ type: 'cdp', data }),
    close() {
      closed = true;
      if (listener) process.off('message', listener);
    },
    isOpen: () => !closed && process.connected,
    listen({ message, close }) {
      listener = received => {
        if (received?.type === 'cdp') message(received.data);
        else if (received?.type === 'cdp-closed') close('Shared browser closed');
      };
      process.on('message', listener);
    },
  };
  return new CDPClient(transport, timeout);
}

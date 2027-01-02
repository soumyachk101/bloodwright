import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CDPSession } from './runner-cdp-session.js';
import { manageListeners } from './runner-events.js';

/**
 * The parts of Playwright's Browser that do not depend on how it was launched.
 * `getClient` returns the browser's connection, and `state.client` is that connection once it is open.
 */
export function browserBase({ browserType, getClient, state }) {
  const contexts = new Set();
  const browser = manageListeners(new EventEmitter());
  let tracing;
  return Object.assign(browser, {
    browserType,
    contexts: () => [...contexts],
    isConnected: () => Boolean(state.client) && !state.disconnected,
    version: () => state.version,
    async newBrowserCDPSession() { return CDPSession.attach(await getClient()); },
    async startTracing(page, { categories = ['-*', 'devtools.timeline', 'v8.execute', 'disabled-by-default-devtools.timeline',
      'disabled-by-default-devtools.timeline.frame', 'toplevel', 'blink.console', 'blink.user_timing', 'latencyInfo',
      'disabled-by-default-devtools.timeline.stack', 'disabled-by-default-v8.cpu_profiler',
      'disabled-by-default-v8.cpu_profiler.hires'], screenshots, path } = {}) {
      if (tracing) throw new Error('Cannot start recording trace while already recording trace.');
      const start = async () => {
        const session = await CDPSession.attach(await getClient(), page?.targetId);
        try {
          await session.send('Tracing.start', { transferMode: 'ReturnAsStream',
            categories: [...categories, ...screenshots ? ['disabled-by-default-devtools.screenshot'] : []].join(',') });
          return session;
        } catch (error) {
          await session.detach().catch(() => {});
          throw error;
        }
      };
      tracing = { ready: start(), path };
      try { await tracing.ready; }
      catch (error) { tracing = undefined; throw error; }
    },
    async stopTracing() {
      if (!tracing || tracing.stopping) throw new Error('Tracing was not started.');
      const { ready, path } = tracing;
      tracing.stopping = true;
      try {
        const session = await ready;
        const { promise, resolve, reject } = Promise.withResolvers();
        const closed = () => reject(new Error('Tracing session closed before completion'));
        session.once('Tracing.tracingComplete', resolve);
        session.once('close', closed);
        try {
          const [{ stream }] = await Promise.all([promise, session.send('Tracing.end')]);
          const buffers = [];
          try {
            for (;;) {
              const { data, base64Encoded, eof } = await session.send('IO.read', { handle: stream });
              buffers.push(Buffer.from(data, base64Encoded ? 'base64' : 'utf8'));
              if (eof) break;
            }
          } finally { await session.send('IO.close', { handle: stream }).catch(() => {}); }
          const buffer = Buffer.concat(buffers);
          if (path) {
            await mkdir(dirname(path), { recursive: true });
            await writeFile(path, buffer);
          }
          return buffer;
        } finally {
          session.off('Tracing.tracingComplete', resolve);
          session.off('close', closed);
          await session.detach().catch(() => {});
        }
      } finally { tracing = undefined; }
    },
    async [Symbol.asyncDispose]() { await browser.close(); },
    contextOpened(context) {
      contexts.add(context);
      context.once('close', () => contexts.delete(context));
      browser.emit('context', context);
    },
    /** A context whose page the next test takes over ends without closing. */
    contextReleased: context => contexts.delete(context),
  });
}

/** Records the connection of a browser, and announces when it ends. */
export async function connected(browser, state, client) {
  const { product } = await client.send('Browser.getVersion');
  state.version = product.slice(product.indexOf('/') + 1);
  state.client = client;
  client.once('disconnect', () => {
    state.disconnected = true;
    browser.emit('disconnected', browser);
  });
}

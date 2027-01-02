import { argumentSource, decodeResult, encodeArgument, pageEncode } from './runner-serialize.js';

export const bindingChannel = '__bwBinding';

// Runs in the page before its scripts. Calls go to Node through the channel, and `settle` receives each result.
function exposeInPage(name, channel, encode) {
  const key = Symbol.for('bloodwright.bindings');
  if (!globalThis[key]) {
    const calls = new Map();
    const unsent = [];
    let last = 0;
    Object.defineProperty(globalThis, key, { value: {
      call(name, args) {
        const { promise, resolve, reject } = Promise.withResolvers();
        calls.set(++last, { resolve, reject });
        unsent.push(JSON.stringify({ name, id: last, args: encode(args) }));
        this.send();
        return promise;
      },
      // A Playwright server can start a popup before the channel is there.
      send() {
        if (globalThis[channel]) for (const message of unsent.splice(0)) globalThis[channel](message);
        else if (unsent.length) setTimeout(() => this.send());
      },
      settle(id, passed, value) {
        const call = calls.get(id);
        calls.delete(id);
        if (passed) call?.resolve(value);
        else call?.reject(value);
      },
    } });
  }
  globalThis[name] = (...args) => globalThis[key].call(name, args);
  globalThis[key].send();
}

/** A value with the `dispose()` method that Playwright returns from calls that can be undone. */
export const disposable = dispose => ({ dispose, [Symbol.asyncDispose]: dispose });

export const exposeSource = name => '(' + exposeInPage + ')(' + JSON.stringify(name) + ', ' + JSON.stringify(bindingChannel) + ', ' + pageEncode + ')';

/** Exposes a Node function in every frame of a page. Returns a function that removes it. */
export async function installBinding(page, name) {
  const source = exposeSource(name);
  const remove = await page.installScript(source, [['Runtime.addBinding', { name: bindingChannel }]]);
  await page.evaluateEverywhere(source);
  return async () => {
    await remove();
    await page.evaluateEverywhere('void delete globalThis[' + JSON.stringify(name) + ']');
  };
}

/** Runs the exposed function that a page called, and sends the result back to the frame. */
export async function answerBinding(page, callbacks, { payload, executionContextId }, sessionId) {
  const { name, id, args } = JSON.parse(payload);
  let passed = true, value;
  try {
    const callback = callbacks(name);
    if (!callback) throw new Error('Function "' + name + '" is not exposed');
    const frame = page.frameByContext(sessionId, executionContextId) ?? page.mainFrame();
    value = encodeArgument(await callback({ context: page.context(), page, frame }, ...decodeResult({ value: args })));
  } catch (error) {
    passed = false;
    value = encodeArgument(error);
  }
  const expression = 'globalThis[Symbol.for("bloodwright.bindings")]?.settle(' + [id, passed, argumentSource(value)] + ')';
  // The page can navigate or close before the function ends.
  await page.sendTo(sessionId, 'Runtime.evaluate', { expression, contextId: executionContextId }).catch(() => {});
}

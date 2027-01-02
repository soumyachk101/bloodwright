import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { Frame } from './runner-handles.js';
import { Locator } from './runner-page.js';

// The slowMo and logger options. Nothing is wrapped until a context asks for one of them.
const paced = new Set(['blur', 'check', 'clear', 'click', 'dblclick', 'dispatchEvent', 'down', 'dragAndDrop', 'dragTo', 'drop', 'fill',
  'focus', 'goBack', 'goForward', 'goto', 'hover', 'insertText', 'move', 'press', 'pressSequentially', 'reload', 'scrollIntoViewIfNeeded',
  'selectOption', 'selectText', 'setChecked', 'setInputFiles', 'tap', 'type', 'uncheck', 'up', 'wheel']);
const logged = new Set([...paced, 'addCookies', 'addInitScript', 'addScriptTag', 'addStyleTag', 'allInnerTexts', 'allTextContents',
  'ariaSnapshot', 'ariaSnapshotJSON', 'boundingBox', 'bringToFront', 'clearCookies', 'clearPermissions', 'close', 'content', 'cookies', 'count',
  'emulateMedia', 'evaluate', 'evaluateAll', 'evaluateHandle', 'getAttribute', 'grantPermissions', 'innerHTML', 'innerText',
  'inputValue', 'isChecked', 'isDisabled', 'isEditable', 'isEnabled', 'isHidden', 'isVisible', 'newPage', 'pdf', 'route', 'screenshot',
  'setContent', 'setExtraHTTPHeaders', 'setGeolocation', 'setOffline', 'setViewportSize', 'storageState', 'textContent', 'title',
  'unroute', 'waitFor', 'waitForEvent', 'waitForFunction', 'waitForLoadState', 'waitForSelector', 'waitForTimeout', 'waitForURL']);
const nested = new AsyncLocalStorage();

function wrap(target, kind, optionsOf) {
  for (const name of logged) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = function (...args) {
      const { slowMo, logger } = optionsOf(this);
      if (!slowMo && !logger || nested.getStore()) return original.apply(this, args);
      const log = outcome => {
        if (logger?.isEnabled('api', 'info')) logger.log('api', 'info', outcome, [], { color: 'cyan' });
      };
      const api = kind + '.' + name;
      log('=> ' + api + ' started');
      const result = nested.run(true, () => original.apply(this, args));
      if (typeof result?.then !== 'function') return result;
      return (async () => {
        try {
          const value = await result;
          log('<= ' + api + ' succeeded');
          return value;
        } catch (error) {
          log('<= ' + api + ' failed');
          throw error;
        } finally {
          if (slowMo && paced.has(name)) await delay(slowMo);
        }
      })();
    };
  }
}

let installed = false;
export function observePage(page) {
  if (!installed) {
    installed = true;
    wrap(Locator.prototype, 'locator', locator => locator.page().options);
    wrap(Frame.prototype, 'frame', frame => (typeof frame.page === 'function' ? frame.page() : frame.page).options);
  }
  const options = () => page.options;
  wrap(page, 'page', options);
  for (const device of ['keyboard', 'mouse', 'touchscreen']) if (page[device]) wrap(page[device], device, options);
}

export const observeContext = (context, settings) => wrap(context, 'browserContext', () => ({ logger: settings.logger }));

export function logProtocol(client, logger) {
  if (!logger) return client;
  const log = (direction, message) => {
    if (logger.isEnabled('protocol', 'verbose')) logger.log('protocol', 'verbose', direction + JSON.stringify(message), [], {});
  };
  const { send } = client;
  client.send = async (method, params, sessionId, ...rest) => {
    log('SEND ► ', { method, params, sessionId });
    const result = await send.call(client, method, params, sessionId, ...rest);
    log('◀ RECV ', { result, sessionId });
    return result;
  };
  client.on('event', message => log('◀ RECV ', message));
  return client;
}

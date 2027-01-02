import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { operationTimeout } from './launcher.js';
import { TimeoutError } from './runner-events.js';
import { mimeType } from './runner-mime.js';

function screenshotFormat({ type, path, quality }) {
  const format = type ?? (/\.jpe?g$/i.test(path ?? '') ? 'jpeg' : /\.webp$/i.test(path ?? '') ? 'webp' : 'png');
  if (!['png', 'jpeg', 'webp'].includes(format)) throw new Error('type: expected one of (png|jpeg|webp)');
  if (quality === undefined) return format;
  if (format === 'png') throw new Error('options.quality is unsupported for the png screenshots');
  if (typeof quality !== 'number') throw new Error('Expected options.quality to be a number but found ' + typeof quality);
  if (!Number.isInteger(quality)) throw new Error('Expected options.quality to be an integer');
  if (quality < 0 || quality > 100) throw new Error('Expected options.quality to be between 0 and 100 (inclusive), got ' + quality);
  return format;
}

// Runs in each frame. Leaves a function in the page that undoes the changes.
function prepareDocument({ style, hideCaret, stopAnimations, key }) {
  const roots = [];
  (function collect(root) {
    roots.push(root);
    for (const { shadowRoot } of root.querySelectorAll('*')) if (shadowRoot) collect(shadowRoot);
  })(document);
  const undo = [];
  window[Symbol.for(key)] = () => { for (const step of undo) step(); };
  for (const root of roots) {
    if (style) {
      const tag = document.createElement('style');
      tag.textContent = style;
      (root === document ? document.documentElement : root).append(tag);
      undo.push(() => tag.remove());
    }
    if (hideCaret) {
      for (const el of root.querySelectorAll('input,textarea,[contenteditable]')) {
        const [value, priority] = [el.style.getPropertyValue('caret-color'), el.style.getPropertyPriority('caret-color')];
        el.style.setProperty('caret-color', 'transparent', 'important');
        undo.push(() => el.style.setProperty('caret-color', value, priority));
      }
    }
    if (stopAnimations) {
      const canceled = new Set();
      const stop = () => {
        for (const animation of root.getAnimations()) {
          if (!animation.effect || animation.playbackRate === 0 || canceled.has(animation)) continue;
          if (typeof ScrollTimeline !== 'undefined' && animation.timeline instanceof ScrollTimeline) continue;
          try {
            if (Number.isFinite(animation.effect.getComputedTiming().endTime)) animation.finish();
            else {
              animation.cancel();
              canceled.add(animation);
            }
          } catch { /* An animation without a target cannot be changed. */ }
        }
      };
      stop();
      for (const event of ['transitionrun', 'animationstart']) {
        root.addEventListener(event, stop);
        undo.push(() => root.removeEventListener(event, stop));
      }
      undo.push(() => { for (const animation of canceled) try { animation.play(); } catch { /* Its target is gone. */ } });
    }
  }
}

function restoreDocument(key) {
  window[Symbol.for(key)]?.();
  delete window[Symbol.for(key)];
}

// Runs in the main frame, over everything else there.
function coverBoxes({ boxes, color, key }) {
  const host = document.createElement('div');
  host.popover = 'manual';
  host.style.cssText = 'all:initial;position:fixed;inset:0;width:100vw;height:100vh;background:none;border:0;padding:0;overflow:visible;pointer-events:none';
  for (const { x, y, width, height } of boxes) {
    const cover = document.createElement('div');
    cover.style.cssText = `position:absolute;left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
    cover.style.backgroundColor = color;
    host.append(cover);
  }
  document.documentElement.append(host);
  host.showPopover();
  const restore = window[Symbol.for(key)];
  window[Symbol.for(key)] = () => { host.remove(); restore?.(); };
}

async function maskedBoxes(locators) {
  const handles = (await Promise.all(locators.map(locator => locator.elementHandles()))).flat();
  try { return (await Promise.all(handles.map(handle => handle.boundingBox()))).filter(Boolean); }
  finally { await Promise.all(handles.map(handle => handle.dispose())); }
}

const queues = new WeakMap();

/** Takes a screenshot of the box that `locate` gives once the page has the requested look. */
export function elementScreenshot(page, locate, options = {}) {
  const format = screenshotFormat(options);
  return enqueue(page, () => capture(page, async () => {
    const box = await locate();
    if (!box) throw new Error('Node is either not visible or not an HTMLElement');
    if (!box.width || !box.height) throw new Error('Node has 0 ' + (box.width ? 'height' : 'width') + '.');
    const view = await page.evaluate(() => ({ x: scrollX, y: scrollY, width: innerWidth, height: innerHeight, ratio: devicePixelRatio }));
    const [x, y] = [Math.floor(box.x + view.x + 1e-3), Math.floor(box.y + view.y + 1e-3)];
    return {
      clip: {
        x, y, width: Math.ceil(box.x + view.x + box.width - 1e-3) - x, height: Math.ceil(box.y + view.y + box.height - 1e-3) - y,
        scale: options.scale === 'css' ? 1 / view.ratio : 1,
      },
      captureBeyondViewport: box.width > view.width || box.height > view.height,
    };
  }, format, options));
}

function enqueue(page, action) {
  // A screenshot changes the page for a moment, so two cannot overlap.
  const taken = (queues.get(page) ?? Promise.resolve()).then(action);
  queues.set(page, taken.catch(() => {}));
  return taken;
}

function trimClip(clip, { width, height }) {
  if (!clip) return { x: 0, y: 0, width, height };
  for (const key of ['x', 'y', 'width', 'height']) {
    if (!Number.isFinite(clip[key])) throw new Error('Expected options.clip.' + key + ' to be a finite number');
  }
  for (const key of ['width', 'height']) {
    if (clip[key] <= 0) throw new Error('Expected options.clip.' + key + ' to be greater than 0.');
  }
  const x = Math.max(0, clip.x), y = Math.max(0, clip.y);
  const clippedWidth = Math.min(width, clip.x + clip.width) - x;
  const clippedHeight = Math.min(height, clip.y + clip.height) - y;
  if (clippedWidth <= 0 || clippedHeight <= 0) throw new Error('Clipped area is either empty or outside the resulting image');
  return { x, y, width: clippedWidth, height: clippedHeight };
}

async function pageClip(page, { fullPage, clip, scale }) {
  const sizes = await page.evaluate(full => {
    const { body, documentElement: root } = document;
    return {
      viewport: { width: innerWidth, height: innerHeight },
      documentSize: full && {
        width: Math.max(root.scrollWidth, root.offsetWidth, root.clientWidth, body?.scrollWidth ?? 0, body?.offsetWidth ?? 0, body?.clientWidth ?? 0),
        height: Math.max(root.scrollHeight, root.offsetHeight, root.clientHeight, body?.scrollHeight ?? 0, body?.offsetHeight ?? 0, body?.clientHeight ?? 0),
      },
      ratio: devicePixelRatio,
    };
  }, Boolean(fullPage));
  const viewport = page.viewportSize() ?? sizes.viewport;
  const rect = trimClip(clip, fullPage ? sizes.documentSize : viewport);
  let zoom = 1;
  if (!fullPage) {
    const { visualViewport } = await page.send('Page.getLayoutMetrics');
    zoom = visualViewport.scale;
    rect.x += visualViewport.pageX;
    rect.y += visualViewport.pageY;
    rect.width = Math.floor(rect.width / zoom + 1e-3);
    rect.height = Math.floor(rect.height / zoom + 1e-3);
  }
  return {
    clip: { ...rect, scale: scale === 'css' ? zoom / sizes.ratio : zoom },
    captureBeyondViewport: Boolean(fullPage && (sizes.documentSize.width > viewport.width || sizes.documentSize.height > viewport.height)),
  };
}

export async function pageScreenshot(page, options = {}) {
  const { path, type, timeout = page.options.timeout ?? 0 } = options;
  if (!type && path && !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType(path))) {
    throw new Error('path: unsupported mime type "' + mimeType(path) + '"');
  }
  const format = screenshotFormat(options);
  const ms = operationTimeout(timeout);
  const expired = Promise.withResolvers();
  let timer, error;
  if (ms) timer = setTimeout(() => {
    error = new TimeoutError('page.screenshot: Timeout ' + ms + 'ms exceeded.');
    expired.reject(error);
  }, ms);
  const wait = promise => ms ? Promise.race([promise, expired.promise]) : promise;
  try {
    return await wait(enqueue(page, () => {
      if (error) throw error;
      return capture(page, () => pageClip(page, options), format, options, wait, page.mainFrame());
    }));
  } finally {
    clearTimeout(timer);
  }
}

async function capture(page, geometry, format, options, wait = promise => promise, fontFrame) {
  const { path, quality, style, caret, animations, mask = [], maskColor = '#F0F', omitBackground } = options;
  const key = 'bloodwright.screenshot';
  const prepare = { style, hideCaret: caret !== 'initial', stopAnimations: animations === 'disabled', key };
  const inFrames = (fn, arg) => Promise.all(page.frames().map(frame => frame.evaluate(fn, arg).catch(() => {})));
  const transparent = omitBackground && format !== 'jpeg';
  let backgroundChanged = false;
  try {
    await wait(inFrames(prepareDocument, prepare));
    const fontsReady = async () => { await document.fonts.ready; };
    await wait(fontFrame ? fontFrame.evaluate(fontsReady).catch(() => {}) : inFrames(fontsReady));
    const dimensions = await wait(geometry());
    const boxes = mask.length ? await wait(maskedBoxes(mask)) : [];
    if (boxes.length) await wait(page.evaluate(coverBoxes, { boxes, color: maskColor, key }));
    if (transparent) {
      backgroundChanged = true;
      await wait(page.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }));
    }
    const { data } = await wait(page.send('Page.captureScreenshot', {
      format, ...dimensions,
      ...(format !== 'png' && { quality: quality ?? (format === 'jpeg' ? 80 : 100) }),
    }));
    const image = Buffer.from(data, 'base64');
    await writeCapture(path, image);
    return image;
  } finally {
    if (backgroundChanged) await page.send('Emulation.setDefaultBackgroundColorOverride').catch(() => {});
    await inFrames(restoreDocument, key);
  }
}

export async function writeCapture(path, buffer) {
  if (!path) return;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, buffer);
}

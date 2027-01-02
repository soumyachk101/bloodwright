import { setTimeout as delay } from 'node:timers/promises';
import { resolve } from 'node:path';
import { disposable } from './runner-bindings.js';
import { castSize, checkCastOptions, startMp4, Video, VideoRecorder } from './runner-video.js';

function render({ overlays, visible, cursor, action }) {
  const key = Symbol.for('bloodwright.screencast');
  const previous = globalThis[key];
  if (!overlays.length && !cursor && !action) {
    previous?.host.remove();
    delete globalThis[key];
    return;
  }
  const host = previous?.host ?? document.createElement('div');
  const root = previous?.root ?? host.attachShadow({ mode: 'closed' });
  if (!host.isConnected) {
    host.popover = 'manual';
    host.style.cssText = 'all:initial;display:block;position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;overflow:visible';
    document.documentElement.append(host);
    host.showPopover();
    globalThis[key] = { host, root };
  }
  const make = (style, text) => {
    const div = document.createElement('div');
    div.style.cssText = style;
    if (text !== undefined) div.textContent = text;
    return div;
  };
  const children = [];
  if (cursor) children.push(make(`position:absolute;left:${cursor.x}px;top:${cursor.y}px;font:24px sans-serif;color:white;text-shadow:1px 1px 2px black`, '➤'));
  if (action) {
    const { point, title, position = 'top-right', style = {} } = action;
    const base = 'position:absolute;box-sizing:border-box;';
    if (point && style.highlight) {
      const box = document.elementFromPoint(point.x, point.y)?.getBoundingClientRect();
      if (box) children.push(make(base + `left:${box.x}px;top:${box.y}px;width:${box.width}px;height:${box.height}px;` + style.highlight));
    }
    if (point && style.point) children.push(make(base + `left:${point.x}px;top:${point.y}px;transform:translate(-50%,-50%);` + style.point));
    const vertical = position.startsWith('bottom') ? 'bottom' : 'top';
    const horizontal = position.endsWith('left') ? 'left:16px' : position.endsWith('right') ? 'right:16px' : 'left:50%;transform:translateX(-50%)';
    children.push(make(base + `${vertical}:16px;${horizontal};padding:8px 16px;border-radius:8px;background:#333;color:white;font:24px system-ui;` + (style.title ?? ''), title));
  }
  if (visible) for (const overlay of overlays) {
    const layer = make('position:absolute;inset:0;pointer-events:none;');
    const shadow = layer.attachShadow({ mode: 'closed' });
    if (overlay.html !== undefined) shadow.innerHTML = overlay.html;
    else {
      layer.style.cssText += 'display:grid;place-items:center;backdrop-filter:blur(2px);';
      const content = make('background:#000b;color:white;padding:40px 56px;border-radius:16px;text-align:center;font:600 28px system-ui;', overlay.title);
      if (overlay.description) content.append(make('margin-top:12px;font:15px system-ui;', overlay.description));
      shadow.append(content);
    }
    children.push(layer);
  }
  root.replaceChildren(...children);
}

function once(fn) {
  let called = false;
  return disposable(async () => {
    if (called) return;
    called = true;
    await fn();
  });
}

export class Screencast {
  #page;
  #send;
  #clients = new Set();
  #serial = Promise.resolve();
  #frame;
  #automatic;
  #manual;
  #closing;
  #overlays = new Map();
  #visible = true;
  #actions;
  #action;
  #cursor;

  constructor(page, send) {
    this.#page = page;
    this.#send = send;
    page.on('protocol', this.#onProtocol);
  }

  get video() { return this.#automatic?.video ?? null; }
  get decorating() { return Boolean(this.#actions); }

  #onProtocol = (method, event) => {
    if (method === 'Page.domContentEventFired' && (this.#overlays.size || this.#cursor)) void this.#render().catch(() => {});
    if (method !== 'Page.screencastFrame') return;
    const { timestamp, deviceWidth, deviceHeight } = event.metadata;
    const frame = this.#frame = { data: Buffer.from(event.data, 'base64'), timestamp: timestamp ? timestamp * 1000 : Date.now(),
      viewportWidth: deviceWidth, viewportHeight: deviceHeight };
    const clients = [...this.#clients];
    const writes = clients.map(client => client.recorder?.frame(frame));
    // A recording can progress without waiting for the user's frame callback.
    const notifications = clients.map(client => this.#notify(client, frame));
    const ack = () => this.#send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {});
    void Promise.allSettled(writes.some(Boolean) ? writes : notifications).then(ack);
  };

  #notify(client, frame) {
    if (!client.onFrame) return;
    return Promise.race([
      Promise.resolve().then(() => this.#clients.has(client) && client.onFrame({ ...frame, data: Buffer.from(frame.data) })).catch(() => {}),
      client.removed.promise,
    ]);
  }

  #queue(fn) {
    const result = this.#serial.then(fn);
    this.#serial = result.catch(() => {});
    return result;
  }

  #add(client, options, quality) {
    return this.#queue(async () => {
      if (this.#closing || this.#page.isClosed()) throw new Error('Target page, context or browser has been closed');
      const first = !this.#clients.size;
      const size = castSize(this.#page, options.size);
      try {
        if (client.path && !client.stopMp4) {
          client.recorder = new VideoRecorder(client.path, size, options.fps);
          await client.recorder.ready();
        }
        this.#clients.add(client);
        if (first) {
          await this.#send('Page.startScreencast', { format: 'jpeg', quality, maxWidth: size.width, maxHeight: size.height, everyNthFrame: 1 });
        } else if (this.#frame) {
          client.recorder?.frame(this.#frame);
          void this.#notify(client, this.#frame);
        }
      } catch (error) {
        this.#clients.delete(client);
        await client.recorder?.stop().catch(() => {});
        throw error;
      }
    });
  }

  #finish(client) {
    return client.stopping ??= this.#queue(async () => {
      const mp4 = client.stopMp4?.();
      if (!this.#clients.has(client)) return mp4;
      mp4?.catch(() => {});
      if (client.recorder && !this.#frame && !this.#page.isClosed()) {
        const shot = await this.#send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }).catch(() => null);
        if (shot) client.recorder.frame({ data: Buffer.from(shot.data, 'base64'), timestamp: Date.now() });
      }
      this.#clients.delete(client);
      client.removed.resolve();
      if (!this.#clients.size && !this.#page.isClosed()) {
        await this.#send('Page.stopScreencast').catch(() => {});
      }
      if (!this.#clients.size) this.#frame = undefined;
      await Promise.all([client.recorder?.stop(), mp4]);
    });
  }

  async startVideo(options) {
    const finished = Promise.withResolvers();
    finished.promise.catch(() => {});
    const video = new Video(options.dir, finished.promise);
    const client = this.#automatic = { path: await video.path(), video, finished, removed: Promise.withResolvers() };
    try {
      await this.#add(client, options, 80);
      if (options.showActions) await this.showActions(options.showActions);
    } catch (error) {
      finished.reject(error);
      throw error;
    }
  }

  async trace(onFrame) {
    const client = { onFrame, removed: Promise.withResolvers() };
    await this.#add(client, {}, 80);
    return once(() => this.#finish(client));
  }

  async start(options = {}) {
    if (this.#manual) throw new Error('Screencast is already started');
    checkCastOptions(options);
    const { path, onFrame, quality = 90 } = options;
    if (onFrame !== undefined && typeof onFrame !== 'function') throw new TypeError('onFrame must be a function');
    const client = this.#manual = { path: path ? resolve(path) : undefined, onFrame, removed: Promise.withResolvers() };
    try {
      const mp4 = path?.toLowerCase().endsWith('.mp4');
      if (mp4) await this.#queue(async () => {
        if (this.#closing || this.#page.isClosed()) throw new Error('Target page, context or browser has been closed');
        client.stopMp4 = await startMp4(this.#send, client.path, options);
      });
      if ((path && !mp4) || onFrame) await this.#add(client, options, quality);
    } catch (error) {
      await client.stopMp4?.().catch(() => {});
      this.#manual = undefined;
      throw error;
    }
    return once(() => this.stop());
  }

  async stop() {
    const client = this.#manual;
    if (!client) return;
    try { await this.#finish(client); }
    finally { if (this.#manual === client) this.#manual = undefined; }
  }

  close() {
    if (this.#closing) return this.#closing;
    const manual = this.stop();
    const client = this.#automatic;
    const automatic = client && this.#finish(client).then(
      () => client.finished.resolve(), error => { client.finished.reject(error); throw error; });
    const traces = [...this.#clients].filter(client => client !== this.#automatic && client !== this.#manual);
    return this.#closing = Promise.allSettled([manual, automatic, ...traces.map(client => this.#finish(client))]).then(results => {
      this.#page.off('protocol', this.#onProtocol);
      const error = results.find(result => result.status === 'rejected');
      if (error) throw error.reason;
    });
  }

  #render() {
    return this.#page.evaluateIsolated(render, { overlays: [...this.#overlays.values()], visible: this.#visible,
      cursor: this.#cursor, action: this.#action });
  }

  async showActions(options = {}) {
    this.#actions = options;
    if (options.cursor === 'none' && this.#cursor) {
      this.#cursor = undefined;
      await this.#render();
    }
    return once(() => this.hideActions());
  }

  async hideActions() {
    this.#actions = undefined;
    if (!this.#action && !this.#cursor) return;
    this.#action = this.#cursor = undefined;
    await this.#render();
  }

  async annotate(title, point) {
    if (!this.#actions) return;
    const { cursor = 'pointer', position, duration = 500, style, fontSize } = this.#actions;
    if (point && cursor === 'pointer') this.#cursor = point;
    const options = fontSize === undefined ? style : { ...style, title: 'font-size:' + fontSize + 'px;' + (style?.title ?? '') };
    const action = this.#action = { title, point, position, style: options };
    await this.#render().catch(() => {});
    await delay(duration, undefined, { signal: this.#page.closedSignal }).catch(() => {});
    if (this.#action !== action) return;
    this.#action = undefined;
    await this.#render().catch(() => {});
  }

  async hideOverlays() { await this.#setVisible(false); }
  async showOverlays() { await this.#setVisible(true); }
  async #setVisible(visible) {
    if (!this.#overlays.size) return;
    this.#visible = visible;
    await this.#render();
  }

  async #overlay(overlay, duration) {
    const id = Symbol();
    this.#overlays.set(id, overlay);
    const remove = once(async () => {
      this.#overlays.delete(id);
      if (!this.#page.isClosed()) await this.#render();
    });
    try { await this.#render(); }
    catch (error) { this.#overlays.delete(id); throw error; }
    if (duration) {
      await delay(duration, undefined, { signal: this.#page.closedSignal }).catch(() => {});
      await remove.dispose();
    }
    return remove;
  }

  async showOverlay(html, { duration } = {}) { return this.#overlay({ html }, duration); }
  async showChapter(title, { description, duration = 2000 } = {}) {
    const chapter = await this.#overlay({ title, description }, duration + 300);
    await chapter.dispose();
  }
}

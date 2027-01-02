import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, copyFile, mkdir, open, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { playwrightCache } from './playwright-cache.js';

let encoder;
async function findEncoder() {
  const cache = playwrightCache();
  const binary = { linux: 'ffmpeg-linux', darwin: 'ffmpeg-mac', win32: 'ffmpeg-win64.exe' }[process.platform];
  if (cache && binary) {
    const versions = (await readdir(cache).catch(() => [])).filter(name => /^ffmpeg-\d+$/.test(name));
    versions.sort((a, b) => Number(b.slice(7)) - Number(a.slice(7)));
    for (const version of versions) {
      const path = resolve(cache, version, binary);
      if (await access(path, constants.X_OK).then(() => true, () => false)) return path;
    }
  }
  return 'ffmpeg';
}

export function castSize(page, size) {
  const viewport = page.viewportSize() ?? { width: 800, height: 600 };
  const scale = Math.min(1, 800 / Math.max(viewport.width, viewport.height));
  const { width, height } = size ?? { width: Math.floor(viewport.width * scale), height: Math.floor(viewport.height * scale) };
  return { width: Math.max(2, width & ~1), height: Math.max(2, height & ~1) };
}

export function checkCastOptions({ size, fps, quality } = {}) {
  if (size !== undefined && ![size?.width, size?.height].every(value => Number.isInteger(value) && value > 0)) {
    throw new TypeError('size must have positive integer width and height');
  }
  if (fps !== undefined && (!Number.isFinite(fps) || fps <= 0)) throw new TypeError('"fps" must be a positive number');
  if (quality !== undefined && (!Number.isInteger(quality) || quality < 0 || quality > 100)) {
    throw new TypeError('quality must be an integer from 0 to 100');
  }
}

export function checkRecordVideo(options) {
  if (options === undefined) return;
  if (typeof options?.dir !== 'string') throw new TypeError('recordVideo.dir must be a string');
  checkCastOptions(options);
}

export class VideoRecorder {
  #ready;
  #finished;
  #written = Promise.resolve();
  #lastFrame;
  #lastTimestamp;
  #startTime;
  #frames = 0;
  #stop;
  #wallTime;
  #fps;

  constructor(file, { width, height }, fps = 25) {
    this.#fps = fps;
    this.#ready = (async () => {
      await mkdir(dirname(file), { recursive: true });
      const command = await (encoder ??= findEncoder());
      const filter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:0:0:gray`;
      const child = spawn(command, [
        '-loglevel', 'error', '-f', 'image2pipe', '-framerate', String(fps), '-vcodec', 'mjpeg',
        '-i', 'pipe:0', '-an', '-vf', filter, '-pix_fmt', 'yuv420p', '-c:v', 'libvpx-vp9',
        '-deadline', 'realtime', '-cpu-used', '8', '-threads', '2', '-filter_threads', '1', '-y', '-f', 'webm', file,
      ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
      let errors = '';
      child.stderr.on('data', data => { errors = (errors + data).slice(-4096); });
      child.stdin.on('error', () => {});
      this.#finished = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (code, signal) => {
          if (code === 0) resolve();
          else reject(new Error('Could not encode video: ffmpeg exited with ' + (code ?? signal) + (errors ? '\n' + errors.trim() : '')));
        });
      });
      this.#finished.catch(() => {});
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', reject);
      });
      return child.stdin;
    })();
    this.#ready.catch(() => {});
  }

  async ready() { await this.#ready; }

  #append(data, count) {
    if (!count) return this.#written;
    this.#written = this.#written.then(async () => {
      const input = await this.#ready;
      for (let i = 0; i < count; i++) {
        await new Promise((resolve, reject) => input.write(data, error => error ? reject(error) : resolve()));
      }
    });
    this.#written.catch(() => {});
    return this.#written;
  }

  frame({ data, timestamp }) {
    if (this.#stop) return;
    this.#startTime ??= timestamp;
    const count = Math.max(0, Math.round((timestamp - this.#startTime) * this.#fps / 1000) - this.#frames);
    const writing = this.#append(this.#lastFrame, count);
    this.#frames += count;
    this.#lastTimestamp = timestamp;
    this.#wallTime = performance.now();
    this.#lastFrame = data;
    return writing;
  }

  stop() {
    return this.#stop ??= (async () => {
      const input = await this.#ready;
      try {
        if (!this.#lastFrame) throw new Error('No frames were captured for video');
        const elapsed = this.#lastTimestamp - this.#startTime + performance.now() - this.#wallTime;
        await this.#append(this.#lastFrame, Math.max(1, Math.round(elapsed * this.#fps / 1000) - this.#frames));
      } finally {
        input.end();
        await this.#finished;
      }
    })();
  }
}

export class Video {
  #path;
  #finished;
  constructor(dir, finished) {
    this.#path = resolve(dir, randomUUID() + '.webm');
    this.#finished = finished;
  }

  async path() { return this.#path; }

  async saveAs(path) {
    await this.#finished;
    if (resolve(path) === this.#path) return;
    await mkdir(dirname(path), { recursive: true });
    await copyFile(this.#path, path);
  }

  async delete() {
    await this.#finished;
    await rm(this.#path, { force: true });
  }
}

export async function startMp4(send, file, { size, fps }) {
  await mkdir(dirname(file), { recursive: true });
  const output = await open(file, 'w');
  let stream;
  try {
    ({ stream } = await send('Page.startScreenRecording', {
      maxWidth: size?.width ?? 800, maxHeight: size?.height ?? 800, frameRate: fps ?? 25,
    }));
  } catch (error) {
    await output.close();
    await rm(file, { force: true });
    throw error;
  }
  const stop = Promise.withResolvers();
  let stopping = false;
  const finished = (async () => {
    let stopped = false;
    try {
      while (true) {
        const response = await send('IO.read', { handle: stream }).catch(error => {
          if (!stopped && error.message.includes('Read failed')) return { eof: true };
          throw error;
        });
        if (response.data) await output.write(Buffer.from(response.data, response.base64Encoded ? 'base64' : 'utf8'));
        if (!response.eof) continue;
        if (stopped) break;
        const pause = new AbortController();
        await Promise.race([stop.promise, delay(1000, undefined, { signal: pause.signal })]);
        pause.abort();
        if (stopping) {
          await send('Page.stopScreenRecording');
          stopped = true;
        }
      }
    } finally {
      await output.close();
      await send('IO.close', { handle: stream }).catch(() => {});
    }
  })();
  finished.catch(() => {});
  return () => {
    stopping = true;
    stop.resolve();
    return finished;
  };
}

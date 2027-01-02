import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { zip } from './runner-zip.js';

const mode = option => typeof option === 'string' ? option : option?.mode;
const options = option => typeof option === 'object' ? option : {};
const records = (value, retry) => value === 'on' || value === 'retain-on-failure' || value === 'retain-on-failure-and-retries'
  || value === 'on-first-retry' && retry === 1 || value === 'on-all-retries' && retry > 0
  || value === 'retain-on-first-failure' && retry === 0;
const retains = (value, failed, retry) => !value.startsWith('retain-') || failed || value === 'retain-on-failure-and-retries' && retry > 0;

export function testArtifacts(info, screenshot, trace, video) {
  const screenshotMode = mode(screenshot), traceMode = mode(trace), videoMode = mode(video);
  const captureScreenshot = screenshotMode === 'on' || screenshotMode === 'only-on-failure' || screenshotMode === 'on-first-failure' && info.retry === 0;
  const captureTrace = records(traceMode, info.retry);
  const captureVideo = records(videoMode, info.retry);
  if (!captureScreenshot && !captureTrace && !captureVideo) return;
  const videos = new Set();
  const traces = [];
  const startTime = performance.now();
  const wallTime = Date.now();
  let screenshotCount = 0;
  const attach = (name, path, contentType) => info.addAttachment({ name, path, contentType });
  const start = async tracing => {
    await tracing.start({ screenshots: true, snapshots: true, sources: true, ...options(trace), title: info.title });
    tracing.collectOnStop(files => traces.push(files));
  };
  return {
    recordVideo: captureVideo ? { dir: info.outputDir, size: options(video).size } : undefined,
    async context(context) {
      if (captureVideo) {
        const addVideo = page => { if (page.video()) videos.add(page.video()); };
        context.on('page', addVideo);
        context.pages().forEach(addVideo);
      }
      if (captureTrace) await start(context.tracing);
    },
    async request(request) {
      if (captureTrace) await start(request.tracing);
    },
    async screenshots(context, failed) {
      if (!captureScreenshot || screenshotMode !== 'on' && !failed) return;
      const prefix = failed ? 'test-failed-' : 'test-finished-';
      const { mode: _, ...settings } = options(screenshot);
      for (const page of context.pages()) {
        const path = info.outputPath(prefix + ++screenshotCount + '.png');
        try { await page.screenshot({ caret: 'initial', timeout: 5_000, ...settings, type: 'png', path }); }
        catch { continue; }
        attach('screenshot', path, 'image/png');
      }
    },
    async finish(failed) {
      let ordinal = 0;
      const videoResults = await Promise.allSettled([...videos].map(async recording => {
        try {
          if (retains(videoMode, failed, info.retry)) {
            const number = ++ordinal;
            const path = info.outputPath(number === 1 ? 'video.webm' : 'video-' + (number - 1) + '.webm');
            await recording.saveAs(path);
            attach('video', path, 'video/webm');
          }
        } finally { await recording.delete(); }
      }));
      if (captureTrace && retains(traceMode, failed, info.retry)) {
        const files = new Map();
        for (const [index, trace] of traces.entries()) {
          for (const [name, data] of trace) files.set(name.startsWith('trace.') ? index + '-' + name : name, data);
        }
        const attachments = [];
        if (options(trace).attachments !== false) {
          for (const { name, path, body, contentType } of info.attachments) {
            const content = body !== undefined ? Buffer.from(body) : path && await readFile(path).catch(() => undefined);
            if (!content) continue;
            const file = 'attachments/' + createHash('sha1').update(content).digest('hex');
            files.set(file, content);
            attachments.push({ name, contentType, file });
          }
        }
        const stepId = 'test';
        const events = [
          { type: 'context-options', version: 10, origin: 'testRunner', browserName: '', playwrightVersion: '1.66.1',
            platform: process.platform, sdkLanguage: 'javascript', options: {}, wallTime, monotonicTime: startTime },
          { type: 'before', callId: stepId, startTime, title: info.title, class: 'Test', method: 'test', params: {},
            stack: [{ file: info.file, line: info.line, column: info.column }] },
          { type: 'after', callId: stepId, endTime: performance.now(), attachments },
        ];
        files.set('test.trace', Buffer.from(events.map(event => JSON.stringify(event)).join('\n')));
        const path = info.outputPath('trace.zip');
        await writeFile(path, zip(files));
        attach('trace', path, 'application/zip');
      }
      const error = videoResults.find(result => result.status === 'rejected');
      if (error) throw error.reason;
    },
  };
}

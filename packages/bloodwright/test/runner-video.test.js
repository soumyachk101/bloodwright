import { test } from 'node:test';
import { passesOnBothTools } from './fixtures/both-tools.js';

const chrome = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !chrome && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 90_000 };

test('video paths are immediate and copies wait for playable per-page recordings', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { readFile, stat } from 'node:fs/promises';
  import { isAbsolute } from 'node:path';
  import { test } from '@playwright/test';
  test('automatic recording', async ({ browser, page }) => {
    assert.equal(page.video(), null);
    const context = await browser.newContext({ recordVideo: { dir: 'automatic', size: { width: 160, height: 120 } }, viewport: { width: 320, height: 240 } });
    try {
      const first = await context.newPage();
      const second = await context.newPage();
      await first.setContent('<body style="background:red">First');
      await second.setContent('<body style="background:blue">Second');
      const video = first.video();
      const firstPath = await video.path();
      const secondPath = await second.video().path();
      assert.equal(first.video(), video);
      assert.ok(isAbsolute(firstPath));
      assert.notEqual(firstPath, secondPath);
      let saved = false;
      const save = video.saveAs('copies/nested/first.webm').then(() => { saved = true; });
      await first.waitForTimeout(200);
      assert.equal(saved, false);
      await first.close();
      await save;
      const bytes = await readFile('copies/nested/first.webm');
      assert.deepEqual(bytes, await readFile(firstPath));
      const metadata = await page.evaluate(async data => {
        const video = document.createElement('video');
        const loaded = new Promise((resolve, reject) => {
          video.onloadeddata = () => resolve([video.videoWidth, video.videoHeight]);
          video.onerror = () => reject(new Error(video.error.message));
        });
        video.src = 'data:video/webm;base64,' + data;
        return loaded;
      }, bytes.toString('base64'));
      assert.deepEqual(metadata, [160, 120]);
      await context.close();
      assert.ok((await stat(secondPath)).size > 0);
      await video.delete();
      await assert.rejects(stat(firstPath), { code: 'ENOENT' });
      assert.ok((await stat('copies/nested/first.webm')).size > 0);
    } finally { await context.close(); }
  });
`, chrome));

test('screencast streams JPEG frames and disposes recordings and overlays', live, t => passesOnBothTools(t, `
  import assert from 'node:assert/strict';
  import { readFile } from 'node:fs/promises';
  import { test } from '@playwright/test';
  test('manual recording and overlays', async ({ page }) => {
    await page.setContent('<button>Go</button>');
    const cast = page.screencast;
    await cast.stop();
    await assert.rejects(cast.start({ fps: 0 }), /fps/);
    let resolveFrame;
    const firstFrame = new Promise(resolve => { resolveFrame = resolve; });
    const recording = await cast.start({
      path: 'casts/nested/manual.webm', size: { width: 160, height: 120 }, quality: 65, fps: 15,
      onFrame: async frame => { resolveFrame(frame); },
    });
    try {
      await assert.rejects(cast.start(), /already started/);
      const frame = await firstFrame;
      assert.deepEqual([...frame.data.subarray(0, 3)], [255, 216, 255]);
      assert.ok(frame.viewportWidth > 0 && frame.viewportHeight > 0 && frame.timestamp > 0);
      const actions = await cast.showActions({ cursor: 'none', duration: 25, position: 'bottom', style: { title: 'color: red' } });
      await page.getByRole('button').click();
      await actions.dispose();
      await cast.hideActions();
      const overlay = await cast.showOverlay('<b style="font-size:40px">Overlay</b>');
      const shown = await page.screenshot();
      await cast.hideOverlays();
      const hidden = await page.screenshot();
      assert.notDeepEqual(shown, hidden);
      await cast.showOverlays();
      assert.deepEqual(await page.screenshot(), shown);
      await overlay[Symbol.asyncDispose]();
      assert.deepEqual(await page.screenshot(), hidden);
      await cast.showChapter('Chapter', { description: 'Description', duration: 50 });
    } finally { await recording[Symbol.asyncDispose](); }
    assert.deepEqual([...(await readFile('casts/nested/manual.webm')).subarray(0, 4)], [26, 69, 223, 163]);
    await cast.stop();
    await (await cast.start()).dispose();
    await cast.start({ path: 'casts/manual.mp4', size: { width: 160, height: 120 } });
    await page.waitForTimeout(200);
    await cast.stop();
    assert.equal((await readFile('casts/manual.mp4')).toString('ascii', 4, 8), 'ftyp');
  });
`, chrome));

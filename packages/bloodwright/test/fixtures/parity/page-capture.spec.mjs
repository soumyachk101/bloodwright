import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { inflateSync } from 'node:zlib';
import { test } from '@playwright/test';

const dimensions = png => [png.readUInt32BE(16), png.readUInt32BE(20)];
const pixels = (page, png, points) => page.evaluate(async ({ data, points }) => {
  const image = new Image();
  image.src = 'data:image/png;base64,' + data;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext('2d');
  context.drawImage(image, 0, 0);
  return points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
}, { data: png.toString('base64'), points });

test.use({ viewport: { width: 160, height: 120 }, deviceScaleFactor: 2 });

test('captures viewport or document clips at the requested scale', async ({ page }) => {
  assert.deepEqual(dimensions(await page.screenshot()), [320, 240]);
  await page.setContent('<style>body{margin:0}div{height:400px;background:linear-gradient(red 50%,blue 50%)}</style><div></div>');
  assert.deepEqual(dimensions(await page.screenshot({ fullPage: true, scale: 'css' })), [160, 400]);
  await page.evaluate(() => scrollTo(0, 210));
  const viewport = await page.screenshot({ clip: { x: -10, y: 0, width: 70, height: 40 }, scale: 'css' });
  assert.deepEqual(dimensions(viewport), [60, 40]);
  assert.deepEqual(await pixels(page, viewport, [[0, 0]]), [[0, 0, 255, 255]]);
  const document = await page.screenshot({ fullPage: true, clip: { x: 150, y: 0, width: 40, height: 10 }, scale: 'device' });
  assert.deepEqual(dimensions(document), [20, 20]);
  assert.deepEqual(await pixels(page, document, [[0, 0]]), [[255, 0, 0, 255]]);
  await assert.rejects(page.screenshot({ clip: { x: 160, y: 0, width: 10, height: 10 } }), /outside/);
  await assert.rejects(page.screenshot({ clip: { x: 0, y: 0, width: 0, height: 10 } }), /width/);
});

test('writes PNG or JPEG and validates path and quality', async ({ page }, info) => {
  await page.setContent('<style>body{background:conic-gradient(red,yellow,lime,aqua,blue,magenta,red)}</style>');
  const path = join(info.outputDir, 'nested', 'capture.jpeg');
  const jpeg = await page.screenshot({ path, quality: 5 });
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.deepEqual(await readFile(path), jpeg);
  assert.ok((await page.screenshot({ type: 'jpeg', quality: 95 })).length > jpeg.length);
  const pngPath = join(info.outputDir, 'other', 'capture.bin');
  const png = await page.screenshot({ path: pngPath, type: 'png' });
  assert.deepEqual(dimensions(png), [320, 240]);
  assert.deepEqual(await readFile(pngPath), png);
  await assert.rejects(page.screenshot({ path: join(info.outputDir, 'invalid.txt') }), /mime type/);
  await assert.rejects(page.screenshot({ quality: 10 }), /quality/);
  await assert.rejects(page.screenshot({ type: 'jpeg', quality: 101 }), /quality/);
});

test('restores temporary style, background, masks and caret', async ({ page }) => {
  await page.setContent(`<style>
    body{margin:0;height:300px}
    .mask{position:absolute;left:0;top:0;width:20px;height:20px;background:red}
    .mask+.mask{top:200px}
    #styled{position:absolute;left:30px;top:0;width:20px;height:20px;background:blue}
    input{position:absolute;top:30px;caret-color:lime}
  </style><div class=mask></div><div class=mask></div><div id=styled></div><input>`);
  await page.locator('input').focus();
  await page.evaluate(() => {
    window.caretDuringPreparation = [];
    const input = document.querySelector('input');
    new MutationObserver(entries => {
      window.caretDuringPreparation.push(...entries.map(({ oldValue }) => oldValue ?? ''));
    }).observe(input, { attributeFilter: ['style'], attributeOldValue: true });
  });
  const normal = await page.screenshot({ fullPage: true, scale: 'css', caret: 'initial' });
  const decorated = await page.screenshot({
    fullPage: true, scale: 'css', omitBackground: true, mask: [page.locator('.mask'), page.locator('.missing')],
    maskColor: '#00ff00', style: '#styled{background:yellow}', caret: 'hide',
  });
  const points = [[5, 5], [5, 205], [35, 5], [100, 5]];
  assert.deepEqual(await pixels(page, decorated, points), [[0, 255, 0, 255], [0, 255, 0, 255], [255, 255, 0, 255], [0, 0, 0, 0]]);
  assert.deepEqual(await pixels(page, normal, points), [[255, 0, 0, 255], [255, 0, 0, 255], [0, 0, 255, 255], [255, 255, 255, 255]]);
  assert.ok((await page.evaluate(() => window.caretDuringPreparation)).some(value => value.includes('transparent')));
  assert.equal(await page.locator('input').evaluate(input => getComputedStyle(input).caretColor), 'rgb(0, 255, 0)');
  assert.equal(await page.locator('style').count(), 1);
  assert.deepEqual(await pixels(page, await page.screenshot({ fullPage: true, scale: 'css' }), points), await pixels(page, normal, points));
  const element = await page.locator('#styled').screenshot({ scale: 'css' });
  assert.deepEqual(await pixels(page, element, [[5, 5]]), [[0, 0, 255, 255]]);
});

test('fast-forwards finite animations and restores infinite animations', async ({ page }) => {
  await page.setContent(`<style>
    @keyframes move{to{transform:translateX(80px)}}
    .animate{width:20px;height:20px;animation:move 120s infinite;background:red}
    #fade{width:20px;height:20px;background:blue;transition:opacity 120s}
  </style><div class=animate></div><div id=fade></div><div id=api></div>`);
  await page.evaluate(() => {
    const fade = document.getElementById('fade');
    getComputedStyle(fade).opacity;
    fade.style.opacity = '0.25';
    window.animation = document.getElementById('api').animate([{ opacity: 1 }, { opacity: 0 }], 120_000);
  });
  await page.screenshot({ animations: 'allow' });
  assert.equal(await page.evaluate(() => window.animation.playState), 'running');
  assert.deepEqual(await page.screenshot({ animations: 'disabled' }), await page.screenshot({ animations: 'disabled' }));
  assert.deepEqual(await page.evaluate(() => [
    window.animation.playState,
    document.querySelector('.animate').getAnimations()[0].playState,
    getComputedStyle(document.getElementById('fade')).opacity,
  ]), ['finished', 'running', '0.25']);
});

test('times out waiting for a font and restores screenshot changes', async ({ page }) => {
  const requested = Promise.withResolvers();
  await page.route('**/pending.woff2', route => { requested.resolve(route); });
  await page.evaluate(() => {
    const font = new FontFace('pending', 'url(http://example.test/pending.woff2)');
    document.fonts.add(font);
    void font.load().catch(() => {});
  });
  const route = await requested.promise;
  try {
    page.setDefaultTimeout(100);
    await assert.rejects(page.screenshot({ style: 'body{color:red}' }), /Timeout 100ms exceeded/);
  } finally {
    await route.abort();
  }
  assert.deepEqual(dimensions(await page.screenshot({ timeout: 0 })), [320, 240]);
  assert.equal(await page.locator('style').count(), 0);
});

const mediaBox = pdf => /\/MediaBox\s*\[0 0 ([\d.]+) ([\d.]+)\]/.exec(pdf.toString('latin1')).slice(1).map(Number);
const pageCount = pdf => [...pdf.toString('latin1').matchAll(/\/Type \/Page\b/g)].length;
const content = pdf => Array.from(pdf.toString('latin1').matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g), ([, bytes]) => {
  try { return inflateSync(Buffer.from(bytes, 'latin1')).toString(); } catch { return ''; }
}).find(part => part.includes(' re'));

test('prints default PDF, named formats and custom CSS units', async ({ page }) => {
  const empty = await page.pdf();
  assert.equal(empty.subarray(0, 4).toString(), '%PDF');
  assert.deepEqual(mediaBox(empty), [612, 792]);
  for (const [format, width, height] of [
    ['Letter', 8.5, 11], ['Legal', 8.5, 14], ['Tabloid', 11, 17], ['Ledger', 17, 11],
    ['A0', 33.1, 46.8], ['A1', 23.4, 33.1], ['A2', 16.54, 23.4], ['A3', 11.7, 16.54],
    ['a4', 8.27, 11.7], ['A5', 5.83, 8.27], ['A6', 4.13, 5.83],
  ]) {
    const box = mediaBox(await page.pdf({ format, width: '1in', height: '1in' }));
    assert.ok(Math.abs(box[0] - width * 72) < 2 && Math.abs(box[1] - height * 72) < 2, format + ': ' + box);
  }
  assert.deepEqual(mediaBox(await page.pdf({ width: 384, height: '5in', landscape: true })), [360, 288]);
  assert.deepEqual(mediaBox(await page.pdf({ width: '384px', height: '5in' })), [288, 360]);
  assert.ok(mediaBox(await page.pdf({ width: '10cm', height: '100mm' })).every(size => Math.abs(size - 283.5) < 2));
  await assert.rejects(page.pdf({ format: 'Unknown' }), /Unknown paper format/);
  await assert.rejects(page.pdf({ width: '4em' }), /Failed to parse parameter/);
});

test('prints the chosen range with headers, margins, tagged outline and CSS size', async ({ page }, info) => {
  await page.setContent(`<style>
    @page{size:4in 5in}
    section+section{break-before:page}
    section{height:100px;background:red}
  </style><section><h1>One</h1></section><section><h1>Two</h1></section>`);
  assert.equal(pageCount(await page.pdf()), 2);
  const path = join(info.outputDir, 'nested', 'print.pdf');
  const options = {
    scale: 0.75, landscape: true, pageRanges: '1', displayHeaderFooter: true,
    headerTemplate: '<span>Custom header</span>', footerTemplate: '<span>Custom footer</span>',
    margin: { top: '1cm', right: '0.5in', bottom: '10mm', left: 48 },
    printBackground: true, preferCSSPageSize: true, outline: true, tagged: true,
  };
  const pdf = await page.pdf({ ...options, path });
  assert.deepEqual(await readFile(path), pdf);
  assert.deepEqual(mediaBox(pdf), [288, 360]);
  assert.equal(pageCount(pdf), 1);
  assert.match(pdf.toString('latin1'), /\/StructTreeRoot\b/);
  assert.match(pdf.toString('latin1'), /\/Outlines\b/);
  for (const changed of [
    { displayHeaderFooter: false }, { scale: 1 }, { margin: {} }, { printBackground: false },
    { headerTemplate: '<span>Other header</span>' }, { footerTemplate: '<span>Other footer</span>' },
  ]) {
    assert.notEqual(content(await page.pdf({ ...options, ...changed })), content(pdf), JSON.stringify(changed));
  }
  await assert.rejects(page.pdf({ pageRanges: '3' }), /page range|exceeds/i);
});

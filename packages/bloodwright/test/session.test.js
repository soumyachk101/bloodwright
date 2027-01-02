import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SessionManager } from 'bloodwright-core/session';

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const live = { skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests', timeout: 30_000 };

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

test('stitches cross-site iframe snapshots and routes actions to their refs', live, async (t) => {
  const nested = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end('<!doctype html><button onclick="this.textContent = &quot;Nested clicked&quot;">Nested action</button>'));
  const child = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><label>SSO code <input></label>
      <button onclick="document.querySelector('output').textContent = document.querySelector('input').value">Confirm code</button>
      <output>Waiting for code</output><br><iframe title="Nested frame" src="${nested}"></iframe>`));
  // Chrome isolates sites rather than origins, so a port change alone would not force an OOPIF.
  const crossSite = child.replace('127.0.0.1', 'localhost');
  const url = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><h1>Outside iframe</h1><main>
      <iframe title="Sign-in frame" style="margin:45px 0 0 140px;width:550px;height:290px" src="${crossSite}"></iframe>
    </main>`));
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url, engine: 'chromium', executablePath });
  const { text } = await manager.snapshot();
  const lines = text.split('\n');
  const frame = lines.find(line => line.includes('Iframe "Sign-in frame"'));
  assert.ok(frame, text);
  const ref = (role, name) => {
    const line = lines.find(line => line.includes(`- ${role} "${name}"`));
    assert.ok(line?.match(/^ +/)[0].length > frame.match(/^ +/)[0].length, text);
    return '@' + line.match(/\[ref=(e\d+)\]/)[1];
  };
  const input = ref('textbox', 'SSO code');
  const confirm = ref('button', 'Confirm code');
  const nestedAction = ref('button', 'Nested action');
  await manager.fill({ target: input, value: 'accepted' });
  await manager.press({ target: input, key: 'End' });
  await manager.type({ target: input, text: '!' });
  await manager.click({ target: confirm });
  await manager.click({ target: nestedAction });
  const updated = (await manager.snapshot({ selector: 'main' })).text;
  assert.match(updated, /status: "accepted!"/);
  assert.match(updated, /button "Nested clicked"/);
  assert.doesNotMatch((await manager.snapshot({ selector: 'h1' })).text, /Confirm code|Nested clicked/);
  await manager.eval({ expression: 'document.querySelector("iframe").remove()' });
  assert.doesNotMatch((await manager.snapshot()).text, /Confirm code|Nested clicked/);
  await assert.rejects(manager.click({ target: confirm }), /Unknown ref/);
});

test('force permits a batch to click a visible disabled target', live, async (t) => {
  const url = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end('<button disabled>Disabled</button><button hidden>Hidden</button>'));
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url, engine: 'chromium', executablePath });
  await assert.rejects(manager.click({ target: 'button[disabled]', timeout: 100 }), /waiting for target to be enabled/);
  const forced = await manager.batch('default', {
    steps: [{ action: 'click', target: 'button[disabled]', force: true, timeout: 100 }],
  });
  assert.equal(forced.stepsCompleted, 1);
  assert.deepEqual(forced.results.map(step => step.outcome.status), ['succeeded']);
  await assert.rejects(manager.click({ target: 'button[hidden]', force: true, timeout: 100 }), /waiting for target to be visible/);
  assert.match((await manager.batch('default', {
    steps: [{ action: 'click', target: 'button[disabled]', force: 'true' }],
  })).error, /Batch click force must be a boolean/);
});

test('fuses post-action snapshots, scopes by CSS and viewport, and invalidates mismatched baselines', live, async (t) => {
  const url = await serve(t, (request, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end(request.url === '/next' ? '<h1>Next page</h1>' : `<!doctype html><h1>Outside</h1><main id="scope">
      <button onclick="requestAnimationFrame(() => { document.querySelector('output').textContent = 'Changed'; })">Go</button>
      <output>Waiting</output><select aria-label="Choice"><option>A</option><option>B</option></select>
      <button style="position:absolute;top:4000px">Far away</button>
    </main>`));
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  const scope = { selector: '#scope', viewportOnly: true };
  const { snapshot: opened } = await manager.open({ url, engine: 'chromium', executablePath, snapshot: 'diff', ...scope });
  assert.equal(opened.isDiff, false);
  assert.match(opened.text, /Waiting/);
  assert.doesNotMatch(opened.text, /Outside|Far away/);
  assert.match((await manager.snapshot({ selector: '#scope' })).text, /Far away/);
  await assert.rejects(manager.snapshot({ selector: '#missing' }), /did not match/);
  assert.equal((await manager.snapshot({ ...scope, diff: true })).isDiff, false);
  const { snapshot: clicked } = await manager.click({ target: 'button:first-of-type', snapshot: 'diff', ...scope });
  assert.equal(clicked.isDiff, true);
  assert.match(clicked.text, /\+ .*Changed/);
  assert.match(clicked.text, /- .*Waiting/);
  assert.equal((await manager.snapshot({ ...scope, diff: true })).text, '(no changes)');
  const { snapshot: selected, values } = await manager.select({ target: 'select', value: 'B', snapshot: 'full' });
  assert.deepEqual(values, ['B']);
  assert.match(selected.text, /option "B" \[ref=e\d+\] \[selected\]/);
  const { snapshot: navigated } = await manager.open({ url: url + '/next', snapshot: 'diff' });
  assert.equal(navigated.isDiff, true);
  assert.match(navigated.text, /\+ .*Next page/);
  const budget = await manager.snapshot({ maxChars: 8 });
  assert.equal(budget.truncated, true);
  assert.ok(budget.text.length <= 8);
  assert.equal(budget.refsCount, 0);
  await assert.rejects(manager.click({ target: '@e1' }), /Unknown ref/);
  await assert.rejects(manager.reload({ snapshot: 'other' }), /Invalid snapshot mode/);
});

test('batches work atomically, with ordered results and explicit failure policy', live, async (t) => {
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  const url = 'data:text/html,<label>Input <input></label>';
  const empty = await manager.batch(undefined, { steps: [] });
  assert.deepEqual(empty, { stepsCompleted: 0, results: [], outcome: {
    status: 'succeeded', retrySafe: false, evidence: { action: 'batch', dispatched: false },
  } });
  await assert.rejects(manager.batch(undefined, { steps: 'invalid' }), /must be an array/);
  const { snapshot } = await manager.open({ url, engine: 'chromium', executablePath, snapshot: 'full' });
  const [, input] = snapshot.text.match(/textbox "Input" \[ref=(e\d+)\]/);
  const work = manager.batch('default', { steps: [
    { action: 'fill', target: '@' + input, value: 'one' },
    { action: 'wait', target: 30 },
    { action: 'type', target: 'input', text: 'two' },
  ], snapshot: 'diff' });
  const queued = manager.fill({ target: 'input', value: 'later' });
  const result = await work;
  assert.equal(result.stepsCompleted, 3, JSON.stringify(result));
  assert.deepEqual(result.results.map(step => step.outcome.status), ['succeeded', 'succeeded', 'succeeded']);
  assert.deepEqual(result.results.map(step => step.outcome.evidence.dispatched), [true, false, true]);
  assert.equal(result.outcome.evidence.dispatched, true);
  assert.equal(result.snapshot.isDiff, true);
  assert.match(result.snapshot.text, /\+ .*value="onetwo"/);
  await queued;

  const steps = [{ action: 'click', target: '@e99' }, { action: 'fill', target: 'input', value: 'continued' }];
  const failed = await manager.batch('default', { steps, snapshot: 'full' });
  const { outcome: failedOutcome, results: failedSteps, ...failure } = failed;
  assert.deepEqual(failure, {
    stepsCompleted: 0, stepIndex: 0, action: 'click', error: 'Unknown ref: e99; take a snapshot first',
  });
  assert.equal(failedOutcome.retrySafe, true);
  assert.equal(failedSteps[0].outcome.status, 'failed');
  assert.equal((await manager.eval({ expression: 'document.querySelector("input").value' })).value, 'later');
  const continued = await manager.batch('default', { steps, stopOnError: false, snapshot: 'full' });
  assert.equal(continued.stepsCompleted, 1);
  assert.equal(continued.results[0].stepIndex, 0);
  assert.equal(continued.results[1].outcome.status, 'succeeded');
  assert.equal(continued.outcome.retrySafe, false);
  assert.match(continued.snapshot.text, /value="continued"/);
  const rejected = await manager.batch('default', { steps: [{ action: 'eval' }] });
  assert.match(rejected.error, /Unknown batch action/);
  const malformed = await manager.batch('default', { stopOnError: false, steps: [
    { action: 'fill', target: 'input' }, { action: 'type', target: 'input', text: false },
    { action: 'open' }, { action: 'click' }, { action: 'press' }, { action: 'press', key: 'Enter', target: 5 },
    { action: 'hover' }, { action: 'select', target: 'input' }, { action: 'wait' },
  ] });
  assert.equal(malformed.stepsCompleted, 0);
  assert.deepEqual(malformed.results.map(({ error }) => error), [
    'Batch fill requires a string value', 'Batch type requires a string text', 'Batch open requires a string url',
    'Batch click requires a string target', 'Batch press requires a string key', 'Batch press target must be a string',
    'Batch hover requires a string target', 'Batch select requires a string value', 'Batch wait requires a string or numeric target',
  ]);
  assert.equal((await manager.eval({ expression: 'document.querySelector("input").value' })).value, 'continued');
});

test('preserves completed action and batch results when a click removes its snapshot scope', live, async (t) => {
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  const url = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
    .end('<div id="scope"><button onclick="this.parentElement.remove()">Remove</button></div>'));
  const selector = '#scope';
  await manager.open({ url, engine: 'chromium', executablePath, snapshot: 'full', selector });
  const clicked = await manager.click({ target: 'button', snapshot: 'diff', selector });
  assert.equal(clicked.outcome.status, 'succeeded');
  assert.equal(clicked.snapshotError, 'Snapshot selector did not match: #scope');
  await manager.open({ url, snapshot: 'full', selector });
  const batched = await manager.batch('default', { steps: [{ action: 'click', target: 'button' }], snapshot: 'diff', selector });
  assert.equal(batched.stepsCompleted, 1);
  assert.deepEqual(batched.results.map(step => step.outcome.status), ['succeeded']);
  assert.equal(batched.snapshotError, 'Snapshot selector did not match: #scope');
  await assert.rejects(manager.snapshot({ selector }), /Snapshot selector did not match/);
});

test('blocks media before navigation without blocking scripts, and allows opt-out', live, async (t) => {
  const requested = [];
  const url = await serve(t, (request, response) => {
    requested.push(request.url);
    if (request.url === '/app.js?version=logo.svg') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' }).end('document.title = "JS loaded";');
    } else if (request.url === '/preview') {
      response.writeHead(200, { 'Content-Type': 'image/svg+xml' })
        .end('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>');
    } else {
      response.writeHead(200, { 'Content-Type': 'text/html' })
        .end('<img src="/preview"><script src="/app.js?version=logo.svg"></script>');
    }
  });
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  assert.equal((await manager.open({ url, engine: 'chromium', executablePath, blockMedia: true, capture: true })).title, 'JS loaded');
  assert.equal((await manager.newTab({ url })).title, 'JS loaded');
  assert.equal(requested.includes('/app.js?version=logo.svg'), true);
  assert.equal(requested.includes('/preview'), false);
  await manager.open({ url, blockMedia: false });
  assert.equal(requested.includes('/preview'), true);
});

for (const driver of ['direct', 'playwright']) {
  test(`${driver} driver keeps the viewport and color scheme in every tab and after a relaunch`, live, async (t) => {
    const url = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<!doctype html><meta name="viewport" content="width=device-width"><body><a href="/" target="_blank">Popup</a><script>
        const emulated = () => [innerWidth, innerHeight, matchMedia("(prefers-color-scheme: dark)").matches].join();
        document.title = emulated();
        addEventListener('resize', () => { document.title = emulated(); });
        matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { document.title = emulated(); });
        const measurements = new BroadcastChannel('measurements');
        measurements.onmessage = ({ data }) => {
          if (data === 'measure') measurements.postMessage(emulated());
        };
      </script>`));
    const manager = new SessionManager({ driver });
    t.after(() => manager.closeAll());
    const emulated = async () => (await manager.eval({ expression: 'emulated()' })).value;
    await manager.open({ url, engine: 'chromium', executablePath });

    for (const [width, height, colorScheme] of [[390, 844, 'dark'], [1280, 720, 'light']]) {
      const expected = [width, height, colorScheme === 'dark'].join();
      await manager.newTab({ url });
      assert.equal((await manager.resize({ width, height })).tabIndex, 1);
      await manager.emulateMedia({ colorScheme });
      assert.equal(await emulated(), expected);
      assert.equal((await manager.eval({ expression: `new Promise(resolve => {
        const timeout = setTimeout(() => resolve(null), 3000);
        measurements.onmessage = ({ data }) => { clearTimeout(timeout); resolve(data); };
        measurements.postMessage('measure');
      })` })).value, expected);
      const png = Buffer.from((await manager.screenshot()).base64, 'base64');
      assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [width, height]);

      assert.equal((await manager.open({ url: url.replace('127.0.0.1', 'localhost') })).title, expected);
      await manager.closeTab();
      assert.equal(await emulated(), expected);
      assert.equal((await manager.newTab({ url })).title, expected);

      await manager.click({ target: 'a' });
      while ((await manager.tabs()).tabs.length < 3) await delay(20);
      await manager.switchTab({ index: 2 });
      let title;
      for (let attempt = 0; attempt < 100 && title !== expected; attempt++) {
        title = (await manager.tabs()).tabs[2].title;
        if (title !== expected) await delay(20);
      }
      assert.equal(title, expected);
      await manager.wait({ target: 'a' });
      assert.equal(await emulated(), expected);

      const engine = colorScheme === 'dark' ? 'auto' : 'chromium';
      assert.equal((await manager.open({ url, engine, executablePath })).title, expected);
      assert.equal((await manager.tabs()).tabs.length, 1);
    }
  });

  test(`${driver} driver updates the color scheme in a loaded cross-site iframe`, live, async (t) => {
    const child = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<!doctype html><script>
        addEventListener('message', ({ source, origin }) => {
          source.postMessage(matchMedia('(prefers-color-scheme: dark)').matches, origin);
        });
      </script>`));
    const crossSite = child.replace('127.0.0.1', 'localhost');
    const url = await serve(t, (_, response) => response.writeHead(200, { 'Content-Type': 'text/html' })
      .end(`<!doctype html><iframe src="${crossSite}"></iframe>`));
    const manager = new SessionManager({ driver });
    t.after(() => manager.closeAll());
    await manager.open({ url, engine: 'chromium', executablePath });

    const prefersDark = async () => (await manager.eval({ expression: `new Promise(resolve => {
      const timeout = setTimeout(() => resolve(null), 3000);
      addEventListener('message', ({ data }) => { clearTimeout(timeout); resolve(data); }, { once: true });
      frames[0].postMessage('measure', ${JSON.stringify(crossSite)});
    })` })).value;
    await manager.emulateMedia({ colorScheme: 'light' });
    assert.equal(await prefersDark(), false);
    await manager.emulateMedia({ colorScheme: 'dark' });
    assert.equal(await prefersDark(), true);

    await manager.eval({ expression: `new Promise(resolve => {
      const previous = document.querySelector('iframe');
      const next = previous.cloneNode();
      next.onload = () => resolve();
      previous.replaceWith(next);
    })` });
    assert.equal(await prefersDark(), true);
    await manager.emulateMedia({ colorScheme: 'light' });
    assert.equal(await prefersDark(), false);
  });
}

test('rejects an invalid viewport or color scheme and keeps the last one', live, async (t) => {
  const manager = new SessionManager();
  t.after(() => manager.closeAll());
  await manager.open({ url: 'about:blank', engine: 'chromium', executablePath });
  await manager.resize({ width: 390, height: 844 });
  for (const size of [{ width: 0, height: 844 }, { width: 390.5, height: 844 }, { width: 390 }]) {
    await assert.rejects(manager.resize(size), /must be an integer/);
  }
  for (const colorScheme of ['light', 'dark']) {
    await manager.emulateMedia({ colorScheme });
    await assert.rejects(manager.emulateMedia({ colorScheme: 'sepia' }), /colorScheme must be light or dark/);
    await assert.rejects(manager.emulateMedia(), /colorScheme must be light or dark/);
    await manager.newTab();
    assert.equal((await manager.eval({
      expression: 'innerWidth + "," + matchMedia("(prefers-color-scheme: ' + colorScheme + ')").matches',
    })).value, '390,true');
  }
});

test('limits tabs by activation recency and supports a single active tab', live, async (t) => {
  const manager = new SessionManager({ maxTabs: 1 });
  t.after(() => manager.closeAll());
  const url = title => 'data:text/html,<title>' + title + '</title>';
  await assert.rejects(manager.open({ url: url('A'), maxTabs: 0 }), /maxTabs/);
  await manager.open({ url: url('A'), engine: 'chromium', executablePath, maxTabs: 3 });
  await manager.newTab({ url: url('B') });
  await manager.newTab({ url: url('C') });
  await manager.switchTab({ index: 0 });
  await assert.rejects(manager.newTab({ url: 'http://[', timeout: 1_000 }));
  assert.deepEqual((await manager.tabs()).tabs.map(tab => [tab.title, tab.active]), [['A', true], ['B', false], ['C', false]]);
  await manager.newTab({ url: url('D') });
  assert.deepEqual((await manager.tabs()).tabs.map(tab => [tab.title, tab.active]), [['A', false], ['C', false], ['D', true]]);
  await manager.open({ url: url('E'), maxTabs: 1 });
  assert.equal((await manager.tabs()).tabs.length, 1);
  await manager.newTab({ url: url('F') });
  assert.deepEqual((await manager.tabs()).tabs.map(tab => [tab.title, tab.active]), [['F', true]]);
});

test('retires only idle sessions, never sessions with queued or active work', live, async (t) => {
  const manager = new SessionManager({ idleTimeoutMs: 250 });
  t.after(() => manager.closeAll());
  const url = 'about:blank';
  await manager.open({ url, session: 'idle', engine: 'chromium', executablePath });
  await manager.open({ url, session: 'active', engine: 'chromium', executablePath });
  const waiting = manager.wait({ session: 'active', target: 500 });
  const queued = manager.status({ session: 'active' });
  await waiting;
  assert.equal((await queued).open, true);
  assert.deepEqual(manager.listSessions(), ['active']);
  const deadline = Date.now() + 5_000;
  while (manager.listSessions().length && Date.now() < deadline) await delay(25);
  assert.equal((await manager.status({ session: 'active' })).open, false);
  assert.throws(() => new SessionManager({ idleTimeoutMs: -1 }), /idleTimeoutMs/);
});

test('skips pre-aborted and queued session requests', async () => {
  const manager = new SessionManager();
  const controller = new AbortController();
  const reason = new Error('Request cancelled');
  const first = manager.status();
  const queued = manager.eval({ expression: 'document.title', signal: controller.signal });
  controller.abort(reason);
  await assert.rejects(queued, error => error === reason);
  await assert.rejects(manager.open({ url: 'about:blank', signal: controller.signal }),
    error => error.cause === reason && error.outcome.status === 'failed' && error.outcome.retrySafe);
  assert.equal((await first).open, false);
  assert.equal((await manager.status()).open, false);
});

test('uses per-tab refs and snapshots for real browser actions', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 30_000,
}, async (t) => {
  const manager = new SessionManager();
  const server = createServer((_, response) => response
    .writeHead(200, { 'Content-Type': 'text/html' })
    .end(`<!doctype html><title>Session fixture</title>
      <h1>Counter</h1>
      <button onclick="document.querySelector('output').textContent = 'Clicked'"
        onmouseenter="this.dataset.hovered = 'yes'">Add</button>
      <output>Waiting</output>
      <label>Name <input></label>
      <label>Color <select><option value="red">Red</option><option value="blue">Blue</option></select></label>`));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.after(() => manager.closeAll());
  const url = 'http://127.0.0.1:' + server.address().port;
  assert.deepEqual(manager.listSessions(), []);
  assert.equal((await manager.status()).open, false);
  await assert.rejects(manager.snapshot(), /No open session/);
  const { outcome, ...opened } = await manager.open({ url, executablePath, engine: 'chromium', timeout: 10_000 });
  assert.equal(outcome.status, 'succeeded');
  assert.deepEqual(opened, { session: 'default', url: url + '/', title: 'Session fixture', tabIndex: 0 });

  const initial = await manager.snapshot({ diff: true });
  assert.equal(initial.isDiff, false);
  assert.ok(initial.refsCount >= 4);
  const button = initial.text.match(/button "Add" \[ref=(e\d+)\]/)[1];
  const input = initial.text.match(/textbox "Name" \[ref=(e\d+)\]/)[1];
  const select = initial.text.match(/combobox "Color" \[ref=(e\d+)\]/)[1];
  await assert.rejects(manager.click({ target: '@e999' }), /Unknown ref/);
  await manager.hover({ target: '@' + button });
  assert.deepEqual(await manager.eval({ expression: 'document.querySelector("button").dataset.hovered' }), { value: 'yes' });
  await manager.click({ target: '@' + button });
  await manager.fill({ target: '@' + input, value: 'Ada' });
  await manager.type({ target: input, text: '!' });
  await manager.press({ target: input, key: 'Backspace' });
  assert.equal((await manager.text({ target: button })).text, 'Add');
  assert.deepEqual((await manager.select({ target: select, value: 'blue' })).values, ['blue']);
  assert.equal((await manager.text({ target: 'output' })).text, 'Clicked');
  await manager.wait({ target: '@' + button, timeout: 1_000 });
  await manager.wait({ target: 'output', timeout: 1_000 });
  await manager.wait({ target: 1 });

  const diff = await manager.snapshot({ diff: true });
  assert.equal(diff.isDiff, true);
  assert.equal(diff.changed, true);
  assert.match(diff.text, /\+ .*Clicked/);
  assert.match(diff.text, /\+ .*value="Ada"/);
  assert.equal((await manager.snapshot({ diff: true })).text, '(no changes)');
  assert.deepEqual(await manager.eval({ expression: 'document.querySelector("input").value' }), { value: 'Ada' });
  assert.match((await manager.screenshot()).base64, /^iVBORw0KGgo/);

  assert.equal((await manager.newTab({ url })).tabIndex, 1);
  assert.deepEqual((await manager.tabs()).tabs.map(tab => tab.active), [false, true]);
  await assert.rejects(manager.click({ target: button }), /Unknown ref/);
  assert.equal((await manager.snapshot({ diff: true })).isDiff, false);
  await manager.switchTab({ index: 0 });
  assert.equal((await manager.snapshot({ diff: true })).text, '(no changes)');
  assert.equal((await manager.closeTab({ index: 1 })).tabIndex, 1);
  await assert.rejects(manager.switchTab({ index: 1 }), /No tab/);
  await manager.open({ url });
  assert.equal((await manager.snapshot({ diff: true })).isDiff, false);
  assert.deepEqual(manager.listSessions(), ['default']);
  assert.equal((await manager.close()).closed, true);
  assert.equal((await manager.close()).closed, false);
});

test('relaunches on explicit browser changes and closes while evaluation is pending', {
  skip: !executablePath && 'Set BLOODWRIGHT_TEST_CHROME for live Chrome tests',
  timeout: 30_000,
}, async (t) => {
  const manager = new SessionManager();
  const { promise: evaluating, resolve: markEvaluating } = Promise.withResolvers();
  const server = createServer((request, response) => {
    response.end('fixture');
    if (request.url === '/evaluating') markEvaluating();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  t.after(() => manager.closeAll());
  const url = 'http://127.0.0.1:' + server.address().port;

  await manager.open({ url, executablePath, engine: 'chromium' });
  await manager.newTab();
  await manager.open({ url, engine: 'chromium' });
  assert.equal((await manager.tabs()).tabs.length, 2);
  await manager.open({ url, executablePath, engine: 'auto' });
  assert.equal((await manager.tabs()).tabs.length, 1);

  const pending = manager.eval({
    expression: 'fetch("/evaluating").then(() => new Promise(() => {}))',
  });
  const rejected = assert.rejects(pending, /closed/i);
  await evaluating;
  const queued = assert.rejects(manager.open({ url }), /Session closed/);
  await manager.closeAll();
  await Promise.all([rejected, queued]);
  assert.equal((await manager.status()).open, false);
});

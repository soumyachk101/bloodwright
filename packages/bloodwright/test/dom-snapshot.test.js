import assert from 'node:assert/strict';
import test from 'node:test';

import { launchDirectSession } from '../direct-session.js';
import { plainHtmlNodes } from '../dom-snapshot.js';
import { formatAriaTree } from '../snapshot.js';

const executablePath = process.env.BLOODWRIGHT_TEST_CHROME;
const options = { skip: !executablePath && 'set BLOODWRIGHT_TEST_CHROME', timeout: 120_000 };

const table = `<table><caption>Open support queue</caption>
  <thead><tr><th>Account</th><th>Status</th><th>Action</th><th></th></tr></thead>
  <tbody id="rows"><tr data-id="a"><th>Northstar</th><td id="status">Open</td><td><button>Edit Northstar ticket</button></td><td></td></tr>
  <tr hidden><th>Hidden</th><td>x</td><td><button>No</button></td></tr>
  <tr><td><button>A</button><button>B</button></td><td><a href="#">L</a>tail</td><td><span>a</span><span>b</span> <button disabled>Edit  svc</button> more </td><th>late</th></tr></tbody>
  <tfoot><tr><td>foot</td></tr></tfoot></table>`;

const plain = [
  '<h1>Title</h1>',
  '<header><p>Workspace</p></header><main><div><p>a</p></div><div><span>in span</span></div></main><footer><p>Demo</p></footer>',
  '<p>b <span>c</span> <strong>d</strong> <em>e</em> <b>f</b> <i>g</i> <code>h</code> <small>s</small></p><p>t <a href="#">l</a>, u</p><p>a<br>b</p>',
  '<style>p{width:40px}label{display:block}</style><p>wrap these words over lines </p><p>a <span> b</span> c</p><p><a href="#">x</a> <a href="#">y</a></p>',
  '<section><h2>S</h2><p>x · $24</p></section><article><h3>A</h3><button>Add</button></article><nav aria-label="Cats"><button>One</button> <button>Two</button></nav><div style="display:flex"><span>k</span><span style="display:block">blk</span></div><div>  lots   of\n  space  </div>',
  table,
  '<table><thead id="h"><tr><th>h</th></tr></thead><tbody class="c"><tr><td>a</td></tr></tbody><tbody id="x"><tr><td>b</td></tr></tbody></table><p><span id="s">s</span> <b class="c">t</b></p>',
  '<table><thead><tr><th>h</th></tr></thead><tbody><tr><td>a</td></tr></tbody></table><p><span>s</span> t</p><script>for (const node of document.querySelectorAll("tbody, span")) node.addEventListener("click", () => {})</script>',
  '<form><label>Full name <input required></label><label>Email <input type="email" value="a@b"></label><input type="checkbox"><input type="radio" name="r" checked><button aria-pressed="false">M</button><button aria-pressed="mixed">N</button><button aria-pressed="true">O</button><button disabled>S</button><button>  Multi\n <span>part</span>  </button></form>',
  '<label>before <input> after</label><input type="checkbox" placeholder="ignored">',
  '<label for="a">Sep</label> <input id="a" value="v  v"><input type="checkbox" checked><input type="submit" value="Go"><input type="button" value="Btn"><input type="submit"><input placeholder="Ph" value="x"><input type="search"><input type="tel"><input type="url"><textarea placeholder="tp">typed   text</textarea><textarea></textarea><input type="hidden" value="h">',
  '<h2>a<b>b</b> <small>c</small> <strong>d</strong></h2><a href="#">x <em>y</em></a><button aria-label="Named">vis</button><p role="alert">al</p><p role="status">s <b>t</b></p><div role="status"></div><button> </button><h3></h3><a href="#"></a>',
  '<section hidden><h2>Modal</h2><input><img alt=""></section><div style="display:none"><select></select></div><p>shown</p><div style="opacity:0">op</div><div style="height:0;overflow:hidden">clip</div><!--c--><template><b></b></template><noscript>n</noscript>',
  '',
];

// Each of these has to be left to Chrome.
const other = [
  '<ul><li>one</li></ul>',
  '<p>a <span> b</span> <span> </span>c</p>',
  '<select><option>a</option></select>',
  '<img alt="x" src="data:,">',
  '<iframe srcdoc="x"></iframe>',
  '<div role="button">x</div>',
  '<div tabindex="0">x</div>',
  '<div aria-hidden="true">x</div>',
  '<p contenteditable>x</p>',
  '<p title="t">x</p>',
  '<p style="visibility:hidden">x</p>',
  '<p style="text-transform:uppercase">x</p>',
  '<pre>  x</pre>',
  '<p style="white-space:pre">  x</p>',
  '<style>p::before{content:"+"}</style><p>x</p>',
  '<div style="display:contents"><p>x</p></div>',
  '<table><tr><td>layout</td></tr></table>',
  '<a>no href</a>',
  '<table><thead><tr><th>h</th></tr></thead><tfoot><tr><td>total</td></tr></tfoot><tbody><tr><td>row</td></tr></tbody></table>',
  '<table><tbody><tr><td>row</td></tr></tbody><thead><tr><th>h</th></tr></thead></table>',
  '<table><thead><tr><th>h</th></tr></thead><caption>cap</caption></table>',
  '<div style="display:flex;flex-direction:row-reverse;reading-flow:flex-visual"><button>1</button><button>2</button></div>',
  '<p>a<button style="display:block">b</button></p>',
  '<table><thead><tr><th>h</th></tr></thead><tbody><tr><th>a</th><td></td></tr></tbody></table>',
  '<a href="#">a <strong>b</strong> <small></small></a>',
  '<p>non\u00a0breaking</p>',
  '<p></p>',
  '<table><caption></caption><thead><tr><th>h</th></tr></thead></table>',
  '<textarea>two\n lines</textarea>',
  '<label><input type="checkbox"> Weekly</label>',
  '<p><span lang="fr">x</span></p>',
  '<input type="password" value="secret">',
  '<input type="number">',
  '<label style="display:none" for="h">Hidden name</label><input id="h">',
  '<button><div>block</div></button>',
  '<custom-element>x</custom-element>',
  '<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "closed" }).textContent = "s"</script>',
  '<input type="checkbox" id="c"><script>document.getElementById("c").indeterminate = true</script>',
];

async function open(t) {
  const browser = await launchDirectSession({ executablePath, engine: 'chromium' });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  return {
    context,
    page,
    load: (body, script) => page.goto('data:text/html;charset=utf-8,' + encodeURIComponent('<title> Fixture  page </title><body>' + body), {})
      .then(() => script && page.evaluate(script)),
  };
}

async function compare(page, label) {
  const nodes = await plainHtmlNodes(page);
  assert.ok(nodes, 'expected the fast path: ' + label);
  const { nodes: full } = await page.send('Accessibility.getFullAXTree');
  for (const interactive of [false, true]) {
    const actual = formatAriaTree(nodes, { interactive });
    const expected = formatAriaTree(full, { interactive });
    assert.equal(actual.text, expected.text, label);
    assert.deepEqual(actual.refs, expected.refs, label);
    assert.equal(actual.totalNodes, expected.totalNodes, label);
  }
}

test('the DOM snapshot path matches the accessibility tree on plain HTML', options, async (t) => {
  const { page, load } = await open(t);
  for (const body of plain) {
    await load(body);
    await compare(page, body);
  }
});

test('the DOM snapshot path follows focus, typed values and toggles', options, async (t) => {
  const { page, load } = await open(t);
  await load('<label>Name <input id="i"></label><input type="checkbox" id="c"><button id="b">B</button><a href="#" id="a">A</a>');
  for (const script of [
    'document.getElementById("b").focus()',
    'document.getElementById("a").focus()',
    'document.getElementById("c").click(); document.getElementById("c").focus()',
    'document.getElementById("i").value = "typed"; document.getElementById("i").focus()',
  ]) {
    await page.evaluate(script);
    await compare(page, script);
  }
});

test('the DOM snapshot path does not mark a background tab as focused', options, async (t) => {
  const { page, context, load } = await open(t);
  await load('<input autofocus><button>b</button>');
  await (await context.newPage()).goto('data:text/html,other', {});
  assert.equal(await page.evaluate('document.hasFocus()'), false);
  await compare(page, 'background tab');
});

test('the DOM snapshot path leaves everything else to Chrome', options, async (t) => {
  const { page, load } = await open(t);
  for (const body of other) {
    await load(body);
    assert.equal(await plainHtmlNodes(page), null, body);
  }
});

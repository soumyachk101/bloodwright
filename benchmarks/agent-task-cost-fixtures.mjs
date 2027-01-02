import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fixturePage, fixtures as shared } from './cli-mcp-fixtures.mjs';

/** @typedef {{ heading: string, markup: string, script: string }} Page */
/** @typedef {{ action: 'click' | 'fill' | 'read', role: string, name: string, value?: string, navigates?: boolean }} Step */
/** @typedef {{ name: string, goal: string, pages: Page[], steps: Step[], expected: object }} Task */

/** @param {string} name @param {string} [role] @param {boolean} [navigates] @returns {Step} */
const click = (name, role = 'button', navigates = false) => ({ action: 'click', role, name, navigates });
/** @param {string} name @param {string} [value] @param {string} [role] @returns {Step} */
const fill = (name, value, role = 'textbox') => ({ action: 'fill', role, name, value });

const { dashboard, store, settings } = shared;

/** @type {Task[]} */
export const tasks = [
  {
    name: dashboard.name, pages: [dashboard], expected: dashboard.expected,
    goal: 'Filter the support queue for Northstar. Open its ticket, mark it as Resolved, and save the ticket.',
    steps: [
      fill('Search tickets', 'Northstar', 'searchbox'), click('Edit Northstar ticket'),
      click('Mark as Resolved'), click('Save ticket'),
    ],
  },
  {
    name: store.name, pages: [store], expected: store.expected,
    goal: 'Filter the store to Camping, add one lantern and one camp mug, and place the order for Ada Example (ada@example.test) at 10 Pine Street.',
    steps: [
      click('Camping'), click('Add lantern to cart'), click('Add mug to cart'), click('Open cart'),
      fill('Full name', 'Ada Example'), fill('Email address', 'ada@example.test'),
      fill('Shipping address', '10 Pine Street'), click('Place order'),
    ],
  },
  {
    name: settings.name, pages: [settings], expected: settings.expected,
    goal: 'Enable Weekly digest, Project alerts, and Monthly summary. Switch to the Profile tab, set the display name to Ada Example and the team to Field Research, and save.',
    steps: [
      click('Weekly digest', 'checkbox'), click('Project alerts', 'checkbox'),
      click('Monthly summary', 'checkbox'), click('Profile', 'tab'),
      fill('Display name', 'Ada Example'), fill('Team', 'Field Research'), click('Save profile'),
    ],
  },
  {
    name: 'Modal Confirmation',
    goal: 'Dismiss the workspace notice, then archive the Fieldwork project and confirm the action.',
    pages: [{
      heading: 'Archive project',
      markup: `
        <aside id="banner" aria-label="Workspace notice" style="position:fixed; inset:0; background:white; padding:2rem">
          <p>Read the workspace notice before proceeding.</p><button id="dismiss">Dismiss notice</button>
        </aside>
        <button id="archive" disabled>Archive project</button>
        <dialog id="confirmation" aria-label="Archive confirmation">
          <p>Archive the Fieldwork project?</p><button id="confirm">Confirm archive</button>
        </dialog>`,
      script: `
        byId('dismiss').onclick = () => { byId('banner').hidden = true; byId('archive').disabled = false; };
        byId('archive').onclick = () => byId('confirmation').showModal();
        byId('confirm').onclick = () => {
          byId('confirmation').close();
          complete('Project archived', { archived: true, noticeDismissed: byId('banner').hidden });
        };`,
    }],
    steps: [click('Dismiss notice'), click('Archive project'), click('Confirm archive')],
    expected: { archived: true, noticeDismissed: true },
  },
  {
    name: 'Multi-page Handoff',
    goal: 'Follow the link to the handoff page, read the verification code shown there, then continue to the verification form and submit that code.',
    pages: [
      { heading: 'Start handoff', markup: '<a href="2">View verification code</a>', script: '' },
      {
        heading: 'Verification code: Q7M4',
        markup: '<a href="3">Continue to verification</a>',
        script: '',
      },
      {
        heading: 'Complete handoff',
        markup: `<form id="verification">
          <label>Verification code <input name="code" required></label>
          <button>Submit verification</button>
        </form>`,
        script: `
          byId('verification').onsubmit = event => {
            event.preventDefault();
            complete('Code submitted', { code: new FormData(event.currentTarget).get('code') });
          };`,
      },
    ],
    steps: [
      click('View verification code', 'link', true),
      { action: 'read', role: 'heading', name: 'Verification code: ' },
      click('Continue to verification', 'link', true), fill('Verification code'), click('Submit verification'),
    ],
    expected: { code: 'Q7M4' },
  },
];

export async function startFixtures() {
  let sequence = 0;
  /** @type {{ path: string, task: Task, visited: number[], completion: PromiseWithResolvers<unknown> } | undefined} */
  let active;
  const server = createServer(async (request, response) => {
    const trial = active;
    const path = request.url;
    if (!trial || !path?.startsWith(trial.path)) {
      response.writeHead(404).end();
      return;
    }
    const pageNumber = Number(path.slice(trial.path.length));
    const page = trial.task.pages[pageNumber - 1];
    if (request.method === 'GET' && page) {
      trial.visited.push(pageNumber);
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      response.end(fixturePage({ ...page, steps: [], name: trial.task.name, expected: {} }));
    } else if (request.method === 'POST' && pageNumber === trial.task.pages.length) {
      try {
        let body = '';
        for await (const chunk of request) {
          body += chunk;
          if (body.length > 4096) throw new Error('Oversized fixture completion');
        }
        trial.completion.resolve(JSON.parse(body));
        response.writeHead(204).end();
      } catch (error) {
        trial.completion.reject(error);
        response.writeHead(400).end();
      }
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', () => resolve(undefined)));
  const address = server.address();
  assert(address && typeof address !== 'string', 'Expected a TCP fixture address');

  return {
    /** @param {Task} task */
    prepare(task) {
      const trial = active = { path: `/${++sequence}/`, task, visited: [], completion: Promise.withResolvers() };
      void trial.completion.promise.catch(() => {});
      return {
        url: `http://127.0.0.1:${address.port}${trial.path}1`,
        async verify() {
          const cancel = new AbortController();
          try {
            const actual = await Promise.race([
              trial.completion.promise,
              delay(2_000, undefined, { signal: cancel.signal }).then(() => {
                throw new Error('Fixture did not report completion');
              }),
            ]);
            assert.deepEqual(actual, task.expected, 'Fixture completion payload');
            assert.deepEqual(trial.visited, task.pages.map((_, i) => i + 1), 'Fixture pages visited in order');
          } finally {
            cancel.abort();
          }
        },
      };
    },
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

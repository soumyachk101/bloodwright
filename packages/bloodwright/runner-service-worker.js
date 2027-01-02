import { EventEmitter } from 'node:events';
import { createHandle } from './runner-handles.js';
import { consoleMessage } from './runner-messages.js';
import { PageNetwork } from './runner-network.js';
import { PageRoutes } from './runner-route.js';
import { Worker } from './runner-worker.js';

/** Stands in for a page, so that the requests of a service worker are reported and routed like those of a page. */
class ServiceWorkerTraffic extends EventEmitter {
  #host;
  #network;
  #sessionId;
  #disposed = new AbortController();

  constructor(host, context, routes, serviceWorker, sessionId, errors) {
    super();
    this.#host = host;
    this.#sessionId = sessionId;
    this.serviceWorker = serviceWorker;
    this.options = host.options;
    this.#network = new PageNetwork(this, (event, value) => context.emit(event, value));
    this.routing = new PageRoutes(this, routes, (method, params) => host.sendTo(sessionId, method, params), { errors });
    this.request = context.request;
  }

  get closeReason() { return this.#host.closeReason; }
  get closedSignal() { return this.#disposed.signal; }
  isClosed() { return this.#host.isClosed(); }
  send(method, params) { return this.#host.sendTo(this.#sessionId, method, params); }
  sendTo(sessionId, method, params) { return this.#host.sendTo(sessionId, method, params); }
  holdNavigation() {}
  networkRequest(requestId) { return this.#network.request(requestId); }
  requestPaused(params) { this.#network.paused(params); }
  holdRequests(hold) { this.#network.hold(hold); }

  onProtocol(method, params, sessionId) {
    this.emit('protocol', method, params);
    this.#network.onProtocol(method, params, sessionId);
  }

  dispose() {
    this.#disposed.abort();
    this.routing.dispose();
    this.#network.dispose();
  }
}

/** The service workers of a context. They outlive pages, so handles and waits use the context in place of a page. */
export class ServiceWorkers {
  #client;
  #context;
  #host;
  #workers = new Map();
  #traffic = new Map();
  /** What the route handlers of the service workers threw. */
  errors = [];
  #routes;
  #record;
  #settings;

  constructor(client, context, { settings, routes, record, getScope, closeReason, emulation }) {
    this.#client = client;
    this.#context = context;
    this.#routes = routes;
    this.#record = record;
    this.#settings = emulation;
    this.#host = {
      client, options: settings, isClosed: () => context.isClosed(),
      get signal() { return getScope()?.signal; },
      get closeReason() { return closeReason(); },
      sendTo: (sessionId, method, params) => client.send(method, params, sessionId),
      release: (objectId, sessionId) => client.send('Runtime.releaseObject', { objectId }, sessionId).catch(() => {}),
    };
    client.on('event', this.#onEvent);
  }

  list() { return [...this.#workers.values()]; }

  attached({ sessionId, url }) {
    const worker = new Worker(this.#host, sessionId, url);
    this.#workers.set(sessionId, worker);
    const traffic = new ServiceWorkerTraffic(this.#host, this.#context, this.#routes, worker, sessionId, this.errors);
    this.#traffic.set(sessionId, traffic);
    this.#record(traffic);
    traffic.routing.start();
    for (const [method, params] of [['Runtime.enable', {}], ['Network.enable', {}], ...this.#settings(), ['Runtime.runIfWaitingForDebugger', {}]]) {
      void this.#client.send(method, params, sessionId).catch(() => {});
    }
    this.#context.emit('serviceworker', worker);
  }

  #onEvent = ({ method, params, sessionId }) => {
    if (method === 'Target.detachedFromTarget') {
      const worker = this.#workers.get(params.sessionId);
      this.#workers.delete(params.sessionId);
      this.#traffic.get(params.sessionId)?.dispose();
      this.#traffic.delete(params.sessionId);
      worker?.close();
      return;
    }
    const worker = this.#workers.get(sessionId);
    if (!worker) return;
    this.#traffic.get(sessionId).onProtocol(method, params, sessionId);
    if (method === 'Inspector.workerScriptLoaded') worker.started();
    else if (method === 'Runtime.consoleAPICalled' && params.executionContextId !== 0) {
      const message = consoleMessage(null, worker, params, object => createHandle(this.#host, worker, sessionId, object));
      worker.emit('console', message);
      this.#context.emit('console', message);
    }
  };

  /** What HAR files record, along with the pages. */
  targets() { return [...this.#traffic.values()]; }

  /** Applies the routes and credentials of the context. */
  async updateRoutes() { await Promise.allSettled([...this.#traffic.values()].map(({ routing }) => routing.update())); }
  async send(method, params) { await Promise.allSettled([...this.#workers.keys()].map(id => this.#host.sendTo(id, method, params))); }

  close() {
    for (const traffic of this.#traffic.values()) traffic.dispose();
    this.#traffic.clear();
    this.#client.off('event', this.#onEvent);
    for (const worker of this.#workers.values()) worker.close();
    this.#workers.clear();
  }
}

const watchers = new WeakMap();

// The browser attaches to each new page before its first script runs, so a popup gets its context's settings in time.
class TargetWatcher {
  #sessions = new Map();
  #waiting = new Map();
  #contexts = new Map();
  #opening = new Map();
  #early = new Map();
  #watchingDocuments;

  constructor(client) {
    this.client = client;
    client.on('event', this.#event);
    client.once('disconnect', () => {
      for (const { reject } of this.#waiting.values()) reject(new Error('Browser disconnected'));
    });
    // A Playwright server attaches to pages too, and decides when they run.
    this.ready = client.send('Target.setAutoAttach', {
      autoAttach: true, waitForDebuggerOnStart: !client.server, flatten: true, filter: [{ type: 'page' }, { type: 'service_worker' }],
    });
    void this.ready.catch(() => {});
  }

  #event = ({ method, params, sessionId: parent }) => {
    if (parent) return;
    if (method === 'Fetch.requestPaused') {
      // The events that come with this one can still be on their way to the popup.
      setImmediate(() => {
        const { requestId, redirectedRequestId, frameId } = params;
        const page = this.#opening.get(frameId) ?? this.#early.get(redirectedRequestId);
        if (page && !page.isClosed()) {
          this.#early.set(requestId, page);
          page.earlyRequest(params);
        } else void this.client.send('Fetch.continueRequest', { requestId }).catch(() => {});
      });
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      for (const [targetId, sessionId] of this.#sessions) if (sessionId === params.sessionId) this.#sessions.delete(targetId);
      return;
    }
    if (method !== 'Target.attachedToTarget' || params.targetInfo.type === 'browser') return;
    const { sessionId, targetInfo: { type, targetId, browserContextId, openerId, url } } = params;
    const context = this.#contexts.get(browserContextId);
    if (!context) {
      const release = () => this.client.send('Target.detachFromTarget', { sessionId }).catch(() => {});
      // On a Playwright server this can be another client's popup, which must not run before its context's scripts are in.
      if (this.client.server) void release();
      else void this.client.send('Runtime.runIfWaitingForDebugger', {}, sessionId).then(release, release);
    } else if (type === 'service_worker') context.serviceWorker({ sessionId, url });
    else if (openerId) {
      const created = page => {
        this.#opening.set(targetId, page);
        page.closedSignal.addEventListener('abort', () => {
          for (const [id, owner] of this.#early) if (owner === page) this.#early.delete(id);
        }, { once: true });
      };
      void context.popup({ targetId, sessionId, openerId, url, created }).finally(() => this.#opening.delete(targetId));
    }
    else if (this.#waiting.has(targetId)) {
      this.#waiting.get(targetId).resolve(sessionId);
      this.#waiting.delete(targetId);
    } else this.#sessions.set(targetId, sessionId);
  };

  /**
   * Pauses documents from the browser's session, because a popup on a Playwright server asks for its first one before its
   * own session is ready. A no-op elsewhere, where popups wait.
   */
  watchDocuments() {
    if (!this.client.server) return;
    return this.#watchingDocuments ??= this.client.send('Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
  }

  watch(browserContextId, popup, serviceWorker = () => {}) { this.#contexts.set(browserContextId, { popup, serviceWorker }); }
  unwatch(browserContextId) { this.#contexts.delete(browserContextId); }

  /** The session of a page that this client created. */
  session(targetId) {
    const sessionId = this.#sessions.get(targetId);
    if (sessionId) {
      this.#sessions.delete(targetId);
      return sessionId;
    }
    const waiter = Promise.withResolvers();
    this.#waiting.set(targetId, waiter);
    return waiter.promise;
  }
}

export function watchTargets(client) {
  let watcher = watchers.get(client);
  if (!watcher) watchers.set(client, watcher = new TargetWatcher(client));
  return watcher;
}

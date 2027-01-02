/** `page.localStorage` or `page.sessionStorage`, out of reach of the page's own overrides. */
export class WebStorage {
  #page;
  #kind;
  constructor(page, kind) {
    this.#page = page;
    this.#kind = kind;
  }
  #call(method, ...args) {
    return this.#page.evaluateIsolated(({ kind, method, args }) => globalThis[kind][method](...args) ?? null, { kind: this.#kind, method, args });
  }
  items() {
    return this.#page.evaluateIsolated(kind => {
      const storage = globalThis[kind];
      return Array.from({ length: storage.length }, (_, index) => storage.key(index))
        .map(name => ({ name, value: storage.getItem(name) ?? '' }));
    }, this.#kind);
  }
  getItem(name) { return this.#call('getItem', name); }
  async setItem(name, value) { await this.#call('setItem', name, value); }
  async removeItem(name) { await this.#call('removeItem', name); }
  async clear() { await this.#call('clear'); }
}

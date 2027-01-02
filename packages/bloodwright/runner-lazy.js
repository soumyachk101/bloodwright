import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** Modules that are slow to load and that few tests need. Each loads on first use, so workers start sooner. */
export const lazy = {
  get http() { return require('node:http'); },
  get https() { return require('node:https'); },
  get tls() { return require('node:tls'); },
  get tldts() { return require('tldts'); },
  get yaml() { return require('yaml'); },
};

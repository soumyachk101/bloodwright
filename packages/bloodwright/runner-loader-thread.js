/* Runs the loader in Node's hooks thread, for versions without `module.registerHooks()`. */
import { importEdges, loadImport, recordImport, redirect, setUpLoader } from './runner-loader.js';

export function initialize({ port }) {
  port.on('message', ({ settings, edges }) => {
    if (settings) setUpLoader(settings);
    port.postMessage(edges ? importEdges() : null);
  });
}

export async function resolve(specifier, context, nextResolve) {
  const result = await nextResolve(redirect(specifier, context.parentURL) ?? specifier, context);
  recordImport(result.url, context.parentURL);
  return result;
}

export const load = async (url, context, nextLoad) => loadImport(url) ?? nextLoad(url, context);

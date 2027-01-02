import assert from 'node:assert';

// V8 reports nested ranges, where an inner range overrides the count of the one around it.
function usedRanges(nested) {
  const points = nested.flatMap(range => [{ offset: range.startOffset, opens: true, range }, { offset: range.endOffset, opens: false, range }]);
  const length = ({ range }) => range.endOffset - range.startOffset;
  points.sort((a, b) => a.offset - b.offset || a.opens - b.opens || (a.opens ? length(b) - length(a) : length(a) - length(b)));
  const counts = [];
  const used = [];
  let last = 0;
  for (const { offset, opens, range } of points) {
    if (counts.at(-1) > 0 && last < offset) {
      if (used.at(-1)?.end === last) used.at(-1).end = offset;
      else used.push({ start: last, end: offset });
    }
    last = offset;
    if (opens) counts.push(range.count);
    else counts.pop();
  }
  return used.filter(({ start, end }) => end - start > 1);
}

class Recorder {
  #listener;
  constructor(page, name) {
    this.page = page;
    this.name = name;
  }
  get enabled() { return Boolean(this.#listener); }
  async start({ resetOnNavigation = true, ...options } = {}) {
    assert(!this.enabled, this.name + ' is already enabled');
    this.reset();
    this.options = options;
    this.reading = new Set();
    this.#listener = (method, params) => {
      if (method === 'Runtime.executionContextsCleared' && resetOnNavigation) this.reset();
      const reading = this.observe(method, params)?.catch(() => {}).finally(() => this.reading.delete(reading));
      if (reading) this.reading.add(reading);
    };
    this.page.on('protocol', this.#listener);
    try { await this.page.sendBatch(this.enable); }
    catch (error) {
      this.#stopListening();
      throw error;
    }
  }
  #stopListening() {
    this.page.off('protocol', this.#listener);
    this.#listener = undefined;
  }
  async stop() {
    if (!this.enabled) return [];
    try { return await this.collect(); }
    finally { this.#stopListening(); }
  }
}

class ScriptRecorder extends Recorder {
  enable = [['Profiler.enable', {}], ['Profiler.startPreciseCoverage', { callCount: true, detailed: true }],
    ['Debugger.enable', {}], ['Debugger.setSkipAllPauses', { skip: true }]];
  reset() {
    this.ids = new Set();
    this.sources = new Map();
  }
  async observe(method, params) {
    if (method === 'Debugger.paused') return this.page.send('Debugger.resume');
    if (method !== 'Debugger.scriptParsed') return;
    const { scriptId, url } = params;
    const { ids, sources } = this;
    ids.add(scriptId);
    if (!url && !this.options.reportAnonymousScripts) return;
    sources.set(scriptId, (await this.page.send('Debugger.getScriptSource', { scriptId })).scriptSource);
  }
  async collect() {
    await Promise.all(this.reading);
    const [{ result }] = await this.page.sendBatch([['Profiler.takePreciseCoverage', {}], ['Profiler.stopPreciseCoverage', {}],
      ['Profiler.disable', {}], ['Debugger.disable', {}]]);
    return result.filter(({ scriptId, url }) => this.ids.has(scriptId) && (url || this.options.reportAnonymousScripts))
      .map(entry => this.sources.get(entry.scriptId) ? { ...entry, source: this.sources.get(entry.scriptId) } : entry);
  }
}

class StyleRecorder extends Recorder {
  enable = [['DOM.enable', {}], ['CSS.enable', {}], ['CSS.startRuleUsageTracking', {}]];
  reset() { this.sheets = new Map(); }
  async observe(method, params) {
    if (method !== 'CSS.styleSheetAdded' || !params.header.sourceURL) return;
    const { styleSheetId, sourceURL: url } = params.header;
    const { sheets } = this;
    const { text } = await this.page.send('CSS.getStyleSheetText', { styleSheetId });
    sheets.set(styleSheetId, { url, text });
  }
  async collect() {
    await Promise.all(this.reading);
    const { ruleUsage } = await this.page.send('CSS.stopRuleUsageTracking');
    await this.page.sendBatch([['CSS.disable', {}], ['DOM.disable', {}]]);
    const rules = Map.groupBy(ruleUsage.map(rule => ({ ...rule, count: Number(rule.used) })), rule => rule.styleSheetId);
    return [...this.sheets].map(([id, { url, text }]) => ({ url, ranges: usedRanges(rules.get(id) ?? []), text }));
  }
}

export class Coverage {
  #scripts;
  #styles;
  constructor(page) {
    this.#scripts = new ScriptRecorder(page, 'JSCoverage');
    this.#styles = new StyleRecorder(page, 'CSSCoverage');
  }
  startJSCoverage(options) { return this.#scripts.start(options); }
  stopJSCoverage() { return this.#scripts.stop(); }
  startCSSCoverage(options) { return this.#styles.start(options); }
  stopCSSCoverage() { return this.#styles.stop(); }
}

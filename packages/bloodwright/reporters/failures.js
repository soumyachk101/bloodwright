// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { TerminalReporter } from './base.js';
import { getAsBooleanFromENV, msToString } from './utils.js';

export class FailuresReporter extends TerminalReporter {
  constructor(options) {
    super({ ...options, omitTags: getAsBooleanFromENV('PLAYWRIGHT_FAILURES_OMIT_TAGS', options?.omitTags), lastResult: true });
    this._failureIndex = new Map();
    this._needNewLine = false;
  }
  onStdOut(chunk, test, result) {
    super.onStdOut(chunk, test, result);
    this._dumpToStdio(chunk, this.screen.stdout);
  }
  onStdErr(chunk, test, result) {
    super.onStdErr(chunk, test, result);
    this._dumpToStdio(chunk, this.screen.stderr);
  }
  _dumpToStdio(chunk, stream) {
    if (this.config.quiet)
      return;
    stream.write(chunk);
    if (chunk.length)
      this._needNewLine = !chunk.toString().endsWith('\n');
  }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (result.status !== 'skipped' && result.status !== test.expectedStatus) {
      this._printFailure(test);
    } else if (result.retry && result.status === 'passed') {
      this._maybeWriteNewLine();
      this.writeLine(this.screen.colors.green(this.formatTestHeader(test, { indent: '  ', index: this._failureIndex.get(test) })));
      this.writeLine(this.screen.colors.green(`    Passed on retry #${result.retry} (${msToString(result.duration)}).`));
      this.writeLine();
    }
  }
  _printFailure(test) {
    let index = this._failureIndex.get(test);
    if (index === undefined) {
      index = this._failureIndex.size + 1;
      this._failureIndex.set(test, index);
    }
    const message = this.formatFailure(test, index);
    if (message.trim()) {
      this._maybeWriteNewLine();
      this.writeLine(message);
    }
  }
  onError(error) {
    super.onError(error);
    this._maybeWriteNewLine();
    this.writeLine(this.formatError(error).message);
  }
  async onEnd(result) {
    await super.onEnd(result);
    this._maybeWriteNewLine();
    this.epilogue(false);
  }
  _maybeWriteNewLine() {
    if (this._needNewLine) {
      this.writeLine();
      this._needNewLine = false;
    }
  }
}

// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import { TerminalReporter } from './base.js';
import { getAsBooleanFromENV } from './utils.js';

export class DotReporter extends TerminalReporter {
  constructor(options) {
    super({ ...options, omitTags: getAsBooleanFromENV('PLAYWRIGHT_DOT_OMIT_TAGS', options?.omitTags) });
    this._counter = 0;
  }
  onBegin(suite) {
    super.onBegin(suite);
    this.writeLine(this.generateStartingMessage());
  }
  onStdOut(chunk, test, result) {
    super.onStdOut(chunk, test, result);
    if (!this.config.quiet)
      this.screen.stdout.write(chunk);
  }
  onStdErr(chunk, test, result) {
    super.onStdErr(chunk, test, result);
    if (!this.config.quiet)
      this.screen.stderr.write(chunk);
  }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (this._counter === 80) {
      this.screen.stdout.write('\n');
      this._counter = 0;
    }
    ++this._counter;
    if (result.status === 'skipped') {
      this.screen.stdout.write(this.screen.colors.yellow('\xB0'));
      return;
    }
    if (this.willRetry(test)) {
      this.screen.stdout.write(this.screen.colors.gray('\xD7'));
      return;
    }
    switch (test.outcome()) {
      case 'expected':
        this.screen.stdout.write(this.screen.colors.green('\xB7'));
        break;
      case 'unexpected':
        this.screen.stdout.write(this.screen.colors.red(result.status === 'timedOut' ? 'T' : 'F'));
        break;
      case 'flaky':
        this.screen.stdout.write(this.screen.colors.yellow('\xB1'));
        break;
    }
  }
  onError(error) {
    super.onError(error);
    this.writeLine('\n' + this.formatError(error).message);
    this._counter = 0;
  }
  async onEnd(result) {
    await super.onEnd(result);
    this.screen.stdout.write('\n');
    this.epilogue(true);
  }
}

// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import path from 'node:path';
import { formatError, terminalScreen } from './base.js';

export class ListModeReporter {
  constructor(options = {}) {
    this._options = options;
    this.screen = options?.screen ?? terminalScreen;
  }
  version() {
    return 'v2';
  }
  onConfigure(config) {
    this.config = config;
  }
  onBegin(suite) {
    this._writeLine(`Listing tests:`);
    const tests = suite.allTests();
    const files = new Set();
    for (const test of tests) {
      const [, projectName, , ...titles] = test.titlePath();
      const location = `${path.relative(this.config.rootDir, test.location.file)}:${test.location.line}:${test.location.column}`;
      const testId = this._options.includeTestId ? `[id=${test.id}] ` : '';
      const projectLabel = this._options.includeTestId ? `project=` : '';
      const projectTitle = projectName ? `[${projectLabel}${projectName}] \u203A ` : '';
      this._writeLine(`  ${testId}${projectTitle}${location} \u203A ${titles.join(' \u203A ')}`);
      files.add(test.location.file);
    }
    this._writeLine(`Total: ${tests.length} ${tests.length === 1 ? 'test' : 'tests'} in ${files.size} ${files.size === 1 ? 'file' : 'files'}`);
  }
  onError(error) {
    this.screen.stderr.write('\n' + formatError(terminalScreen, error).message + '\n');
  }
  _writeLine(line) {
    this.screen.stdout.write(line + '\n');
  }
}

// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.
import path from 'node:path';
import { formatResultFailure, formatRetry, TerminalReporter } from './base.js';
import { getAsBooleanFromENV, msToString, noColors, stripAnsiEscapes } from './utils.js';

class GitHubLogger {
  newLine() {
    process.stdout.write('\n');
  }
  _log(message, type = 'notice', options = {}) {
    const configs = Object.entries(options).map(([key, option]) => `${key}=${escapeProperty(String(option))}`).join(',');
    process.stdout.write(stripAnsiEscapes(`::${type} ${configs}::${escapeData(message)}
`));
  }
  debug(message, options) {
    this._log(message, 'debug', options);
  }
  error(message, options) {
    this._log(message, 'error', options);
  }
  notice(message, options) {
    this._log(message, 'notice', options);
  }
  warning(message, options) {
    this._log(message, 'warning', options);
  }
}
function escapeData(s) {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}
function escapeProperty(s) {
  return escapeData(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}
export class GitHubReporter extends TerminalReporter {
  constructor(options = {}) {
    super({ ...options, omitTags: getAsBooleanFromENV('PLAYWRIGHT_GITHUB_OMIT_TAGS', options.omitTags) });
    this.githubLogger = new GitHubLogger();
    this._failedTestCount = 0;
    this.screen = { ...this.screen, colors: noColors };
  }
  printsToStdio() {
    return false;
  }
  onTestEnd(test, result) {
    super.onTestEnd(test, result);
    if (this.willRetry(test))
      return;
    if (!this._shouldPrintFailureAnnotations(test))
      return;
    this._failedTestCount++;
    this.githubLogger.newLine();
    for (const r of test.results)
      this._printFailureAnnotation(test, r, this._failedTestCount);
  }
  _shouldPrintFailureAnnotations(test) {
    switch (test.outcome()) {
      case 'unexpected':
      case 'flaky':
        return true;
      case 'skipped':
        return test.results.some((r) => r.status === 'interrupted') && test.results.some((r) => !!r.error);
      default:
        return false;
    }
  }
  async onEnd(result) {
    await super.onEnd(result);
    this._printAnnotations();
  }
  onError(error) {
    const errorMessage = this.formatError(error).message;
    this.githubLogger.error(errorMessage);
  }
  _printAnnotations() {
    const summary = this.generateSummary();
    const summaryMessage = this.generateSummaryMessage(summary);
    this._printSlowTestAnnotations();
    this._printSummaryAnnotation(summaryMessage);
  }
  _printSlowTestAnnotations() {
    this.getSlowTests().forEach(([file, duration]) => {
      const filePath = workspaceRelativePath(path.join(process.cwd(), file));
      this.githubLogger.warning(`${filePath} took ${msToString(duration)}`, {
        title: 'Slow Test',
        file: filePath
      });
    });
  }
  _printSummaryAnnotation(summary) {
    this.githubLogger.notice(summary, {
      title: '\u{1F3AD} Playwright Run Summary'
    });
  }
  _printFailureAnnotation(test, result, index) {
    const title = this.formatTestTitle(test);
    const header = this.formatTestHeader(test, { indent: '  ', index, mode: 'error' });
    const errors = formatResultFailure(this.screen, test, result, '    ');
    for (const error of errors) {
      const options = {
        file: workspaceRelativePath(error.location?.file || test.location.file),
        title
      };
      if (error.location) {
        options.line = error.location.line;
        options.col = error.location.column;
      }
      const message = [header, ...formatRetry(this.screen, result), error.message].join('\n');
      this.githubLogger.error(message, options);
    }
  }
}
function workspaceRelativePath(filePath) {
  return path.relative(process.env['GITHUB_WORKSPACE'] ?? '', filePath);
}

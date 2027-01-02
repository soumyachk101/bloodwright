// Adapted from Playwright 1.66.1 (Apache-2.0). See NOTICE.

export class EmptyReporter {
  version() {
    return 'v2';
  }
  printsToStdio() {
    return false;
  }
}

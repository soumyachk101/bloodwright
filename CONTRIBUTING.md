# Contributing to Bloodwright

Bloodwright `0.7.2` is the current stable release, and the standalone runner covers [part of Playwright's API](evals/playwright-api/README.md). Compatibility reports, reproducible benchmarks, and corrections to the migration guide are welcome. Read the [architecture and roadmap](docs/ARCHITECTURE.md) and follow the [Code of Conduct](CODE_OF_CONDUCT.md).

## Submit a change

1. For a substantial change, open an issue describing the problem and proposed scope before implementing it. Use the [security policy](SECURITY.md) instead for vulnerabilities.
2. Fork the repository, branch from `main`, and keep the change focused. Mention the issue in your pull request if there is one.
3. Check changed Markdown links and run the checks relevant to your change. For browser compatibility reports, include the Blood Browser and Playwright versions, the platform, the smallest safe reproduction, and the behavior observed with stock Chromium. For measurements, use the [benchmark protocol](docs/ARCHITECTURE.md#benchmark-protocol).
4. Open a pull request that explains what changed, why, and how you checked it. Call out any unsupported behavior or limitations. Keep the PR ready for review by resolving CI failures and responding to feedback.

## Keep secrets out of the repository

Never commit credentials, tokens, private keys, cookies, browser storage state, or other sensitive data, even temporarily. Use synthetic fixtures and redact logs, traces, and screenshots before posting them. Check the staged diff before committing; ignore rules and CI scans are backstops, not guarantees. If a credential is exposed, revoke or rotate it immediately and contact the maintainers privately; deleting the file does not remove it from Git history.

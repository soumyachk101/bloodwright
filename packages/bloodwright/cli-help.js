export const help = `Usage: bloodwright [global options] <command>

  install                  download chrome-headless-shell, the default for headless runs
  open <url> [--engine auto|blood|chromium] [--headed] [--cdp-url <url>] [--profile <dir>] [--capture] [--block-media] [--max-tabs N]
  snapshot [--diff|-d] [--interactive|-i]
  batch '<json array>' [--snap|--snap-diff]
  click <target> [--force] fill <target> <value>   type <target> <text>
  press [target] <key>     hover <target>          select <target> <value>
  text [target]            eval <expression>       screenshot [path] [--full-page]
  resize <width> <height>  color-scheme light|dark
  back | forward | reload
  tabs | tab new [url] | tab switch <index> | tab close [index]
  wait <ms-or-selector>
  console [--clear]        network [--clear]       cookies [--all] [--clear]
  perf                     a11y                    memory
  heap-snapshot <path>     trace start | trace stop <path>
  run-trace start <path> [--include-input-values] [--no-redact] | run-trace stop
  status | sessions | close
  daemon start | stop | status
  pool status | warm [count] | reap | drain
  mcp [--engine auto|blood|chromium] [--headed] [--cdp-url <url>] [--warm] [--native|--no-native] [--profile <dir>]
       Native is the default when available and compatible with the requested flags.
  test [paths[:line[:column]]...] [--config|-c PATH] [--project NAME...] [--workers|-j N|PERCENT] [--grep|-g PATTERN] [--grep-invert|-G PATTERN] [--durations]
       [--browser NAME] [--executable-path PATH] [--headless|--headed] [--no-sandbox] [--share-browser|--no-share-browser] [--timeout MS] [--global-timeout MS]
       [--retries N] [--repeat-each N] [--max-failures N|-x] [--fail-on-flaky-tests] [--forbid-only] [--pass-with-no-tests] [--list] [--no-deps] [--reporter NAME|PATH,...] [--add-reporter NAME|PATH,...]
       [--fully-parallel] [--shard N/TOTAL] [--shuffle [SEED]] [--last-failed] [--last-failed-file PATH] [--test-list PATH] [--test-list-invert PATH]
       [--output DIR] [--quiet] [--update-snapshots|-u [MODE]] [--ignore-snapshots] [--trace MODE]

Targets can be snapshot refs (@e1 or e1), CSS selectors, or text=... selectors.
Mutations also accept --snap or --snap-diff to include a snapshot.
Snapshot options: --interactive  --max-nodes N  --max-chars N  --selector CSS  --viewport-only
Other Playwright selectors require the optional playwright package and BLOODWRIGHT_DRIVER=playwright.
BLOODWRIGHT_DRIVER=direct|playwright picks the CLI/MCP driver (default: direct).
 Tab indexes are zero-based.
Global options: --session, -s <name>  --json  --timeout <ms>  --daemon-dir <dir>
                --help, -h            --version, -v`;

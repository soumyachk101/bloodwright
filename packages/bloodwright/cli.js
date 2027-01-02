#!/usr/bin/env node
import './compile-cache.js';

// Each command loads only its own modules, which the compile cache sees only when they load after it.
async function testCommand(args) {
  const [{ runSuite }, { testArguments }] = await Promise.all([import('./runner.js'), import('./cli-test.js')]);
  const { help: wantsHelp, paths, options } = testArguments(args);
  if (wantsHelp) {
    const { help } = await import('./cli-help.js');
    return void process.stdout.write(help + '\n');
  }
  const { status } = await runSuite(paths, options);
  process.exitCode ||= status === 'passed' ? 0 : 1;
}

const argv = process.argv.slice(2);
const index = argv.findIndex(arg => !arg.startsWith('-'));
const command = argv[index];
const args = argv.toSpliced(index, 1);
try {
  if (command === 'test') await testCommand(args);
  else if (['merge-reports', 'show-report'].includes(command)) {
    const { reportCommand } = await import('./cli-test.js');
    process.exit(await reportCommand(command, args));
  } else if (command === 'install') {
    if (args.length) throw new Error('install takes no arguments');
    const { installHeadlessShell } = await import('./playwright-cache.js');
    process.stdout.write(await installHeadlessShell() + '\n');
  } else await import('./cli-commands.js');
} catch (error) {
  process.stderr.write('bloodwright: ' + error.message.split('\n')[0] + '\n');
  process.exitCode = 1;
}

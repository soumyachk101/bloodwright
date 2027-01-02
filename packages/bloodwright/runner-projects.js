import { existsSync, statSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { extname, join, relative, resolve, sep } from 'node:path';
import { fileMatcher, ignoreRules, ignoreStatus } from './runner-glob.js';

const quoted = projects => projects.map(({ project }) => '"' + project.name + '"').join(', ');
const maxDepth = 100;

/** The projects that `--project` names, where `*` matches anything, or the default ones. */
export function filterProjects(projects, names) {
  if (!names?.length) return projects.filter(project => project.default);
  const wanted = names.map(name => ({ name, pattern: name.includes('*')
    ? new RegExp('^' + name.split('*').map(part => part.replace(/[$()*+.?[\\\]^{|}]/g, '\\$&')).join('.*') + '$', 'i') : undefined }));
  const matches = ({ name, pattern }, { project }) => pattern ? pattern.test(project.name) : project.name.toLowerCase() === name.toLowerCase();
  const unknown = wanted.filter(item => !item.pattern && !projects.some(project => matches(item, project)));
  if (unknown.length) {
    throw new Error('Project(s) ' + unknown.map(({ name }) => '"' + name + '"').join(', ') + ' not found. Available projects: ' + quoted(projects));
  }
  const found = projects.filter(project => wanted.some(item => matches(item, project)));
  if (!found.length) throw new Error('No projects matched. Available projects: ' + quoted(projects));
  return found;
}

/** Keeps Firefox and WebKit out of the CDP runner without bypassing required setup or teardown projects. */
export function filterBrowserProjects(projects) {
  const unsupported = ({ project: { use } }) => {
    const browser = use.browserName === undefined ? use.defaultBrowserType : use.browserName;
    return browser === 'firefox' || browser === 'webkit' ? browser : undefined;
  };
  const describe = projects => projects.map(item =>
    (item.project.name ? JSON.stringify(item.project.name) : '(unnamed project)') + ' (' + unsupported(item) + ')').join(', ');
  const reason = 'Bloodwright only supports Chromium/CDP browsers. Use playwright test for Firefox or WebKit.';
  const skipped = projects.filter(unsupported);
  const runnable = projects.filter(item => !unsupported(item));
  if (skipped.length && !runnable.length) throw new Error('No supported projects to run: ' + describe(skipped) + '. ' + reason);
  const closure = projectClosure(runnable);
  const required = [...closure.keys()].filter(unsupported);
  if (required.length) throw new Error('Selected projects require unsupported setup or teardown projects: ' + describe(required) + '. ' + reason);
  if (skipped.length) console.warn('bloodwright test: Skipping unsupported projects: ' + describe(skipped) + '. ' + reason);
  return { projects: runnable, closure };
}

/** Every project that must run for `projects`: a map to 'top-level', or 'dependency' for setups and teardowns. */
export function projectClosure(projects, hasTests = () => true) {
  const closure = new Map();
  function visit(project, depth) {
    if (depth > maxDepth) throw new Error('Circular dependency detected between projects.');
    if (!depth && !hasTests(project)) return;
    if (closure.get(project) !== 'dependency') closure.set(project, depth ? 'dependency' : 'top-level');
    for (const next of [...project.deps, project.teardown ?? []].flat()) visit(next, depth + 1);
  }
  for (const project of projects) visit(project, 0);
  return closure;
}

/** The projects that wait for one of `setups`, directly or not, and `setups` themselves. */
function dependents(setups, projects) {
  const found = new Set();
  function visit(project) {
    if (found.has(project)) return;
    found.add(project);
    for (const next of projects) if (next.deps.includes(project)) visit(next);
    if (project.teardown) visit(project.teardown);
  }
  setups.forEach(visit);
  return found;
}

export const setupsOf = (teardown, projects) => projects.filter(project => project.teardown === teardown);

/** Groups `projects` into phases that run one after the other, so that each project follows its setups. */
export function projectPhases(projects) {
  const phases = [];
  const processed = new Set();
  const waitsFor = new Map(projects.map(project => {
    const setups = setupsOf(project, projects);
    const before = setups.length ? dependents(setups, projects) : new Set();
    before.delete(project);
    return [project, [...project.deps, ...before]];
  }));
  while (processed.size < projects.length) {
    const phase = projects.filter(project => !processed.has(project) && waitsFor.get(project).every(before => processed.has(before)));
    if (!phase.length) break;
    for (const project of phase) processed.add(project);
    phases.push(phase);
  }
  return phases;
}

const testExtensions = new Set(['.js', '.ts', '.mjs', '.mts', '.cjs', '.cts', '.jsx', '.tsx', '.mjsx', '.mtsx', '.cjsx', '.ctsx']);

async function listFiles(folder, respectGitIgnore) {
  if (!statSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];
  const files = [];
  async function visit(dir, rules, status) {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    if (respectGitIgnore && entries.some(entry => entry.name === '.gitignore' && entry.isFile())) {
      rules = [...rules, ...ignoreRules(await readFile(join(dir, '.gitignore'), 'utf8'), dir)];
    }
    for (const entry of entries) {
      const isDirectory = entry.isDirectory();
      if (isDirectory && entry.name === 'node_modules') continue;
      const path = join(dir, entry.name);
      const own = rules.length ? ignoreStatus(path, rules, isDirectory, status, relative) : status;
      if (isDirectory && own !== 'ignored') await visit(path, rules, own);
      else if (entry.isFile() && own === 'included' && testExtensions.has(extname(entry.name))) files.push(path);
    }
  }
  await visit(await realpath(folder), [], 'included');
  return files;
}

/** Finds the test files of a project. Projects that share a folder read it once. */
export function createFileFinder() {
  const listed = new Map();
  return async ({ project, respectGitIgnore }) => {
    const key = project.testDir + ':' + respectGitIgnore;
    if (!listed.has(key)) listed.set(key, listFiles(project.testDir, respectGitIgnore));
    const matches = fileMatcher(project.testMatch), ignored = fileMatcher(project.testIgnore);
    // Patterns see the configured path, which can differ from the real one that modules load from.
    const real = existsSync(project.testDir) ? await realpath(project.testDir) : project.testDir;
    const configured = file => real === project.testDir ? file : join(project.testDir, relative(real, file));
    return (await listed.get(key)).filter(file => !ignored(configured(file)) && matches(configured(file)));
  };
}

const locationPattern = text => {
  const literal = /^\/(.*)\/([gi]*)$/.exec(text);
  return literal ? new RegExp(literal[1], literal[2].replace('g', '')) : new RegExp(text, 'i');
};

/**
 * Reads command line arguments such as `login`, `tests/login.spec.ts` or `login.spec.ts:12`. Each is a regular expression
 * for the path of a test file, as in Playwright. The path of an existing file or folder also works when it is not one.
 */
export function locationFilters(args) {
  const filters = args.map(arg => {
    const match = existsSync(arg) ? null : /^(.*?):(\d+):?(\d+)?$/.exec(arg);
    const file = match?.[1] ?? arg;
    const path = resolve(file);
    let pattern;
    try { pattern = locationPattern(file); }
    catch (error) { if (!existsSync(path)) throw error; }
    return {
      path, line: match ? Number(match[2]) : undefined, column: match?.[3] ? Number(match[3]) : undefined,
      accepts: (tested, actual) => pattern?.test(tested) || tested === path || tested.startsWith(path + sep) || tested === actual(path)
        || tested.startsWith(actual(path) + sep),
    };
  });
  const real = new Map();
  const files = filters.map(({ path }) => path);
  return {
    async resolvePaths() {
      for (const path of files) if (existsSync(path)) real.set(path, await realpath(path));
      return [...real.values()];
    },
    matchesFile: file => filters.some(({ accepts }) => accepts(file, path => real.get(path))),
    matchesTest({ groups, location }) {
      const at = [...groups.map(group => group.location), location];
      return filters.some(({ accepts, line, column }) => at.some(({ file, ...position }) => accepts(file, path => real.get(path))
        && (line === undefined || line === position.line) && (column === undefined || column === position.column)));
    },
  };
}

/** Reads a `--test-list` file: one `[project] › file › suite › test` per line. */
export async function loadTestList(path, rootDir) {
  let lines;
  try { lines = (await readFile(path, 'utf8')).split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#')); }
  catch (error) { throw new Error(path + ': Cannot read test list file: ' + error.message, { cause: error }); }
  const entries = lines.map(line => {
    const tokens = line.split(line.includes('›') ? '›' : '>').map(token => token.trim());
    let project;
    if (tokens[0].startsWith('[')) {
      if (!tokens[0].endsWith(']')) throw new Error(path + ': Cannot read test list file: Malformed test description: ' + line);
      project = tokens.shift().slice(1, -1);
    }
    const [location, ...titles] = tokens;
    return { project, file: location.replace(/:\d+(?::\d+)?$/, '').split(sep).join('/'), titles };
  });
  const name = file => relative(rootDir, file).split(sep).join('/');
  return {
    matchesFile: file => entries.some(entry => entry.file === name(file)),
    matchesTest: (test, project) => entries.some(entry => (entry.project === undefined || entry.project === project)
      && entry.file === name(test.location.file) && entry.titles.every((title, index) => title === test.titlePath[index + 1])),
  };
}

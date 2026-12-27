// `macbuild tools add <app>`: puts the phone tools (lib/tools/phone, the master copy) into an Expo app, so that a
// preview build of it can be recorded and questioned with `phone app` over USB. `status` says what is in place.
//
// The tools are copied into the app and committed with it: a clean checkout builds without macbuild. Everything is
// checked before anything is written, running it twice changes nothing, and it never changes an app's id, update
// channel or runtime version.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from './is-main.mjs';
import { envOf, readProfiles } from './profile.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const MASTER = join(ROOT, 'lib/tools/phone');
export const FILES = ['entry.js', 'polyfill.js', 'metro.cjs', 'plugin.js'];
const PLUGIN = './tools/phone/plugin';
const METRO_MARK = 'tools/phone/';
const PROFILER = 'react-native-release-profiler';
const METRO_LINE = "module.exports = require('./tools/phone/metro.cjs')(module.exports);";
const METRO_BLOCK = `
// macbuild tools: with PHONE_TOOLS=1 the build carries tools/phone. Without it this changes nothing.
${METRO_LINE}
`;
const EXPO_METRO = `// Learn more https://docs.expo.dev/guides/customizing-metro
const { getDefaultConfig } = require('expo/metro-config');

module.exports = getDefaultConfig(__dirname);
`;
const NATIVE_CONFIG = `// The JavaScript sampling profiler is native code. Only a PHONE_TOOLS build carries it.
module.exports = {
  dependencies: process.env.PHONE_TOOLS === '1' ? {} : { '${PROFILER}': { platforms: { ios: null, android: null } } },
};
`;

const read = (file) => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const sha = (text) => createHash('sha256').update(text).digest('hex');
const json = (file) => {
  const text = read(file);
  if (text === null) return null;
  try { return JSON.parse(text); } catch (error) { throw new Error(`${file} isn’t plain JSON, so macbuild won’t rewrite it: ${error.message}`); }
};
// Rewrites JSON with the indentation it already has.
const jsonText = (old, value) => `${JSON.stringify(value, null, /^[{[]\r?\n([ \t]+)/.exec(old)?.[1] ?? 2)}\n`;
const firstOf = (dir, names) => names.find((name) => existsSync(join(dir, name))) ?? null;

export function appDir(app, { projects = process.env.MACBUILD_PROJECTS ?? join(homedir(), '.config/macbuild/projects.conf') } = {}) {
  const listed = (read(projects) ?? '').split('\n').map((line) => line.split('|')).find(([name]) => name === app);
  const dir = resolve(listed ? listed[1] : app);
  if (!existsSync(join(dir, 'package.json'))) throw new Error(listed || app.includes('/') || app === '.' ? `No package.json in ${dir}.` : `No app called ${app}. See macbuild list, or give its folder.`);
  return dir;
}

// The installed Expo's major version, else the one package.json asks for.
function sdkOf(dir, deps) {
  let at = dir;
  for (;;) {
    const found = read(join(at, 'node_modules/expo/package.json'));
    if (found) return Number.parseInt(JSON.parse(found).version, 10);
    if (dirname(at) === at) return Number.parseInt(String(deps.expo).replace(/^\D+/, ''), 10) || null;
    at = dirname(at);
  }
}

// eas.json with PHONE_TOOLS=1 on the named profiles, refusing when it would reach any other one or a store build.
function easPlan(dir, wanted) {
  const file = join(dir, 'eas.json');
  const text = read(file);
  if (text === null) throw new Error(`No eas.json in ${dir}. Run eas build:configure there first.`);
  const data = json(file);
  const build = data.build ?? {};
  const profiles = readProfiles(file);
  for (const name of wanted) {
    const profile = profiles.find((item) => item.name === name);
    if (!profile) throw new Error(`eas.json has no build profile called ${name}. It has: ${Object.keys(build).join(', ') || 'none'}. Pick one with --profile.`);
    if (profile.distribution !== 'internal') throw new Error(`${name} is a store build. The tools can run code inside the app, so they only go into profiles with "distribution": "internal".`);
  }
  const before = Object.keys(build).filter((name) => envOf(build, name).PHONE_TOOLS === '1');
  let changed = false;
  for (const name of wanted) {
    if (envOf(build, name).PHONE_TOOLS === '1') continue;
    build[name].env = { ...build[name].env, PHONE_TOOLS: '1' };
    changed = true;
  }
  const extra = Object.keys(build).filter((name) => !wanted.includes(name) && !before.includes(name) && envOf(build, name).PHONE_TOOLS === '1');
  if (extra.length) throw new Error(`${extra.join(', ')} would get the tools too, through "extends". Name every profile that should have them (--profile ${[...wanted, ...extra].join(',')}), or give ${extra.join(', ')} "env": {"PHONE_TOOLS": "0"} first.`);
  return { file, text: changed ? jsonText(text, data) : null };
}

/** Everything `add` would do, without doing it. Throws if it can't be done safely. */
export function plan(dir, { profiles = ['preview'], force = false } = {}) {
  const pkgFile = join(dir, 'package.json');
  const pkgText = read(pkgFile);
  const pkg = json(pkgFile);
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (!deps.expo) throw new Error(`${dir} isn’t an Expo app (no "expo" in package.json).`);
  const sdk = sdkOf(dir, deps);
  if (sdk && sdk < 54) throw new Error(`The tools need Expo SDK 54 or later; this app is on ${sdk}.`);

  const writes = []; // [path, text, what to say]
  const todo = [];   // what macbuild won't edit and the user has to
  const eas = easPlan(dir, profiles);

  // The copies. An edited copy is left alone unless --force.
  const manifestFile = join(dir, 'tools/phone/installed.json');
  const installed = json(manifestFile)?.files ?? {};
  const files = {};
  for (const name of FILES) {
    const file = join(dir, 'tools/phone', name);
    const master = readFileSync(join(MASTER, name), 'utf8');
    const have = read(file);
    files[name] = sha(master);
    if (have === master) continue;
    if (have !== null && sha(have) !== installed[name] && !force) throw new Error(`tools/phone/${name} was changed in this app (or isn’t macbuild’s). Keep your change, or pass --force to replace it.`);
    writes.push([file, master, have === null ? `add tools/phone/${name}` : `update tools/phone/${name}`]);
  }
  const manifest = `${JSON.stringify({ macbuild: JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version, files }, null, 2)}\n`;
  if (read(manifestFile) !== manifest) writes.push([manifestFile, manifest, 'record what was installed']);

  // Metro.
  const metro = firstOf(dir, ['metro.config.js', 'metro.config.cjs', 'metro.config.mjs', 'metro.config.ts']);
  const metroText = metro ? read(join(dir, metro)) : null;
  if (!metro) writes.push([join(dir, 'metro.config.js'), `${EXPO_METRO}${METRO_BLOCK}`, 'add metro.config.js']);
  else if (!metroText.includes(METRO_MARK)) {
    const esm = pkg.type === 'module' && metro.endsWith('.js');
    if (/\.(mjs|ts)$/.test(metro) || esm || !/module\.exports\s*=/.test(metroText)) todo.push(`${metro}: wrap the exported config in require('./tools/phone/metro.cjs')(config)`);
    else writes.push([join(dir, metro), `${metroText.replace(/\n*$/, '\n')}${METRO_BLOCK}`, `wrap the config in ${metro}`]);
  }

  // The first import of the app. An entry that lives in a package (expo-router/entry) gets a file of its own.
  const main = pkg.main ?? 'node_modules/expo/AppEntry.js';
  const local = [main, `${main}.ts`, `${main}.tsx`, `${main}.js`].find((name) => !name.startsWith('node_modules/') && /\.[cm]?[jt]sx?$/.test(name) && existsSync(join(dir, name)));
  if (local) {
    const text = read(join(dir, local));
    if (!text.includes('tools/phone/entry')) {
      const up = '../'.repeat(local.replace(/^\.\//, '').split('/').length - 1) || './';
      writes.push([join(dir, local), `import '${up}tools/phone/entry';\n${text}`, `import the tools first in ${local}`]);
    }
  } else {
    const taken = firstOf(dir, ['index.js', 'index.ts', 'index.tsx']);
    if (taken) todo.push(`${taken} exists but package.json "main" is ${main}: import './tools/phone/entry' first in the app's entry file`);
    else {
      const from = main.replace(/^node_modules\//, '').replace(/\.js$/, '');
      writes.push([join(dir, 'index.js'), `import './tools/phone/entry';\nimport '${from}';\n`, 'add index.js as the entry']);
      writes.push([pkgFile, jsonText(pkgText, { ...pkg, main: 'index.js' }), 'point package.json "main" at index.js']);
    }
  }

  // The config plugin.
  const appJsonFile = join(dir, 'app.json');
  const appJson = json(appJsonFile);
  const dynamic = firstOf(dir, ['app.config.js', 'app.config.ts']);
  if (!(dynamic && read(join(dir, dynamic)).includes(PLUGIN))) {
    const expo = appJson?.expo ?? appJson;
    if (!expo) todo.push(`${dynamic ?? 'app config'}: add "${PLUGIN}" to plugins`);
    else if (!(expo.plugins ?? []).includes(PLUGIN)) {
      expo.plugins = [...(expo.plugins ?? []), PLUGIN];
      writes.push([appJsonFile, jsonText(read(appJsonFile), appJson), 'add the plugin to app.json']);
    }
  }

  // The profiler's native code stays out of other builds.
  const nativeText = read(join(dir, 'react-native.config.js'));
  if (nativeText === null && !existsSync(join(dir, 'react-native.config.cjs'))) writes.push([join(dir, 'react-native.config.js'), NATIVE_CONFIG, 'add react-native.config.js']);
  else if (!(nativeText ?? read(join(dir, 'react-native.config.cjs'))).includes(PROFILER)) todo.push(`react-native.config: unless PHONE_TOOLS is 1, set dependencies['${PROFILER}'] to { platforms: { ios: null, android: null } }`);

  if (eas.text !== null) writes.push([eas.file, eas.text, `set PHONE_TOOLS=1 on ${profiles.join(', ')} in eas.json`]);

  const packages = ['expo-file-system', PROFILER].filter((name) => !deps[name]);
  const chosen = readProfiles(eas.file).filter((item) => profiles.includes(item.name));
  const ota = Boolean(deps['expo-updates']) && chosen.every((item) => item.channel);
  return { dir, profiles, writes, todo, packages, ota, worklets: Boolean(deps['react-native-worklets'] || deps['react-native-reanimated']) };
}

function ignored(dir) {
  try { execFileSync('git', ['-C', dir, 'check-ignore', '-q', 'tools/phone/entry.js'], { stdio: 'ignore' }); return true; } catch { return false; }
}

export function add(dir, options = {}, log = console.log) {
  const { dryRun = false, install = true } = options;
  const work = plan(dir, options);
  if (!work.writes.length && !work.packages.length) log('The tools are already in place. Nothing to change.');
  for (const [, , what] of work.writes) log(`${dryRun ? 'would ' : ''}${what}`);
  if (work.packages.length) log(`${dryRun || !install ? 'would ' : ''}install ${work.packages.join(', ')} (npx expo install)`);
  if (!dryRun) {
    for (const [file, text] of work.writes) { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text); }
    if (install && work.packages.length) {
      const done = spawnSync('npx', ['expo', 'install', ...work.packages], { cwd: dir, stdio: 'inherit' });
      if (done.status !== 0) throw new Error(`Installing failed. Fix that, then run: npx expo install ${work.packages.join(' ')}`);
    }
  }
  if (work.todo.length) log(`\nLeft for you (macbuild doesn’t edit these):\n${work.todo.map((line) => `  - ${line}`).join('\n')}`);
  if (!work.worklets) log('\nNo react-native-worklets here: late frames are counted on the JavaScript thread only.');
  if (!work.ota) log(`\nOver-the-air updates aren’t set up for ${work.profiles.join(', ')} (expo-updates and a "channel"). The tools work without them; each change then needs a new build.`);
  if (ignored(dir)) log('\nWarning: git ignores tools/phone here, so a --ref build would miss it.');
  if (!dryRun) log(`
Next:
  1. Commit these changes.
  2. Build and install a new binary (native code changed): macbuild <app> --profile ${work.profiles[0]} --install
     It has the same app id as your other builds, so it replaces the one on the phone and keeps its data.
  3. phone app <bundle id> ping
Updates published with macbuild update carry the tools. With plain eas update, prefix it with PHONE_TOOLS=1.`);
  return work;
}

const HELP = `macbuild tools add <app|folder> [--profile preview[,other]] [--dry-run] [--no-install] [--force]
macbuild tools status <app|folder> [--profile preview]

Puts the phone tools into an Expo app (SDK 54+), so a preview build can be recorded with \`phone app\`: React renders,
late frames, memory, the JavaScript profiler and running code in the app. Only internal-distribution profiles.
Run add again after updating macbuild to refresh the app's copy.`;

export function toolsMain(args, log = console.log) {
  const [command, ...rest] = args;
  const options = {};
  let app = null;
  for (let i = 0; i < rest.length; i += 1) {
    if (rest[i] === '--profile') {
      options.profiles = (rest[++i] ?? '').split(',').filter(Boolean);
      if (!options.profiles.length) throw new Error('--profile needs a name.');
    } else if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--no-install') options.install = false;
    else if (rest[i] === '--force') options.force = true;
    else if (!rest[i].startsWith('-') && !app) app = rest[i];
    else throw new Error(`Unsupported option: ${rest[i]}`);
  }
  if (!['add', 'status'].includes(command) || !app) { log(HELP); return command && command !== '--help' ? 2 : 0; }
  const dir = appDir(app);
  if (command === 'add') { add(dir, options, log); return 0; }
  const work = plan(dir, options);
  const missing = [...work.writes.map(([, , what]) => what), ...work.packages.map((name) => `install ${name}`), ...work.todo];
  log(missing.length ? `${dir} is missing:\n${missing.map((line) => `  - ${line}`).join('\n')}` : `${dir}: the tools are in place for ${work.profiles.join(', ')}.`);
  log(`Over-the-air updates: ${work.ota ? 'set up' : 'not set up'}.`);
  return missing.length ? 1 : 0;
}

if (isMain(import.meta.url)) {
  try { process.exitCode = toolsMain(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

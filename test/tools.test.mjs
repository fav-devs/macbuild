// `macbuild tools add` (lib/tools.mjs) against a small Expo app, and the Metro wrapper it installs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FILES, add, appDir, plan, toolsMain } from '../lib/tools.mjs';

const require = createRequire(import.meta.url);
const put = (file, data) => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, typeof data === 'string' ? data : `${JSON.stringify(data, null, 2)}\n`); };
const get = (file) => readFileSync(file, 'utf8');
const snapshot = (dir) => readdirSync(dir, { recursive: true }).filter((name) => statSync(join(dir, name)).isFile()).sort().map((name) => [name, get(join(dir, name))]);
const quiet = () => {};

function app({ pkg = {}, eas, extra = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'macbuild-tools-'));
  put(join(dir, 'package.json'), { name: 'a', main: 'index.ts', dependencies: { expo: '~58.0.0' }, ...pkg });
  put(join(dir, 'app.json'), { expo: { name: 'A', plugins: ['expo-font'] } });
  put(join(dir, 'eas.json'), eas ?? { build: { preview: { distribution: 'internal', channel: 'preview' }, production: {} } });
  put(join(dir, 'index.ts'), "import App from './App';\n");
  for (const [name, text] of Object.entries(extra)) put(join(dir, name), text);
  return dir;
}

test('adds the tools once, and a second run changes nothing', () => {
  const dir = app();
  add(dir, { install: false }, quiet);
  for (const name of FILES) assert.ok(existsSync(join(dir, 'tools/phone', name)), name);
  assert.ok(get(join(dir, 'index.ts')).startsWith("import './tools/phone/entry';\n"));
  assert.match(get(join(dir, 'metro.config.js')), /tools\/phone\/metro\.cjs'\)\(module\.exports\)/);
  assert.deepEqual(JSON.parse(get(join(dir, 'app.json'))).expo.plugins, ['expo-font', './tools/phone/plugin']);
  const { build } = JSON.parse(get(join(dir, 'eas.json')));
  assert.equal(build.preview.env.PHONE_TOOLS, '1');
  assert.equal(build.production.env, undefined);
  assert.match(get(join(dir, 'react-native.config.js')), /react-native-release-profiler/);
  const before = snapshot(dir);
  const again = add(dir, { install: false }, quiet);
  assert.equal(again.writes.length, 0);
  assert.deepEqual(snapshot(dir), before);
});

test('a dry run writes nothing', () => {
  const dir = app();
  const before = snapshot(dir);
  add(dir, { dryRun: true }, quiet);
  assert.deepEqual(snapshot(dir), before);
});

test('keeps an existing metro config and adds to its end', () => {
  const own = "const config = require('expo/metro-config').getDefaultConfig(__dirname);\nmodule.exports = config;\n";
  const dir = app({ extra: { 'metro.config.js': own } });
  add(dir, { install: false }, quiet);
  assert.ok(get(join(dir, 'metro.config.js')).startsWith(own));
});

test('an Expo Router app gets an entry file of its own', () => {
  const taken = app({ pkg: { main: 'expo-router/entry' } });
  assert.match(plan(taken).todo.join(), /index\.ts exists/);
  const dir = app({ pkg: { main: 'expo-router/entry' } });
  rmSync(join(dir, 'index.ts'));
  add(dir, { install: false }, quiet);
  assert.equal(get(join(dir, 'index.js')), "import './tools/phone/entry';\nimport 'expo-router/entry';\n");
  assert.equal(JSON.parse(get(join(dir, 'package.json'))).main, 'index.js');
  assert.equal(plan(dir).writes.length, 0);
});

test('an entry in a folder imports the tools from where it is', () => {
  const dir = app({ pkg: { main: 'src/index.ts' }, extra: { 'src/index.ts': '' } });
  add(dir, { install: false }, quiet);
  assert.ok(get(join(dir, 'src/index.ts')).startsWith("import '../tools/phone/entry';"));
});

test('never puts the tools into a store build', () => {
  assert.throws(() => plan(app(), { profiles: ['production'] }), /store build/);
  assert.throws(() => plan(app(), { profiles: ['nightly'] }), /no build profile called nightly/);
});

test('refuses when another profile would inherit the switch, and writes nothing', () => {
  const dir = app({ eas: { build: { preview: { distribution: 'internal' }, production: { extends: 'preview', distribution: 'store' } } } });
  const before = snapshot(dir);
  assert.throws(() => add(dir, { install: false }, quiet), /production would get the tools too/);
  assert.deepEqual(snapshot(dir), before);
});

test('leaves an edited copy alone unless forced', () => {
  const dir = app();
  add(dir, { install: false }, quiet);
  put(join(dir, 'tools/phone/entry.js'), '// mine\n');
  assert.throws(() => plan(dir), /was changed/);
  add(dir, { install: false, force: true }, quiet);
  assert.notEqual(get(join(dir, 'tools/phone/entry.js')), '// mine\n');
});

test('says what it can’t edit', () => {
  const dir = app({ extra: { 'metro.config.ts': 'export default {};\n', 'react-native.config.js': 'module.exports = {};\n' } });
  assert.equal(plan(dir).todo.length, 2);
});

test('finds an app by its macbuild name, and status reports through the exit code', () => {
  const dir = app();
  const projects = join(dir, 'projects.conf');
  put(projects, `mine|${dir}\n`);
  assert.equal(appDir('mine', { projects }), dir);
  assert.throws(() => appDir('other', { projects }), /No app called other/);
  assert.equal(toolsMain(['status', dir], quiet), 1);
  const pkg = JSON.parse(get(join(dir, 'package.json')));
  Object.assign(pkg.dependencies, { 'expo-file-system': '1', 'react-native-release-profiler': '1' });
  put(join(dir, 'package.json'), pkg);
  add(dir, {}, quiet);
  assert.equal(toolsMain(['status', dir], quiet), 0);
});

test('the Metro wrapper changes nothing without PHONE_TOOLS', () => {
  const wrap = require('../lib/tools/phone/metro.cjs');
  const make = () => ({ serializer: { getPolyfills: () => ['react-native'] }, transformer: {}, resolver: {} });
  const context = { resolveRequest: (_, name) => ({ type: 'sourceFile', filePath: name }) };
  const had = process.env.PHONE_TOOLS;
  try {
    delete process.env.PHONE_TOOLS;
    const off = wrap(make());
    assert.deepEqual(off.serializer.getPolyfills({}), ['react-native']);
    assert.equal(off.cacheVersion, undefined);
    assert.deepEqual(off.resolver.resolveRequest(context, './tools/phone/entry', 'ios'), { type: 'empty' });
    assert.equal(off.resolver.resolveRequest(context, 'x/ReactFabric-prod', 'ios').filePath, 'x/ReactFabric-prod');
    process.env.PHONE_TOOLS = '1';
    const on = wrap(make());
    assert.equal(on.serializer.getPolyfills({}).length, 2);
    assert.equal(on.resolver.resolveRequest(context, 'x/ReactFabric-prod', 'ios').filePath, 'x/ReactFabric-profiling');
    assert.equal(on.resolver.resolveRequest(context, './tools/phone/entry', 'ios').type, 'sourceFile');
  } finally {
    if (had === undefined) delete process.env.PHONE_TOOLS; else process.env.PHONE_TOOLS = had;
  }
});

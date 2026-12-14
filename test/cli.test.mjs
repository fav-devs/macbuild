// Runs bin/macbuild in a throwaway HOME with a fake eas on PATH, and checks everything macbuild does around eas.
// Runs on Linux too: the macOS-only steps (keychains, devicectl) are skipped or never reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
// Profiles for each kind of build: a development client (an APK on Android), a simulator build, and a store build.
const EAS_JSON = JSON.stringify({ build: { development: { developmentClient: true, distribution: 'internal' }, simulator: { extends: 'development', ios: { simulator: true } }, production: {} } });
const MACBUILD = join(ROOT, 'bin/macbuild');
// Asks one signing question the way eas does, colours included, then writes the IPA where --output says.
const FAKE_EAS = `#!/bin/bash
case "$1" in --version) echo "eas-cli/16.0.0"; exit 0;; whoami) echo "tester"; exit 0;; esac
echo "$* cwd=$(pwd) env=$([ -f .env ] && echo yes || echo no) APP_VARIANT=\${APP_VARIANT:-} EAS_BUILD_PROFILE=\${EAS_BUILD_PROFILE:-} XCODE=\${XCODE_XCCONFIG_FILE:-}" >> "$HOME/eas-calls"
[ "$1" = update ] && { [ "\${FAKE_EAS:-}" = fail ] && { echo 'Error: OTA rejected'; exit 1; }; cat ota-source.txt > "$HOME/ota-source"; echo 'https://expo.dev/accounts/test/projects/app/updates/test-group'; exit 0; }
[ "$1" = submit ] && { [ "\${FAKE_EAS:-}" = fail ] && exit 1; echo "Submitted your app"; exit 0; }
out=""; while [ $# -gt 0 ]; do [ "$1" = --output ] && out=$2; shift; done
mkdir -p "$EAS_LOCAL_BUILD_WORKINGDIR/build/node_modules"
echo intermediate > "$EAS_LOCAL_BUILD_WORKINGDIR/build/node_modules/generated"
printf '%s\\n' "$EAS_LOCAL_BUILD_WORKINGDIR" > "$HOME/build-workspace"
echo '[SETUP_WORKINGDIR] Preparing'
echo '[RUN_FASTLANE] Compiling'
printf '\\033[32m?\\033[39m \\033[1mReuse this distribution certificate?\\033[22m (Y/n) '
read -r reply
[ "$reply" = y ] || { echo "no answer: $reply"; exit 1; }
[ "\${FAKE_EAS:-}" = slow ] && sleep 3
[ "\${FAKE_EAS:-}" = edit ] && { echo ready > "$HOME/build-ready"; while [ ! -f "$HOME/build-release" ]; do sleep 0.1; done; }
[ "\${FAKE_EAS:-}" = fail ] && { echo "Error: build failed"; exit 1; }
[ "\${FAKE_EAS:-}" = provision ] && { echo "❌ error: Provisioning profile \"*[expo] com.acme.app AdHoc\" doesn't include the currently selected device \"Phone\"."; exit 1; }
echo IPA > "$out"
`;
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'pipe' }).toString().trim();

function sandbox() {
  const home = mkdtempSync(join(tmpdir(), 'macbuild-cli-'));
  for (const folder of ['Library/Logs', 'tmp', 'bin']) mkdirSync(join(home, folder), { recursive: true });
  writeFileSync(join(home, 'bin/eas'), FAKE_EAS, { mode: 0o755 });
  const app = join(home, 'code/myapp');
  mkdirSync(app, { recursive: true });
  writeFileSync(join(app, 'eas.json'), EAS_JSON);
  const env = { ...process.env, HOME: home, TMPDIR: join(home, 'tmp'), PATH: `${join(home, 'bin')}:${process.env.PATH}` };
  for (const name of Object.keys(env)) if (name.startsWith('MACBUILD_')) delete env[name];
  env.MACBUILD_TAILSCALE = '';
  const run = (args, extra = {}) => spawnSync(MACBUILD, args, { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
  const start = (args, extra = {}) => new Promise((resolve) => {
    const child = spawn(MACBUILD, args, { env: { ...env, ...extra } });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('close', (status) => resolve({ status, stdout }));
  });
  const list = () => run(['list']).stdout.trim().split('\n').filter(Boolean).map((line) => line.split('|'));
  const calls = () => (existsSync(join(home, 'eas-calls')) ? readFileSync(join(home, 'eas-calls'), 'utf8') : '');
  return { home, app, env, run, start, list, calls, cache: join(home, '.cache/macbuild') };
}

test('editing the CLI source during a build cannot break its later submission', async () => {
  const { home, app, env, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const copiedRoot = join(home, 'runtime');
  mkdirSync(join(copiedRoot, 'bin'), { recursive: true });
  symlinkSync(join(ROOT, 'lib'), join(copiedRoot, 'lib'));
  const copied = join(copiedRoot, 'bin/macbuild');
  copyFileSync(MACBUILD, copied);
  const child = spawn(copied, ['myapp', '--submit', '--output', join(home, 'output.ipa')], { env: { ...env, FAKE_EAS: 'edit' } });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const result = new Promise((resolve) => child.on('close', resolve));
  try {
    const deadline = Date.now() + 20000;
    while (!existsSync(join(home, 'build-ready')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(existsSync(join(home, 'build-ready')), output);
    writeFileSync(copied, '#!/bin/bash\nexit 99\n) broken source\n');
    writeFileSync(join(home, 'build-release'), 'go');
    assert.equal(await result, 0, output);
    assert.match(calls(), /submit --platform ios/);
  } finally {
    child.kill('SIGKILL');
  }
});

test('submit-only uploads an existing artifact without building', () => {
  const { home, app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const artifact = join(home, 'existing.ipa');
  writeFileSync(artifact, 'original artifact');
  writeFileSync(join(app, 'eas.json'), JSON.stringify({ build: { production: { env: { APP_VARIANT: 'store' } }, release: { extends: 'production' } }, submit: { release: {} } }));
  const result = run(['myapp', '--profile', 'release', '--submit-only', artifact]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), /submit --platform ios --profile release --path .*existing\.ipa --non-interactive --wait/);
  assert.match(calls(), /APP_VARIANT=store EAS_BUILD_PROFILE=release/);
  assert.doesNotMatch(calls(), /build --platform/);
  assert.equal(readFileSync(artifact, 'utf8'), 'original artifact');
});

function otaProject() {
  const box = sandbox();
  const { home, app, run } = box;
  writeFileSync(join(app, 'eas.json'), JSON.stringify({ build: { production: { channel: 'production', environment: 'production', env: { APP_VARIANT: 'store' } } } }));
  writeFileSync(join(app, 'package.json'), '{"name":"ota-app"}');
  writeFileSync(join(app, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
  writeFileSync(join(app, '.gitignore'), 'node_modules\n.env\n');
  writeFileSync(join(app, 'ota-source.txt'), 'pushed source');
  mkdirSync(join(app, 'node_modules'));
  git(home, 'init', '-q', '--bare', 'origin.git');
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'OTA source');
  git(app, 'remote', 'add', 'origin', join(home, 'origin.git'));
  git(app, 'push', '-qu', 'origin', 'main');
  run(['add', 'myapp', app]);
  return box;
}

test('OTA publishes only the pushed source without a build or native build lock', () => {
  const { home, app, cache, run, calls } = otaProject();
  writeFileSync(join(app, 'ota-source.txt'), 'uncommitted source');
  writeFileSync(join(app, '.env'), 'APP_VARIANT=wrong');
  mkdirSync(cache, { recursive: true });
  symlinkSync(String(process.pid), join(cache, 'build.lock'));
  const result = run(['update', 'myapp', '--channel', 'production', '--message', 'Fix keyboard', '--ref', 'main']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), /update --channel production --message Fix keyboard --environment production --platform all --non-interactive/);
  assert.match(calls(), /env=no APP_VARIANT=store EAS_BUILD_PROFILE=production/);
  assert.doesNotMatch(calls(), /build --platform|submit --platform/);
  assert.equal(readFileSync(join(home, 'ota-source'), 'utf8'), 'pushed source');
  assert.equal(readlinkSync(join(cache, 'build.lock')), String(process.pid));
  const builds = join(home, '.local/share/macbuild/builds');
  const job = JSON.parse(readFileSync(join(builds, readdirSync(builds)[0], 'meta.json'), 'utf8'));
  assert.equal(job.action, 'update');
  assert.equal(job.platform, 'all');
  assert.equal(job.channel, 'production');
  assert.equal(job.updateMessage, 'Fix keyboard');
  assert.equal(job.environment, 'production');
  assert.equal(job.status, 'success');
  assert.match(job.updateUrl, /updates\/test-group/);
  assert.equal(job.ipaBytes, undefined);
  assert.doesNotMatch(git(app, 'worktree', 'list'), /update-/);
});

test('OTA rejects invalid inputs and propagates publish failures', () => {
  const { run, calls } = otaProject();
  const args = ['update', 'myapp', '--channel', 'production', '--message', 'Fix', '--ref', 'main'];
  assert.equal(run(['update', 'myapp']).status, 2);
  assert.equal(run([...args, '--submit']).status, 2);
  assert.equal(calls(), '');
  const failed = run(args, { FAKE_EAS: 'fail' });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /OTA publish failed/);
});

test('submit-only uploads an existing Android AAB without SDK setup', () => {
  const { home, app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const artifact = join(home, 'existing.aab');
  writeFileSync(artifact, 'original bundle');
  const result = run(['myapp', '--android', '--submit-only', artifact]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), /submit --platform android --profile production --path .*existing\.aab --non-interactive --wait/);
  assert.doesNotMatch(calls(), /build --platform/);
});

test('submit-only bypasses the build lock without removing it', () => {
  const { home, app, cache, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  mkdirSync(cache, { recursive: true });
  const lock = join(cache, 'build.lock');
  symlinkSync(String(process.pid), lock);
  const artifact = join(home, 'existing.ipa');
  writeFileSync(artifact, 'store artifact');
  const result = run(['myapp', '--submit-only', artifact]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(calls(), /submit --platform ios/);
  assert.equal(readlinkSync(lock), String(process.pid));
});

test('submit-only rejects missing and incompatible artifacts and reports failures', () => {
  const { home, app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  assert.equal(run(['myapp', '--submit-only', join(home, 'missing.ipa')]).status, 2);
  const artifact = join(home, 'existing.apk');
  writeFileSync(artifact, 'apk');
  assert.equal(run(['myapp', '--android', '--submit-only', artifact]).status, 2);
  const ipa = join(home, 'existing.ipa');
  writeFileSync(ipa, 'ipa');
  assert.equal(run(['myapp', '--submit-only', ipa, '--ref', 'main']).status, 2);
  assert.equal(calls(), '');
  assert.equal(run(['myapp', '--submit-only', ipa], { FAKE_EAS: 'fail' }).status, 1);
  assert.doesNotMatch(calls(), /build --platform/);
});

test('profile env is merged across extends and exported', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'macbuild-profile-')), 'eas.json');
  writeFileSync(file, JSON.stringify({
    build: {
      development: { developmentClient: true, distribution: 'internal', env: { FOO: 'parent', KEEP: '1' } },
      'less-dev': { extends: 'development', env: { APP_VARIANT: 'dev', FOO: 'child' } },
    },
  }));
  const exported = JSON.parse(execFileSync(process.execPath, [join(ROOT, 'lib/profile.mjs'), '--export-env', file, 'less-dev'], { encoding: 'utf8' }));
  assert.deepEqual(exported, { FOO: 'child', KEEP: '1', APP_VARIANT: 'dev' });
});

test('add checks names and replaces only an exact match', () => {
  const { home, app, run, list } = sandbox();
  const result = run(['add', 'my app', app]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /bad name/);
  const other = join(home, 'code/other');
  mkdirSync(other);
  writeFileSync(join(other, 'eas.json'), '{}');
  assert.equal(run(['add', 'myxapp', other]).status, 0);
  assert.equal(run(['add', 'my.app', app]).status, 0);
  assert.equal(run(['add', 'my.app', app]).status, 0);
  assert.deepEqual(list().map(([name]) => name).sort(), ['my.app', 'myxapp']);
});

test('scan keeps both apps when two share a folder name', () => {
  const { home, run, list } = sandbox();
  for (const repo of ['shop', 'blog']) {
    mkdirSync(join(home, 'code', repo, 'apps/mobile'), { recursive: true });
    writeFileSync(join(home, 'code', repo, 'apps/mobile/eas.json'), '{}');
    git(join(home, 'code', repo), 'init', '-q');
  }
  run(['scan']);
  run(['scan']);
  const mobile = list().filter(([, dir]) => dir.endsWith('apps/mobile'));
  assert.equal(mobile.length, 2);
  assert.deepEqual(mobile.map(([, dir]) => dir.split('/').at(-3)).sort(), ['blog', 'shop']);
  assert.ok(mobile.some(([name]) => name === 'mobile'));
  assert.ok(mobile.some(([name, dir]) => name === `${dir.split('/').at(-3)}-mobile`));
});

test('a build answers the prompt, delivers the IPA and cleans up', () => {
  const { home, app, run, calls, cache } = sandbox();
  run(['add', 'myapp', app]);
  const out = join(home, 'out.ipa');
  const result = run(['myapp', '--output', out]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /built: /);
  assert.equal(readFileSync(out, 'utf8'), 'IPA\n');
  assert.match(calls(), /^build --platform ios --profile development --local --output /);
  assert.match(calls(), /EAS_BUILD_PROFILE=development/);
  assert.equal(readFileSync(join(home, 'build-workspace'), 'utf8').trim(), join(cache, 'work-myapp-ios-development'));
  assert.match(calls(), /fast\.xcconfig/);
  assert.equal(existsSync(join(cache, 'work-myapp-ios-development')), false);
  assert.deepEqual(readdirSync(cache).filter((file) => file.endsWith('.ipa') || file === 'build.lock'), []);
  assert.deepEqual(readdirSync(join(home, 'tmp')).filter((file) => file.startsWith('macbuild-')), []);
  assert.ok(existsSync(join(home, 'Library/Logs/myapp-ios-build-development.log')));
  const jobs = readdirSync(join(home, '.local/share/macbuild/builds'));
  assert.equal(jobs.length, 1);
  const meta = JSON.parse(readFileSync(join(home, '.local/share/macbuild/builds', jobs[0], 'meta.json'), 'utf8'));
  assert.equal(meta.status, 'success');
  assert.equal(meta.trigger, 'cli');
  assert.equal(meta.project, 'myapp');
  assert.equal(readFileSync(join(home, '.local/share/macbuild/builds', jobs[0], 'app.ipa'), 'utf8'), 'IPA\n');
});

for (const outcome of ['success', 'fail']) test(`--fast removes its workspace after ${outcome} and preserves shared caches and history`, () => {
  const { home, app, run, cache } = sandbox();
  run(['add', 'myapp', app]);
  const shared = join(home, 'Library/Developer/Xcode/DerivedData/CompilationCache.noindex');
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, 'cached-result'), 'keep compiled output');
  const workspace = join(cache, 'work-myapp-ios-development');
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, 'stale'), 'old workspace');
  const out = join(home, 'out.ipa');
  const result = run(['myapp', '--fast', '--output', out], { FAKE_EAS: outcome });
  assert.equal(result.status, outcome === 'success' ? 0 : 1, result.stdout + result.stderr);
  assert.equal(readFileSync(join(home, 'build-workspace'), 'utf8').trim(), workspace);
  assert.equal(existsSync(workspace), false);
  assert.equal(readFileSync(join(shared, 'cached-result'), 'utf8'), 'keep compiled output');
  assert.equal(readFileSync(join(app, 'eas.json'), 'utf8'), EAS_JSON);
  assert.ok(existsSync(join(home, '.config/macbuild/projects.conf')));
  const builds = join(home, '.local/share/macbuild/builds');
  const job = join(builds, readdirSync(builds)[0]);
  assert.equal(JSON.parse(readFileSync(join(job, 'meta.json'), 'utf8')).status, outcome === 'success' ? 'success' : 'failed');
  assert.match(readFileSync(join(job, 'build.log'), 'utf8'), /Reuse this distribution certificate/);
  if (outcome === 'success') {
    assert.equal(readFileSync(out, 'utf8'), 'IPA\n');
    assert.equal(readFileSync(join(job, 'app.ipa'), 'utf8'), 'IPA\n');
  }
});

test('--no-fast uses a throwaway workspace without the compilation cache', () => {
  const { home, app, run, calls, cache } = sandbox();
  run(['add', 'myapp', app]);
  const out = join(home, 'out.ipa');
  const result = run(['myapp', '--no-fast', '--output', out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const workspace = readFileSync(join(home, 'build-workspace'), 'utf8').trim();
  assert.match(workspace, /macbuild-work\./);
  assert.doesNotMatch(workspace, /work-myapp-ios-development/);
  assert.equal(existsSync(workspace), false);
  assert.doesNotMatch(calls(), /fast\.xcconfig/);
  assert.deepEqual(readdirSync(join(home, 'tmp')).filter((file) => file.startsWith('macbuild-')), []);
  assert.equal(existsSync(join(cache, 'work-myapp-ios-development')), false);
});

test('--fast cleans up on cancellation without losing the job log', async () => {
  const { home, app, run, env, cache } = sandbox();
  run(['add', 'myapp', app]);
  const child = spawn(MACBUILD, ['myapp', '--fast', '--output', join(home, 'out.ipa')], { env: { ...env, FAKE_EAS: 'edit' }, stdio: 'ignore' });
  const finished = new Promise((resolve) => child.on('close', (status, signal) => resolve({ status, signal })));
  try {
    const deadline = Date.now() + 20000;
    while (!existsSync(join(home, 'build-ready')) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(existsSync(join(home, 'build-ready')), 'fake build reached its workspace');
    assert.ok(existsSync(join(cache, 'work-myapp-ios-development/build/node_modules/generated')));
    child.kill('SIGTERM');
    const result = await finished;
    assert.equal(result.status, 143);
    assert.equal(existsSync(join(cache, 'work-myapp-ios-development')), false);
    const builds = join(home, '.local/share/macbuild/builds');
    const job = join(builds, readdirSync(builds)[0]);
    assert.equal(JSON.parse(readFileSync(join(job, 'meta.json'), 'utf8')).status, 'cancelled');
    assert.ok(existsSync(join(job, 'build.log')));
    assert.equal(existsSync(join(cache, 'build.lock')), false);
  } finally {
    writeFileSync(join(home, 'build-release'), 'release');
    child.kill('SIGTERM');
    await finished;
  }
});

test('the build log stamps each EAS phase and writes a duration summary', () => {
  const { home, app, run } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['myapp', '--output', join(home, 'out.ipa')]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const builds = join(home, '.local/share/macbuild/builds');
  const log = readFileSync(join(builds, readdirSync(builds)[0], 'build.log'), 'utf8');
  assert.match(log, /\[SETUP_WORKINGDIR\] \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(log, /\[RUN_FASTLANE\] \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  assert.match(log, /macbuild: phase times/);
  assert.match(log, /SETUP_WORKINGDIR\s+\S+/);
  assert.match(log, /total\s+\S+/);
});

test('a failed build reports the failure', () => {
  const { home, app, run } = sandbox();
  run(['add', 'myapp', app]);
  const out = join(home, 'out.ipa');
  const result = run(['myapp', '--output', out], { FAKE_EAS: 'fail' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /build failed/);
  assert.equal(existsSync(out), false);
  const jobs = readdirSync(join(home, '.local/share/macbuild/builds'));
  assert.equal(jobs.length, 1);
  const meta = JSON.parse(readFileSync(join(home, '.local/share/macbuild/builds', jobs[0], 'meta.json'), 'utf8'));
  assert.equal(meta.status, 'failed');
  assert.equal(meta.trigger, 'cli');
});

test('--install without a device stops before building', () => {
  const { app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['myapp', '--install']);
  assert.equal(result.status, 2);
  assert.match(result.stdout, /MACBUILD_DEVICE/);
  assert.equal(calls(), '');
});

test('a second build waits for the first', async () => {
  const { home, app, run, start } = sandbox();
  run(['add', 'myapp', app]);
  const first = start(['myapp', '--output', join(home, 'first.ipa')], { FAKE_EAS: 'slow' });
  await new Promise((resolve) => { setTimeout(resolve, 1000); });
  // The second build has a log of its own, the way the web UI starts builds, so the wait shows there too.
  const log = join(home, 'second.log');
  const second = await start(['myapp', '--output', join(home, 'second.ipa')], { MACBUILD_LOG: log });
  assert.equal((await first).status, 0);
  assert.equal(second.status, 0, second.stdout);
  assert.match(second.stdout, /waiting for the build already running/);
  assert.match(readFileSync(log, 'utf8'), /waiting for the build already running/);
  assert.ok(existsSync(join(home, 'first.ipa')) && existsSync(join(home, 'second.ipa')));
});

test('a lock left by a build that died is taken over', () => {
  const { home, app, run, cache } = sandbox();
  run(['add', 'myapp', app]);
  mkdirSync(cache, { recursive: true });
  symlinkSync(String(spawnSync('true').pid), join(cache, 'build.lock'));
  const result = run(['myapp', '--output', join(home, 'out.ipa')]);
  assert.equal(result.status, 0, result.stdout);
  assert.doesNotMatch(result.stdout, /waiting/);
});

test('--ref prefers pnpm when packageManager says so, even with a leftover package-lock.json', () => {
  const { home, run, cache } = sandbox();
  writeFileSync(join(home, 'bin/pnpm'), '#!/bin/bash\necho "$*" >> "$HOME/pnpm-calls"\n', { mode: 0o755 });
  writeFileSync(join(home, 'bin/npm'), '#!/bin/bash\necho "$*" >> "$HOME/npm-calls"\n', { mode: 0o755 });
  const app = join(home, 'code/pnpmapp');
  mkdirSync(join(app, 'node_modules'), { recursive: true });
  writeFileSync(join(app, 'eas.json'), EAS_JSON);
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'pnpmapp', packageManager: 'pnpm@9.15.0' }));
  writeFileSync(join(app, 'package-lock.json'), '{ "name": "leftover" }\n');
  writeFileSync(join(app, 'pnpm-lock.yaml'), 'lockfileVersion: "9.0"\n');
  writeFileSync(join(app, '.gitignore'), 'node_modules\n');
  git(home, 'init', '-q', '--bare', 'origin.git');
  git(app, 'init', '-q', '-b', 'main');
  git(app, 'add', '.');
  git(app, 'commit', '-qm', 'first');
  git(app, 'remote', 'add', 'origin', join(home, 'origin.git'));
  git(app, 'push', '-q', 'origin', 'main');
  run(['add', 'pnpmapp', app]);
  const result = run(['pnpmapp', '--ref', 'main', '--output', join(home, 'out.ipa')]);
  assert.equal(result.status, 0, result.stdout);
  const log = readFileSync(join(home, 'Library/Logs/pnpmapp-ios-build-development.log'), 'utf8');
  assert.match(log, /dependencies from pnpm-lock.yaml/);
  assert.match(log, /dropping package-lock.json so eas uses pnpm-lock.yaml/);
  assert.equal(existsSync(join(home, 'npm-calls')), false);
});

test('--ref builds a clean checkout of a monorepo app reached through a symlink', () => {
  const { home, run, calls, cache } = sandbox();
  const repo = join(home, 'code/mono');
  const app = join(repo, 'apps/mobile');
  mkdirSync(join(repo, 'node_modules'), { recursive: true });
  mkdirSync(app, { recursive: true });
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n.env\n');
  writeFileSync(join(repo, 'package-lock.json'), '{}\n');
  writeFileSync(join(app, 'eas.json'), EAS_JSON);
  git(home, 'init', '-q', '--bare', 'origin.git');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  git(repo, 'remote', 'add', 'origin', join(home, 'origin.git'));
  git(repo, 'push', '-q', 'origin', 'main');
  writeFileSync(join(app, '.env'), 'KEY=1\n');
  writeFileSync(join(app, 'uncommitted.txt'), 'local only\n');
  symlinkSync(repo, join(home, 'linked'));
  run(['add', 'mobile', join(home, 'linked/apps/mobile')]);
  const result = run(['mobile', '--ref', 'main', '--output', join(home, 'out.ipa')]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(result.stdout, /local files not on GitHub/);
  assert.match(result.stdout, /uncommitted\.txt/);
  assert.match(result.stdout, /macbuild commit mobile --push/);
  assert.match(calls(), new RegExp(`cwd=${cache}/src/mobile/apps/mobile env=yes`));
  assert.equal(existsSync(join(cache, 'src/mobile')), false);
});

test('Android builds an APK for development and refuses to install an AAB', () => {
  const { home, app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['myapp', '--android', '--output', join(home, 'out.apk')]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(calls(), /^build --platform android --profile development --local --output .*\.apk /);
  assert.ok(existsSync(join(home, 'out.apk')));
  const aab = run(['myapp', '--android', '--profile', 'production', '--install']);
  assert.equal(aab.status, 2);
  assert.match(aab.stdout, /AAB/);
  assert.equal(run(['myapp', '--android', '--testflight']).status, 2);
});

test('a simulator profile builds a .tar.gz, and an unknown profile is refused', () => {
  const { home, app, run, calls } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['myapp', '--profile', 'simulator', '--output', join(home, 'sim.tar.gz')]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(calls(), /--profile simulator --local --output .*\.tar\.gz /);
  const missing = run(['myapp', '--profile', 'nope']);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /no build profile "nope"/);
  const data = join(home, '.local/share/macbuild/builds');
  const before = readdirSync(data).length;
  const uiLog = join(home, 'ui.log');
  const hidden = run(['myapp', '--profile', 'nope'], { MACBUILD_LOG: uiLog });
  assert.equal(hidden.status, 1);
  assert.match(readFileSync(uiLog, 'utf8'), /no build profile "nope"/);
  assert.equal(readdirSync(data).length, before);
});

test('builds, log and show read dashboard history', () => {
  const { home, run } = sandbox();
  const data = join(home, '.local/share/macbuild/builds');
  const one = join(data, '20260101010101-myapp');
  const two = join(data, '20260102020202-other');
  mkdirSync(one, { recursive: true });
  mkdirSync(two, { recursive: true });
  writeFileSync(join(one, 'meta.json'), JSON.stringify({
    id: '20260101010101-myapp', project: 'myapp', profile: 'development', status: 'failed',
    reason: 'no build profile "less-dev"', createdAt: 100,
  }));
  writeFileSync(join(one, 'build.log'), 'source: main\nno build profile "less-dev" in eas.json\n');
  writeFileSync(join(two, 'meta.json'), JSON.stringify({
    id: '20260102020202-other', project: 'other', profile: 'production', status: 'success', createdAt: 200,
  }));
  writeFileSync(join(two, 'build.log'), 'Build successful\n');
  const list = run(['builds']);
  assert.equal(list.status, 0, list.stdout);
  assert.match(list.stdout, /20260102020202-other\tsuccess\tother/);
  assert.match(list.stdout, /20260101010101-myapp\tfailed\tmyapp/);
  const latest = run(['show']);
  assert.equal(JSON.parse(latest.stdout).id, '20260102020202-other');
  const mine = run(['log', 'myapp']);
  assert.match(mine.stdout, /no build profile "less-dev"/);
  const dumped = JSON.parse(run(['builds', '--json']).stdout);
  assert.equal(dumped[0].id, '20260102020202-other');
  assert.equal(dumped.length, 2);
});

test('doctor --json lists checks', () => {
  const { app, run } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['doctor', '--json']);
  const data = JSON.parse(result.stdout.trim().split('\n').at(-1));
  assert.equal(typeof data.ok, 'boolean');
  assert.equal(data.ok, !data.items.some((item) => item.status === 'miss'));
  assert.ok(data.items.some((item) => item.id === 'node' && item.status === 'ok'));
  assert.ok(data.items.some((item) => item.id === 'projects' && item.status === 'ok'));
  assert.ok(data.items.some((item) => item.id === 'eas-cli' && item.status === 'ok'));
});

test('doctor reports Tailscale serve, and setup --tailscale publishes it', () => {
  const { home, app, run } = sandbox();
  run(['add', 'myapp', app]);
  const ts = join(home, 'bin/tailscale');
  writeFileSync(ts, `#!/bin/bash
echo "$*" >> "$HOME/ts-calls"
case "$1 $2" in
  "status --json")
    if [ -f "$HOME/ts-up" ]; then echo '{"BackendState":"Running","Self":{"Online":true,"DNSName":"mac.example.ts.net."}}'
    else echo '{"BackendState":"Stopped","Self":{}}'; fi;;
  status) [ -f "$HOME/ts-up" ] || { echo "Tailscale is stopped."; exit 1; };;
  "serve status")
    if [ -f "$HOME/ts-serve" ]; then echo "https://mac.example.ts.net:8443 (tailnet only)"; echo "|-- / proxy http://127.0.0.1:4180"
    else echo "No serve config"; fi;;
  "serve --bg") touch "$HOME/ts-serve"; echo "Serve started";;
esac
[ "$1" = up ] && touch "$HOME/ts-up"
exit 0
`, { mode: 0o755 });
  const env = { MACBUILD_TAILSCALE: ts };
  const stopped = run(['doctor', '--json'], env);
  const down = JSON.parse(stopped.stdout.trim().split('\n').at(-1));
  const tsItem = down.items.find((item) => item.id === 'tailscale');
  assert.equal(tsItem.status, 'miss');
  assert.match(tsItem.detail, /stopped/);
  const started = run(['setup', '--tailscale'], env);
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.match(started.stdout, /https:\/\/mac\.example\.ts\.net:8443/);
  assert.match(readFileSync(join(home, 'ts-calls'), 'utf8'), /^up /m);
  assert.match(readFileSync(join(home, 'ts-calls'), 'utf8'), /serve --bg --https=8443/);
  const ok = JSON.parse(run(['doctor', '--json'], env).stdout.trim().split('\n').at(-1));
  assert.equal(ok.items.find((item) => item.id === 'tailscale').status, 'ok');
});

test('the dashboard app.js parses', () => {
  execFileSync(process.execPath, ['--check', join(ROOT, 'ui/public/app.js')]);
});

test('the menu bar LaunchAgent waits for Aqua', () => {
  const text = readFileSync(join(ROOT, 'install-ui.sh'), 'utf8');
  assert.match(text, /<key>LimitLoadToSessionType<\/key><string>Aqua<\/string>/);
  assert.match(text, /<key>ProcessType<\/key><string>Interactive<\/string>/);
});

test('setup prints status and can turn login on', () => {
  const { home, run } = sandbox();
  mkdirSync(join(home, 'Library/LaunchAgents'), { recursive: true });
  const plist = join(home, 'Library/LaunchAgents/local.macbuild.ui.plist');
  writeFileSync(plist, '<?xml version="1.0"?>\n<plist><dict><key>RunAtLoad</key><false/></dict></plist>\n');
  const status = run(['setup']);
  assert.equal(status.status, 0, status.stdout + status.stderr);
  assert.match(status.stdout, /login\s+off/);
  assert.match(status.stdout, /dashboard/);
  const on = run(['setup', '--login']);
  assert.equal(on.status, 0, on.stdout + on.stderr);
  assert.match(readFileSync(plist, 'utf8'), /<true\/>/);
  assert.match(run(['setup']).stdout, /login\s+on/);
});

test('a profile’s env is set before eas so app.config sees APP_VARIANT', () => {
  const { home, app, run, calls } = sandbox();
  writeFileSync(join(app, 'eas.json'), JSON.stringify({
    build: { development: { developmentClient: true, distribution: 'internal', env: { APP_VARIANT: 'dev' } } },
  }));
  run(['add', 'myapp', app]);
  const result = run(['myapp', '--output', join(home, 'out.ipa')]);
  assert.equal(result.status, 0, result.stdout);
  assert.match(calls(), /APP_VARIANT=dev/);
});

test('--skip-unchanged reuses a build whose native code is the same', () => {
  const { home, app, run, calls } = sandbox();
  // A stand-in for the project's own @expo/fingerprint: the hash comes from FAKE_FP.
  mkdirSync(join(app, 'node_modules/@expo/fingerprint'), { recursive: true });
  writeFileSync(join(app, 'node_modules/@expo/fingerprint/package.json'), '{"name":"@expo/fingerprint","main":"index.js"}');
  writeFileSync(join(app, 'node_modules/@expo/fingerprint/index.js'), 'exports.createFingerprintAsync = async (dir, options) => ({ hash: `${process.env.FAKE_FP}-${options.platforms[0]}` });');
  run(['add', 'myapp', app]);
  const builds = () => calls().split('\n').filter((line) => line.startsWith('build ')).length;
  assert.equal(run(['myapp', '--skip-unchanged', '--output', join(home, 'one.ipa')], { FAKE_FP: 'aaa' }).status, 0);
  const again = run(['myapp', '--skip-unchanged', '--output', join(home, 'two.ipa')], { FAKE_FP: 'aaa' });
  assert.equal(again.status, 0, again.stdout);
  assert.match(again.stdout, /native code unchanged/);
  assert.equal(builds(), 1);
  assert.equal(existsSync(join(home, 'two.ipa')), false);
  assert.equal(run(['myapp', '--skip-unchanged', '--output', join(home, 'three.ipa')], { FAKE_FP: 'bbb' }).status, 0);
  assert.equal(builds(), 2);
  assert.match(readFileSync(join(home, '.local/share/macbuild/fingerprints'), 'utf8'), /myapp\|development\|ios\|bbb-ios\|/);
  assert.equal(run(['myapp', '--skip-unchanged', '--submit'], { FAKE_FP: 'bbb' }).status, 2);
});

test('a failed build names a known cause and its fix', () => {
  const { app, run } = sandbox();
  run(['add', 'myapp', app]);
  const result = run(['myapp'], { FAKE_EAS: 'provision' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /likely cause: The provisioning profile is missing this device/);
  assert.match(result.stdout, /eas device:create/);
});

function xcodeApp(root) {
  const dir = join(root, 'code/native');
  mkdirSync(join(dir, 'Demo.xcodeproj/xcshareddata/xcschemes'), { recursive: true });
  writeFileSync(join(dir, 'Demo.xcodeproj/xcshareddata/xcschemes/Demo.xcscheme'), '<scheme/>');
  writeFileSync(join(dir, 'Config.xcconfig'), 'PRODUCT_BUNDLE_IDENTIFIER = com.favdevs.demo\n');
  writeFileSync(join(dir, 'App.swift'), 'import SwiftUI\n');
  return dir;
}

test('add and scan accept a native Xcode app without eas.json', () => {
  const { home, run, list } = sandbox();
  const dir = xcodeApp(home);
  const empty = join(home, 'code/empty');
  mkdirSync(empty, { recursive: true });
  const missing = run(['add', 'ghost', empty]);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /no eas.json or Xcode project/);
  assert.equal(run(['add', 'demo', dir]).status, 0);
  assert.deepEqual(list(), [['demo', dir]]);
  run(['add', 'demo', dir]);
  assert.equal(list().length, 1);
  const other = join(home, 'code/other');
  mkdirSync(join(other, 'Other.xcodeproj'), { recursive: true });
  run(['scan']);
  assert.ok(list().some(([name, path]) => name === 'other' && path === other));
});

test('an Xcode app is built with xcodebuild and packed as an IPA', () => {
  const { home, run } = sandbox();
  const dir = xcodeApp(home);
  writeFileSync(join(home, 'bin/xcodebuild'), `#!/bin/bash
derived=""; config=Debug; sdk=iphoneos
while [ $# -gt 0 ]; do
  case "$1" in
    -derivedDataPath) derived=$2; shift;;
    -configuration) config=$2; shift;;
    -sdk) sdk=$2; shift;;
  esac
  shift
done
echo "xcodebuild config=$config sdk=$sdk derived=$derived" >> "$HOME/xcode-calls"
product="$derived/Build/Products/$config-$sdk"
mkdir -p "$product/Demo.app"
echo app > "$product/Demo.app/Info.plist"
`, { mode: 0o755 });
  run(['add', 'demo', dir]);
  const out = join(home, 'demo.ipa');
  const result = run(['demo', '--output', out]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /built: /);
  assert.equal(existsSync(out), true);
  const calls = readFileSync(join(home, 'xcode-calls'), 'utf8');
  assert.match(calls, /config=Debug sdk=iphoneos/);
  assert.doesNotMatch(calls, /eas /);
  assert.equal(run(['demo', '--android']).status, 2);
  assert.equal(run(['update', 'demo', '--channel', 'production', '--message', 'x', '--ref', 'main']).status, 2);
  assert.equal(run(['demo', '--submit']).status, 2);
});

test('the eas guard blocks cloud builds only', () => {
  const { home } = sandbox();
  const bin = join(home, 'guard');
  mkdirSync(bin);
  copyFileSync(join(ROOT, 'bin/eas-guard'), join(bin, 'eas'));
  writeFileSync(join(bin, 'eas.real'), '#!/bin/sh\necho real eas "$@"\n', { mode: 0o755 });
  const eas = (...args) => spawnSync('bash', [join(bin, 'eas'), ...args], { encoding: 'utf8' });
  assert.equal(eas('build', '--platform', 'ios').status, 64);
  assert.equal(eas('build:resign').status, 64);
  assert.equal(eas('workflow:run', 'x.yml').status, 64);
  assert.equal(eas('build', '--platform', 'ios', '--local').stdout, 'real eas build --platform ios --local\n');
  assert.equal(eas('build:list').status, 0);
  assert.equal(eas('whoami').status, 0);
});

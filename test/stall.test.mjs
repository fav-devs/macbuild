// A build that stops to ask something: spotting the question (lib/prompt.mjs), `macbuild wait` and `macbuild answer`,
// and bin/macbuild's own watcher around a stand-in eas.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { answer, keysFor } from '../lib/answer.mjs';
import { pendingQuestion } from '../lib/prompt.mjs';
import { waitFor } from '../lib/wait.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

test('sees an unanswered question and not an answered one', () => {
  const asked = '\x1b[?25l\x1b[2K\x1b[1G\x1b[36m?\x1b[39m Would you like to install expo-updates? \x1b[90m›\x1b[39m (Y/n)';
  assert.match(pendingQuestion(`building\r\n${asked}`), /^\? Would you like to install expo-updates\?/);
  assert.equal(pendingQuestion(`${asked}\x1b[2K\x1b[1G✔ Would you like to install expo-updates? … yes\r\n`), null);
  assert.equal(pendingQuestion('? Which account? › - Use arrow-keys.\r\n❯   one\r\n    two\r\n'), '? Which account? › - Use arrow-keys.\n❯ one\n  two');
  assert.equal(pendingQuestion('?? app/modules/thing.json\n[RUN_FASTLANE] ▸ Compiling\n'), null);
});

function job(log, meta = {}) {
  const data = mkdtempSync(join(tmpdir(), 'macbuild-stall-'));
  const dir = join(data, '20260101000000-a');
  mkdirSync(dir);
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({ id: '20260101000000-a', project: 'a', status: 'running', createdAt: 1, ...meta }));
  writeFileSync(join(dir, 'build.log'), log);
  return { data, log: join(dir, 'build.log') };
}

test('wait returns 3 with the question, and answer sends the reply', async () => {
  const { data, log } = job('? Continue? › (Y/n)');
  writeFileSync(`${log}.waiting`, '? Continue? › (Y/n)\n');
  const got = await waitFor({ data, silent: true });
  assert.equal(got.code, 3);
  assert.equal(got.summary.status, 'needs-input');
  assert.match(got.summary.question, /Continue/);
  answer('a', ['no'], { data });
  assert.deepEqual(JSON.parse(readFileSync(`${log}.answer`, 'utf8')), { text: 'n\n' });
  assert.ok(!existsSync(`${log}.waiting`));
  assert.throws(() => answer('a', ['no'], { data }), /waiting for an answer/);
});

test('a menu is answered by moving to the choice, never with y or n', () => {
  const menu = '? Set up push? › - Use arrow-keys.\n❯ Yes\n  No\n  No, don\'t ask again';
  assert.equal(keysFor(menu, ['no']), '\u001b[B\n');
  assert.equal(keysFor(menu, ['yes']), '\n');
  assert.equal(keysFor(menu, ['No,', 'don\'t', 'ask', 'again']), '\u001b[B\u001b[B\n');
  assert.throws(() => keysFor(menu, ['maybe']), /one of its choices/);
  assert.equal(keysFor('? Name? ›', ['My', 'App']), 'My App\n');
  assert.equal(keysFor('? Continue? › (Y/n)', ['no']), 'n\n');
});

test('answer won’t carry a password', () => {
  const { data, log } = job('');
  writeFileSync(`${log}.waiting`, 'Password (for someone): ›\n');
  assert.throws(() => answer('a', ['hunter2'], { data }), /secret/);
});

test('wait reports a silent build, unless told not to', async () => {
  const { data, log } = job('compiling\n');
  const old = new Date(Date.now() - 700000);
  utimesSync(log, old, old);
  const got = await waitFor({ data, silent: true });
  assert.equal(got.code, 3);
  assert.equal(got.summary.status, 'stalled');
  assert.equal(got.summary.lastLine, 'compiling');
  assert.equal((await waitFor({ data, silent: true, stall: 0, timeout: 1 })).code, 124);
});

// bin/macbuild's prompt list and run_eas, as they are, around a fake eas.
const FAKE = '#!/bin/bash\nprintf "starting\\n? Continue with the fake? \\xe2\\x80\\xba (Y/n)"\nread -r -n 1 reply\nprintf "\\n\\xe2\\x9c\\x94 Continue with the fake? %s\\n" "$reply"\n[ "$reply" = y ]\n';
function watcher(env, eas = FAKE) {
  const dir = mkdtempSync(join(tmpdir(), 'macbuild-watch-'));
  const script = readFileSync(join(ROOT, 'bin/macbuild'), 'utf8');
  const part = script.slice(script.indexOf('SPECS=('), script.indexOf('node "$ROOT/lib/phases.mjs"'));
  assert.ok(part.includes('run_eas()'));
  writeFileSync(join(dir, 'eas'), eas, { mode: 0o755 });
  writeFileSync(join(dir, 'run.sh'), `set -u\nROOT=${JSON.stringify(ROOT)}; LOG=${JSON.stringify(join(dir, 'build.log'))}; NAME=a; JOB_ID=""\n: > "$LOG"\nclean() { sed $'s/\\033\\\\[[0-9;?]*[A-Za-z]//g' "$LOG"; }\n${part}return $status\n}\nrun_eas build\n`);
  const child = spawn('bash', [join(dir, 'run.sh')], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, ...env } });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const done = new Promise((resolve) => { child.on('close', (code) => resolve({ code, out, log: readFileSync(join(dir, 'build.log'), 'utf8') })); });
  return { done, log: join(dir, 'build.log') };
}
const mac = { skip: process.platform !== 'darwin', timeout: 60000 };

test('the watcher reports a question and passes the answer on', mac, async () => {
  const run = watcher({ MACBUILD_QUESTION_SECONDS: '2', MACBUILD_PROMPT_TIMEOUT: '40' });
  for (let i = 0; i < 150 && !existsSync(`${run.log}.waiting`); i += 1) await sleep(100);
  assert.match(readFileSync(`${run.log}.waiting`, 'utf8'), /Continue with the fake/);
  writeFileSync(`${run.log}.answer`, `${JSON.stringify({ text: 'y\n' })}\n`);
  const { code, out, log } = await run.done;
  assert.equal(code, 0, out + log);
  assert.match(out, /waiting for an answer/);
  assert.match(log, /longest quiet \d+s/);
});

test('the watcher stops a build nobody answers', mac, async () => {
  const { code, out, log } = await watcher({ MACBUILD_QUESTION_SECONDS: '2', MACBUILD_PROMPT_TIMEOUT: '3' }).done;
  assert.notEqual(code, 0, out);
  assert.match(log, /macbuild: stopped: nobody answered: \? Continue with the fake/);
});

// eas-cli's copy, wherever npm put it: `which eas` may be a wrapper script rather than a link into the package.
const PROMPTS = (() => {
  try { return join(execFileSync('npm', ['root', '-g']).toString().trim(), 'eas-cli/node_modules/prompts'); } catch { return ''; }
})();

test('the real prompts library takes the replies', { ...mac, skip: mac.skip || !existsSync(PROMPTS) }, async () => {
  const run = watcher({ MACBUILD_QUESTION_SECONDS: '2', MACBUILD_PROMPT_TIMEOUT: '40' }, `#!/usr/bin/env node
const prompts = require(${JSON.stringify(PROMPTS)});
(async () => {
  const a = await prompts({ type: 'confirm', name: 'v', message: 'Install updates?', initial: true });
  const b = await prompts({ type: 'select', name: 'v', message: 'Set up push?', choices: [{ title: 'Yes', value: 'yes' }, { title: 'No', value: 'no' }, { title: 'Never ask', value: 'never' }] });
  console.log('GOT ' + a.v + ' ' + b.v);
})();
`);
  const data = dirname(dirname(run.log));
  const reply = async (match, word) => {
    for (let i = 0; i < 300; i += 1) {
      if (existsSync(`${run.log}.waiting`) && readFileSync(`${run.log}.waiting`, 'utf8').includes(match)) {
        const text = keysFor(readFileSync(`${run.log}.waiting`, 'utf8').trim(), [word]);
        rmSync(`${run.log}.waiting`);
        writeFileSync(`${run.log}.answer`, `${JSON.stringify({ text })}\n`);
        return;
      }
      await sleep(100);
    }
    throw new Error(`never asked: ${match} in ${data}`);
  };
  await reply('Install updates?', 'no');
  await reply('Set up push?', 'no');
  const { code, log } = await run.done;
  assert.equal(code, 0, log);
  assert.match(log, /GOT false no/);
});

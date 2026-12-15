import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

// ~/Documents moved to another disk and linked back is enough to reach macbuild through a symlink.
test('the scripts macbuild runs still work when it is reached through a symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'macbuild-link-'));
  try {
    symlinkSync(ROOT, join(dir, 'macbuild'));
    const out = execFileSync(process.execPath, [join(dir, 'macbuild/lib/history.mjs'), 'start', '--project', 'notes', '--profile', 'development', '--platform', 'ios', '--dir', dir], {
      encoding: 'utf8', env: { ...process.env, MACBUILD_DATA: join(dir, 'builds') },
    });
    assert.match(out, /^id=\S+-notes$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('no script compares its own path with argv[1] without resolving symlinks', () => {
  for (const name of readdirSync(join(ROOT, 'lib')).filter((file) => file.endsWith('.mjs'))) {
    assert.doesNotMatch(readFileSync(join(ROOT, 'lib', name), 'utf8'), /pathToFileURL\((?:resolve\()?process\.argv\[1\]/, name);
  }
});

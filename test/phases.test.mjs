import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { colonizeOffset, formatDuration, formatPhaseSummary, parsePhaseTimes } from '../lib/phases.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

test('parsePhaseTimes prefers the ISO stamp on a later line of the same phase', () => {
  const text = [
    '[SETUP_WORKINGDIR] Preparing workingdir /tmp/work',
    '[SETUP_WORKINGDIR] 2026-11-08T04:47:27-08:00',
    '[RUN_FASTLANE] Compiling',
    '[RUN_FASTLANE] 2026-11-08T04:55:01-08:00',
  ].join('\n');
  const phases = parsePhaseTimes(text, { now: 99 });
  assert.equal(phases.length, 2);
  assert.equal(phases[0].name, 'SETUP_WORKINGDIR');
  assert.equal(phases[1].name, 'RUN_FASTLANE');
  assert.equal(phases[0].at, Date.parse('2026-11-08T04:47:27-08:00'));
  assert.equal(phases[1].at, Date.parse('2026-11-08T04:55:01-08:00'));
});

test('parsePhaseTimes keeps earlier poll times when the log has no stamps', () => {
  const previous = [{ name: 'INSTALL_PODS', at: 1000 }];
  const phases = parsePhaseTimes('[INSTALL_PODS] Installing\n[RUN_FASTLANE] Compiling\n', { now: 5000, previous });
  assert.deepEqual(phases, [
    { name: 'INSTALL_PODS', at: 1000 },
    { name: 'RUN_FASTLANE', at: 5000 },
  ]);
});

test('parsePhaseTimes accepts bash %z offsets without a colon', () => {
  assert.equal(colonizeOffset('2026-11-08T04:47:27-0800'), '2026-11-08T04:47:27-08:00');
  const phases = parsePhaseTimes('[UPDATE] 2026-11-08T04:47:27-0800 Publishing OTA\n');
  assert.equal(phases[0].at, Date.parse('2026-11-08T04:47:27-08:00'));
});

test('formatPhaseSummary lists each phase and a total', () => {
  const summary = formatPhaseSummary([
    { name: 'SETUP_WORKINGDIR', at: 0 },
    { name: 'RUN_FASTLANE', at: 2000 },
  ], 125000);
  assert.match(summary, /^macbuild: phase times\n/);
  assert.match(summary, /SETUP_WORKINGDIR\s+2s/);
  assert.match(summary, /RUN_FASTLANE\s+2m 03s/);
  assert.match(summary, /total\s+2m 05s\n$/);
  assert.equal(formatDuration(4000), '4s');
  assert.equal(formatPhaseSummary([]), '');
});

test('eas_pty stamps a phase split across reads once', () => {
  const script = `
import importlib.util
from datetime import datetime, timezone, timedelta
from pathlib import Path
spec = importlib.util.spec_from_file_location('eas_pty', Path(r'${join(ROOT, 'lib/eas_pty.py')}'))
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
clock = lambda: datetime(2026, 11, 8, 4, 47, 27, tzinfo=timezone(timedelta(hours=-8)))
stamp = mod.PhaseStamp(clock=clock)
first = stamp.extra(b'[RUN_FASTLA')
second = stamp.extra(b'NE] Compiling\\n')
third = stamp.extra(b'[RUN_FASTLANE] still compiling\\n')
print(first.decode() + '|' + second.decode() + '|' + third.decode())
`;
  const result = spawnSync('python3', ['-c', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '|[RUN_FASTLANE] 2026-11-08T04:47:27-08:00\n|\n');
});

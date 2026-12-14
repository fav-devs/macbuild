// EAS logs `[PHASE] …` with no times. eas_pty injects `[PHASE] 2026-11-08T04:47:27-08:00`
// on first sight so two builds can be compared. Dashboard timings prefer those stamps.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PHASE_LINE = /\[([A-Z][A-Z_]{3,})\]([^\n\r]*)/g;
const ISO = /(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:?\d{2})?)/;

export function colonizeOffset(stamp) {
  return String(stamp).replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
}

export function parsePhaseTimes(text, { now = Date.now(), submit = false, previous = [] } = {}) {
  const prevAt = new Map((previous ?? []).map((phase) => [phase.name, phase.at]));
  const order = [];
  const times = new Map();
  for (const match of String(text).matchAll(PHASE_LINE)) {
    const name = match[1];
    if (!times.has(name)) {
      order.push(name);
      times.set(name, undefined);
    }
    if (times.get(name) != null) continue;
    const iso = match[2].match(ISO);
    if (!iso) continue;
    const at = Date.parse(colonizeOffset(iso[1]));
    if (!Number.isNaN(at)) times.set(name, at);
  }
  const phases = order.map((name) => ({
    name,
    at: times.get(name) ?? prevAt.get(name) ?? now,
  }));
  if (submit && !order.includes('SUBMIT')) phases.push({ name: 'SUBMIT', at: prevAt.get('SUBMIT') ?? now });
  return phases;
}

export function formatDuration(ms) {
  const seconds = Math.max(0, Math.round(Number(ms) / 1000));
  if (seconds >= 3600) return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

export function formatPhaseSummary(phases, endedAt = Date.now()) {
  if (!phases.length) return '';
  const width = Math.max(5, ...phases.map((phase) => phase.name.length));
  const lines = ['macbuild: phase times'];
  for (let i = 0; i < phases.length; i += 1) {
    const end = phases[i + 1]?.at ?? endedAt;
    lines.push(`  ${phases[i].name.padEnd(width)}  ${formatDuration(end - phases[i].at)}`);
  }
  lines.push(`  ${'total'.padEnd(width)}  ${formatDuration(endedAt - phases[0].at)}`);
  return `${lines.join('\n')}\n`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const file = process.argv[2];
  if (!file) process.exit(0);
  const text = readFileSync(file, 'utf8');
  process.stdout.write(formatPhaseSummary(parsePhaseTimes(text)));
}

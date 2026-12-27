// The question a build is sitting on, if it is sitting on one. eas asks in the form "? Text › (Y/n)" and redraws the
// line with ✔ once it is answered. Nobody is at that terminal: only macbuild can answer.
//   node lib/prompt.mjs <log file>   prints the unanswered question, with a menu's choices, or nothing
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { isMain } from './is-main.mjs';

export function pendingQuestion(text) {
  const lines = text.replace(/\x1b\[(?:2K|1G|0?J)/g, '\n').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/[\r\n]+/).filter((line) => line.trim()).slice(-40);
  let at = -1;
  for (let i = lines.length - 1; i >= 0 && at < 0; i -= 1) {
    if (/^\s*\? \S/.test(lines[i]) || /[([](?:y\/n|yes\/no)[)\]]\s*[:?›]?\s*$/i.test(lines[i]) || /password[^:]{0,60}:\s*›?\s*$/i.test(lines[i])) at = i;
  }
  // Answered, or the build has moved on past it.
  if (at < 0 || lines.slice(at + 1).some((line) => /^\s*(✔|✖|√|\[[A-Z_]{3,}\])/.test(line))) return null;
  // A menu's choices follow its question, one a line, with ❯ on the highlighted one.
  const choices = [];
  for (const line of lines.slice(at + 1)) {
    if (!/^\s*(❯|\s{2})\s*\S/.test(line)) break;
    choices.push(`${/^\s*❯/.test(line) ? '❯' : ' '} ${line.replace(/^\s*❯?\s*/, '').trimEnd().slice(0, 120)}`);
  }
  if (!choices.some((choice) => choice.startsWith('❯'))) choices.length = 0;
  return [lines[at].trim().slice(0, 300), ...choices.slice(0, 20)].join('\n');
}

// The end of a log that may be many megabytes.
export function tailOf(file, bytes = 16000) {
  const handle = openSync(file, 'r');
  try {
    const { size } = fstatSync(handle);
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(handle, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString('utf8');
  } finally { closeSync(handle); }
}

if (isMain(import.meta.url)) {
  try { process.stdout.write(pendingQuestion(tailOf(process.argv[2])) ?? ''); } catch {}
}

// Answers the question a running build is waiting on.
//   macbuild answer <id|project> yes|no|enter|up|down|TEXT
//   on a menu: the choice's text, or enter|up|down
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isMain } from './is-main.mjs';
import { loadJobs } from './wait.mjs';

const MOVES = { enter: '\n', up: '\u001b[A', down: '\u001b[B' };
const YES_NO = { yes: 'y\n', y: 'y\n', no: 'n\n', n: 'n\n' };

/** What to type for these words. A menu takes the arrows to the chosen line: y or n there would pick the highlighted one. */
export function keysFor(question, words) {
  if (words.every((word) => word.toLowerCase() in MOVES)) return words.map((word) => MOVES[word.toLowerCase()]).join('');
  const reply = words.join(' ');
  const choices = question.split('\n').slice(1);
  if (!choices.length) {
    if (/use arrow-keys/i.test(question)) throw new Error('That’s a menu and its choices can’t be read. Reply with down, up and enter.');
    return YES_NO[reply.toLowerCase()] ?? `${reply}\n`;
  }
  const names = choices.map((choice) => choice.slice(2).toLowerCase());
  let wanted = names.indexOf(reply.toLowerCase());
  if (wanted < 0) {
    const starts = names.flatMap((name, index) => (name.startsWith(reply.toLowerCase()) ? [index] : []));
    if (starts.length === 1) [wanted] = starts;
  }
  if (wanted < 0) throw new Error(`That’s a menu. Reply with one of its choices:\n${choices.map((choice) => `  ${choice.slice(2)}`).join('\n')}`);
  const from = choices.findIndex((choice) => choice.startsWith('❯'));
  return `${(wanted > from ? MOVES.down : MOVES.up).repeat(Math.abs(wanted - from))}\n`;
}

export function answer(query, words, { data } = {}) {
  const waiting = loadJobs(data).filter((job) => existsSync(`${job._dir}/build.log.waiting`));
  const job = waiting.find((item) => item.id === query || item.id.startsWith(query) || item.project === query);
  if (!job) throw new Error(`No build matching ${query} is waiting for an answer.`);
  const log = `${job._dir}/build.log`;
  const question = readFileSync(`${log}.waiting`, 'utf8').trim();
  if (/password|passcode|secret|token|verification code|2fa/i.test(question)) throw new Error('That asks for a secret. macbuild doesn’t pass those through: set up signing with `eas credentials` in a terminal instead.');
  const text = keysFor(question, words);
  writeFileSync(`${log}.answer.tmp`, `${JSON.stringify({ text })}\n`);
  renameSync(`${log}.answer.tmp`, `${log}.answer`);
  rmSync(`${log}.waiting`, { force: true });
  return { id: job.id, question };
}

if (isMain(import.meta.url)) {
  const [query, ...words] = process.argv.slice(2);
  if (!query || !words.length || query.startsWith('-')) { console.log('macbuild answer <id|project> yes|no|enter|up|down|TEXT   (on a menu: the choice’s text)'); process.exit(query ? 0 : 2); }
  try {
    const { id, question } = answer(query, words);
    console.log(`Sent ${words.join(' ')} to ${id}: ${question}`);
  } catch (error) { console.error(error.message); process.exit(1); }
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../ui/public/app.js', import.meta.url), 'utf8');
test('Clear empties both terminal views and forwards Expo c only to a controllable live session', async () => {
  const start = source.indexOf('    if (target.dataset.clearlog !== undefined)');
  const handler = source.slice(start, source.indexOf('    if (target.dataset.copylog !== undefined)', start));
  for (const session of [{ status: 'running', lineCount: 15 }, { status: 'running', external: true, lineCount: 15 }, { status: 'stopped', lineCount: 15 }]) {
    let textCleared = false;
    let terminalCleared = false;
    const requests = [];
    const result = await runInNewContext(`let clearedThrough = 0; const pending = ['old output']; (async () => { ${handler} })().then(() => ({ clearedThrough, pending: pending.length }))`, {
      target: { dataset: { clearlog: '' } }, cursor: 12, view: { session },
      text: { replaceChildren: () => { textCleared = true; } },
      term: { reset: () => { terminalCleared = true; } },
      devLive: (item) => item.status === 'running', send: async (body) => requests.push(body.key),
    });
    assert.equal(textCleared, true);
    assert.equal(terminalCleared, true);
    assert.equal(result.clearedThrough, 15);
    assert.equal(result.pending, 0);
    assert.deepEqual(requests, session.status === 'running' && !session.external ? ['c'] : []);
  }
  assert.match(source, /data-clearlog title="Clear the display; saved logs are kept"/);
  assert.match(source, /lines = lines.filter\(\(line\) => line.n > clearedThrough\)/);
});

test('dev server link changes fetch a fresh QR code before redrawing the phone card', async () => {
  const start = source.indexOf('  const redraw = async (session, fresh = false) =>');
  const redrawSource = source.slice(start, source.indexOf('  const send = async (body)', start));
  const session = { status: 'running', urls: { app: 'exp+parley://?_expo_url=http%3A%2F%2F10.0.0.2%3A8081' } };
  const nodes = Object.fromEntries(['#dev-hero', '#dev-prompt', '#dev-side'].map((selector) => [selector, { innerHTML: '' }]));
  const requests = [];
  await runInNewContext(`let view = { session: { urls: {} }, qr: '' }; let devPending = null; ${redrawSource}\nredraw(session)`, {
    session, token: 1, routing: { token: 1 }, name: 'parley',
    get: async (path) => { requests.push(path); return { session, qr: '<svg>fresh QR</svg>' }; },
    $: (selector) => nodes[selector], devHero: () => '', devPrompt: () => '', devWebLink: () => '',
    devPhone: (view) => view.qr, devReadiness: () => '', devAgents: () => '', devHistory: () => '',
  });
  assert.deepEqual(requests, ['/api/dev/parley']);
  assert.equal(nodes['#dev-side'].innerHTML, '<svg>fresh QR</svg>');
});

test('disk categories explain cleanup and preserved history with accessible info buttons', () => {
  const diskSource = source.slice(source.indexOf('const DISK_INFO ='), source.indexOf('async function settingsPage('));
  const escape = (text) => String(text).replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
  const renderInfo = (item) => runInNewContext(`${diskSource}\ndiskInfo(item)`, { item, esc: escape, icon: () => '<svg></svg>' });
  for (const key of ['derived', 'compile-cache', 'device-support', 'pods', 'gradle', 'work', 'simulators', 'history']) {
    const html = renderInfo({ key, label: 'Disk category' });
    assert.match(html, /type="button" class="disk-info"/);
    assert.match(html, /data-tip="Disk category" data-sub="[^"]+"/);
    assert.match(html, /aria-label="About Disk category:/);
  }
  assert.match(renderInfo({ key: 'work', label: 'Work' }), /keeps build history, logs, saved app packages, project source and settings/);
  assert.match(renderInfo({ key: 'history', label: 'History' }), /cannot be cleared here/);
  assert.match(renderInfo({ key: 'simulators', label: 'Simulators' }), /size shown includes all simulator devices/);
  const escaped = renderInfo({ key: 'work', label: '<Work "files">' });
  assert.doesNotMatch(escaped, /<Work/);
  assert.match(escaped, /&#34;files&#34;/);
  assert.equal(renderInfo({ key: 'unknown', label: 'Unknown' }), '');
  assert.match(source, /\$\{diskInfo\(item\)\}/);
});

const header = source.slice(source.indexOf('function buildHead('), source.indexOf('function buildAlert('));
const badges = source.match(/^const (?:badge|buildBadge) = .*;$/gm).join('\n');
function render(build) {
  return runInNewContext(`${badges}\n${header}\nbuildHead(build)`, {
    build, hasFile: (item) => Boolean(item.action !== 'update' && item.ipaBytes && !item.expired && (item.status === 'success' || (item.status === 'failed' && item.buildCompleted))),
    active: (item) => ['queued', 'running', 'cancelling'].includes(item.status),
    storeName: (platform) => platform === 'android' ? 'Google Play' : 'TestFlight',
    submits: (item) => ['submit', 'testflight'].includes(item.action),
    esc: String, icon: () => '', fileKind: () => 'IPA', installUrl: () => '', askOpen: () => '',
    avatar: () => '', subject: () => '', STATUS: { failed: ['Failed'], success: ['Success'], running: ['Running'] }, platformTag: () => '', profileTag: () => '',
    took: () => '', ago: () => '',
  });
}
const storeBuild = { id: '20260101-app', project: 'app', status: 'success', distribution: 'store', artifact: 'app.ipa', ipaBytes: 100 };

test('store build headers offer submission for the correct platform', () => {
  assert.match(render(storeBuild), /data-submit="20260101-app".*Submit to TestFlight/);
  assert.match(render({ ...storeBuild, platform: 'android', artifact: 'app.aab' }), /Submit to Google Play/);
});

test('completed artifacts survive a failed post-build upload', () => {
  const recovered = { ...storeBuild, status: 'failed', action: 'submit', buildCompleted: true };
  assert.match(render(recovered), /data-submit=.*Submit to TestFlight/);
  assert.match(render(recovered), /Build ready · post-build step failed/);
  assert.doesNotMatch(render({ ...storeBuild, status: 'failed' }), /Build ready/);
  assert.doesNotMatch(render({ ...recovered, submission: 'already scheduled' }), /data-submit=/);
  assert.doesNotMatch(render({ ...recovered, submissionOnly: true }), /data-submit=/);
});

test('OTA jobs never offer a store rebuild or artifact submission', () => {
  const html = render({ id: 'ota-job', project: 'less', action: 'update', status: 'success', channel: 'production' });
  assert.doesNotMatch(html, /data-rebuild=|data-submit=/);
  assert.match(html, /#\/p\/less\/updates/);
});

test('OTA form has explicit destination, environment, pushed source, platform and message', () => {
  const formSource = source.slice(source.indexOf('function updateForm('), source.indexOf('const PROJECT_SECTIONS ='));
  const html = runInNewContext(`${formSource}\nupdateForm(data)`, {
    data: { profiles: [{ name: 'production', channel: 'production' }, { name: 'development', developmentClient: true, channel: 'development' }], branches: [{ name: 'main', short: 'abc123' }] },
    esc: String, icon: () => '',
  });
  for (const name of ['profile', 'channel', 'environment', 'ref', 'platform', 'message']) assert.match(html, new RegExp(`name="${name}"`));
  assert.doesNotMatch(html, /value="development" data-channel=/);
  assert.match(html, /compatible runtimes|compatible.*runtime/i);
  assert.match(html, /not uncommitted files/);
});

test('ineligible builds do not offer submission or rebuild a submission job', () => {
  for (const fields of [
    { distribution: 'internal' }, { devClient: true }, { simulator: true }, { expired: true },
    { ipaBytes: 0 }, { status: 'running' }, { status: 'failed' }, { submission: 'uploaded' },
    { platform: 'android', artifact: 'app.apk' }, { installable: true }, { action: 'submit' }, { action: 'testflight' },
  ]) assert.doesNotMatch(render({ ...storeBuild, ...fields }), /data-submit=/);
  const submission = render({ ...storeBuild, submissionOnly: true, submissionOf: 'original' });
  assert.doesNotMatch(submission, /data-submit=|data-rebuild=/);
  assert.match(submission, /Original build/);
});

test('live dashboard shows both a build and its independent upload lane', () => {
  const live = source.slice(source.indexOf('function liveCard('), source.indexOf('function updateLive('));
  const html = runInNewContext(`${live}\nliveCard(builds)`, {
    builds: [{ id: 'local-build', project: 'less', status: 'running' }, { id: 'upload', project: 'parley', status: 'running', submissionOnly: true }],
    esc: String, kindOf: () => 'production', avatar: () => '', subject: (build) => build.project,
    refOf: () => 'main', short: () => '', progress: () => '', icon: () => '',
  });
  assert.match(html, /Building and submitting/);
  assert.match(html, /data-live-job="local-build"/);
  assert.match(html, /data-live-job="upload"/);
  assert.match(html, /Upload · production/);
});

test('Settings device rows escape names and only offer revocation for authorized connections', () => {
  const renderSource = source.slice(source.indexOf('  const devicesPage = routing.token;'), source.indexOf('  const loadDevices = async () =>'));
  const escapeSource = source.match(/^const esc = .*;$/m)[0];
  const element = { innerHTML: '' };
  const render = (devices) => {
    runInNewContext(`${escapeSource}\n${renderSource}\ndrawDevices({ devices });`, {
      devices, routing: { token: 1 }, $: () => element,
      ago: () => 'a minute ago', day: () => 'Dec 10', empty: () => 'No connected devices',
    });
    return element.innerHTML;
  };
  const base = { id: 'abc', name: '<img src=x onerror=alert(1)>', device: true, allProjects: true, projects: [], profiles: ['development'], scopes: ['read', 'build'], expiresAt: null, lastSeenAt: 100 };
  const html = render([{ ...base, status: 'authorized' }]);
  assert.doesNotMatch(html, /<img|\bOnline\b/);
  assert.match(html, /&#60;img/);
  assert.match(html, /All Mac projects/);
  assert.match(html, /Until revoked/);
  assert.match(html, /Last activity a minute ago/);
  assert.match(html, /data-revoke-device="abc"/);
  for (const status of ['revoked', 'expired']) {
    assert.doesNotMatch(render([{ ...base, status }]), /data-revoke-device/);
  }
  const scoped = render([{ ...base, device: false, allProjects: false, projects: ['parley'], status: 'authorized', lastSeenAt: null, expiresAt: 100 }]);
  assert.match(scoped, /Scoped connection/);
  assert.match(scoped, /parley/);
  assert.match(scoped, /Not used yet/);
  assert.match(scoped, /Expires Dec 10/);
  assert.equal(render([]), 'No connected devices');
});

test('a build starting or ending redraws the pages that only poll builds they already know about', async () => {
  const code = source.slice(source.indexOf('const buildMarks ='), source.indexOf('\n', source.indexOf('setInterval(() => { if (!document.hidden) loadShell();')));
  const run = async (page, section, after) => {
    let routes = 0;
    const answers = { '/api/projects': after, '/api/system': {} };
    await runInNewContext(`${code.replace(/setInterval\(.*$/s, '')}\nloadShell()`, {
      shell: { projects: [{ name: 'notes', lastBuild: { id: 'a', status: 'success' } }] },
      fetch: async (path) => ({ json: async () => answers[path] }),
      parseRoute: () => ({ page, section }), renderShell: () => {}, route: () => { routes += 1; },
    });
    return routes;
  };
  const started = [{ name: 'notes', lastBuild: { id: 'b', status: 'running' } }];
  const same = [{ name: 'notes', lastBuild: { id: 'a', status: 'success' } }];
  assert.equal(await run('projects', undefined, started), 1);
  assert.equal(await run('project', 'overview', started), 1);
  assert.equal(await run('projects', undefined, same), 0);
  assert.equal(await run('new', undefined, started), 0);
  assert.equal(await run('project', 'updates', started), 0);
});

test('a page seen before draws from what was kept, then redraws only if something changed', async () => {
  const code = source.slice(source.indexOf('const seen = new Map();'), source.indexOf('async function post(path'))
    + source.slice(source.indexOf('async function route('), source.indexOf('function hideTip()'));
  let served = { n: 1 };
  const drawn = [];
  let hold = null;
  const app = { dataset: {}, firstChild: null, innerHTML: '' };
  const context = {
    app, drawn, document: { activeElement: null, body: { classList: { toggle() {} } } }, AbortController,
    routing: { token: 0, controller: new AbortController(), timers: [], cleanups: [], first: false, instant: false, used: new Map() },
    fetch: async () => { const text = JSON.stringify(served); if (hold) await hold; return { ok: true, text: async () => text, json: async () => JSON.parse(text) }; },
    setTimeout, clearTimeout, hideTip() {}, toast() {}, renderShell() {}, tick() {}, skeleton: () => '', parseRoute: () => ({ page: 'builds' }),
  };
  context.PAGES = { builds: async () => { drawn.push((await context.get('/api/builds')).n); } };
  runInNewContext(`${code}\nglobalThis.get = get; globalThis.route = route;`, context);
  const settle = () => new Promise((done) => { setTimeout(done, 20); });
  await context.route(); await settle();
  assert.deepEqual(drawn, [1]);
  let release; hold = new Promise((done) => { release = done; });
  served = { n: 2 };
  await context.route(); // the Mac hasn't answered, and the page is already there
  assert.deepEqual(drawn, [1, 1]);
  hold = null; release(); await settle();
  assert.deepEqual(drawn, [1, 1, 2]);
  await context.route(); await settle();
  assert.deepEqual(drawn, [1, 1, 2, 2]);
});

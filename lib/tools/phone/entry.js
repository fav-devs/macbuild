// Installed by `macbuild tools add`. Preview builds only (PHONE_TOOLS). The in-app half of `phone app`: it records on demand, runs code, and hands files to the Mac
// through the app's Documents folder. Nothing is ever exposed over the network.
//
// Idle unless recording: only a small check for a command file runs. An armed launch is recorded for LAUNCH_MS.
const { AppState } = require('react-native');
const { File, Paths } = require('expo-file-system');

// Optional: without worklets there is only the JavaScript thread to watch.
let worklets = null;
try {
  worklets = require('react-native-worklets');
} catch (e) {}

// Which over-the-air update is running, if the app has them.
let Updates = null;
try {
  Updates = require('expo-updates');
} catch (e) {}

let profiler = null;
try {
  profiler = require('react-native-release-profiler');
} catch (e) {}

const LAUNCH_MS = 20000;
const SLOW = 20; // a frame later than this after the one before was missed (60 fps is 16.7 ms)
const g = globalThis;
const file = (name) => new File(Paths.document, name);
const write = (name, value) => {
  const to = file(name);
  (to.writeSync ?? to.write).call(to, typeof value === 'string' ? value : JSON.stringify(value)); // SDK 58 renamed it
};
const heap = () => (g.HermesInternal?.getInstrumentedStats ? g.HermesInternal.getInstrumentedStats() : null);

let jsFrames = null;
function startFrames() {
  const mine = (jsFrames = { count: 0, slow: [], last: 0 });
  const tick = () => {
    if (jsFrames !== mine) return;
    const t = performance.now();
    if (mine.last && t - mine.last > SLOW && mine.slow.length < 5000) mine.slow.push([t, t - mine.last]);
    mine.last = t;
    mine.count++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  // The UI runtime draws on the main thread: a gap here is a frame the screen missed.
  worklets?.scheduleOnUI?.(() => {
    'worklet';
    const frames = { on: true, count: 0, slow: [], last: 0 };
    globalThis.__phoneFrames = frames;
    const step = () => {
      if (!frames.on || globalThis.__phoneFrames !== frames) return;
      const t = performance.now();
      if (frames.last && t - frames.last > 20 && frames.slow.length < 5000) frames.slow.push([t, t - frames.last]);
      frames.last = t;
      frames.count++;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
}

function stopFrames() {
  const js = jsFrames;
  jsFrames = null;
  let ui = null;
  try {
    ui = !worklets?.runOnUISync ? null : worklets.runOnUISync(() => {
      'worklet';
      const frames = globalThis.__phoneFrames;
      if (!frames) return null;
      frames.on = false;
      return { count: frames.count, slow: frames.slow, now: performance.now() };
    });
    // The UI runtime counts from a different zero: move its times onto this one's.
    if (ui) {
      const ahead = ui.now - performance.now();
      ui = { count: ui.count, slow: ui.slow.map(([t, gap]) => [t - ahead, gap]) };
    }
  } catch (e) {
    ui = { error: String(e) };
  }
  return { js: js && { count: js.count, slow: js.slow }, ui };
}

let heapAtStart = null;
let launchTimer = null;

function start() {
  if (g.__phoneRec) return false;
  g.__phoneStart();
  g.__phoneRec.watch();
  heapAtStart = heap();
  startFrames();
  return true;
}

/** Ends the recording and saves it. Returns false if nothing was being recorded. */
function stop() {
  clearTimeout(launchTimer);
  const rec = g.__phoneRec;
  if (!rec) return false;
  const t0 = rec.t0;
  const frames = stopFrames();
  const out = rec.collect();
  for (const side of [frames.js, frames.ui]) {
    if (side?.slow) side.slow = side.slow.map(([t, gap]) => [+(t - t0).toFixed(1), +gap.toFixed(1)]);
  }
  out.frames = frames;
  out.heap = { start: heapAtStart, end: heap() };
  write('phone-trace.json', out);
  return true;
}

// What is on screen, read from React: `__phone.find('Name')` gives the props of every component called that.
function walk(visit) {
  for (const root of g.__phoneRoots ?? []) {
    const stack = [root.current];
    while (stack.length) {
      const f = stack.pop();
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
      const t = f.type;
      const name = t && typeof t !== 'string' && (t.displayName || t.name || t.render?.name || t.type?.name);
      if (name) visit(name, f);
    }
  }
}
const plain = (value, depth = 2) => {
  if (typeof value === 'function') return '[function]';
  if (value === null || typeof value !== 'object') return value;
  if (depth === 0) return Array.isArray(value) ? `[${value.length} items]` : '[object]';
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => plain(v, depth - 1));
  return Object.fromEntries(Object.keys(value).slice(0, 40).filter((k) => k !== 'children').map((k) => [k, plain(value[k], depth - 1)]));
};
g.__phone = {
  names() {
    const count = {};
    walk((name) => (count[name] = (count[name] ?? 0) + 1));
    return count;
  },
  find(wanted, depth) {
    const found = [];
    walk((name, f) => name === wanted && found.length < 50 && found.push(plain(f.memoizedProps, depth ?? 2)));
    return found;
  },
};

const commands = {
  ping: () => ({ recording: !!g.__phoneRec, profiler: !!profiler, update: Updates?.updateId ?? null, fromBuild: Updates?.isEmbeddedLaunch ?? null }),
  start: () => ({ started: start() }),
  stop: () => ({ saved: stop() && 'phone-trace.json' }),
  heap,
  eval: ({ code }) => (0, eval)(code),
  'profile-start': () => {
    if (!profiler) throw new Error('react-native-release-profiler is not in this build');
    profiler.startProfiling();
    return true;
  },
  'profile-stop': async () => {
    const path = await profiler.stopProfiling();
    const from = new File(path.startsWith('file://') ? path : `file://${path}`);
    write('phone-profile.cpuprofile', await from.text());
    from.delete();
    return 'phone-profile.cpuprofile';
  },
};

async function run(command) {
  let reply;
  try {
    const value = await commands[command.cmd](command);
    reply = { id: command.id, ok: true, value: value === undefined ? null : value };
    JSON.stringify(reply);
  } catch (e) {
    reply = { id: command.id, ok: false, error: String(e?.stack ?? e) };
  }
  write('phone-reply.json', reply);
}

let busy = false;
setInterval(() => {
  const asked = file('phone-cmd.json');
  if (busy || !asked.exists) return;
  busy = true;
  let command;
  try {
    command = JSON.parse(asked.textSync());
    asked.delete();
  } catch (e) {
    busy = false; // half written: read it again on the next tick
    return;
  }
  run(command).finally(() => (busy = false));
}, 300);

// The polyfill records from the first line of app code. Keep that only if the Mac asked for this launch
// (`phone app <bundle> arm`), so an ordinary launch pays nothing for the recorder.
const armed = file('phone-record-next');
if (armed.exists && g.__phoneRec) {
  armed.delete();
  heapAtStart = heap();
  startFrames();
  launchTimer = setTimeout(stop, LAUNCH_MS);
} else g.__phoneRec?.stop();
AppState.addEventListener('change', (state) => {
  if (state === 'background') stop();
});

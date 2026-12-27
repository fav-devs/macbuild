// Preview builds only (PHONE_TOOLS), added by metro.config.js ahead of React: a hook React reports to, and the recorder.
// A release build has no DevTools hook. React reports commits to one if it exists before the renderer loads.
if (!globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__) {
  globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true, isDisabled: false, renderers: new Map(),
    inject: function (renderer) { var id = this.renderers.size + 1; this.renderers.set(id, renderer); return id; },
    checkDCE: function () {}, on: function () {}, setStrictMode: function () {},
    onCommitFiberRoot: function (id, root) { (globalThis.__phoneRoots || (globalThis.__phoneRoots = new Set())).add(root); }, onPostCommitFiberRoot: function () {}, onCommitFiberUnmount: function () {},
    onScheduleFiberRoot: function () {}, registerInternalModuleStart: function () {}, registerInternalModuleStop: function () {},
  };
}
globalThis.__phoneStart = function () {
  var started =
// Runs inside the app, injected over the debugger, either into a running app or before the bundle on reload.
// Plain ES5 source: it is sent to Hermes as text.
(function () {
  var g = globalThis;
  // Before the bundle there is no clock but Date. Once the app's own clock exists, t0 is moved onto it.
  var born = Date.now();
  var now = function () {
    var t = g.nativePerformanceNow ? g.nativePerformanceNow() : g.performance && g.performance.now ? g.performance.now() : null;
    if (t === null) return null;
    if (rec.t0 === null) rec.t0 = t - (Date.now() - born);
    return t;
  };
  if (g.__phoneRec) g.__phoneRec.stop();
  var rec = {
    now: now, on: true, t0: null, commits: [], names: [], reasons: [], spans: [], stats: {}, stalls: [], entries: [],
    dropped: 0, errors: 0, hooked: false,
  };
  g.__phoneRec = rec;
  now();
  var COMPOSITE = { 0: 1, 1: 1, 11: 1, 14: 1, 15: 1 };
  var nameIndex = {}, reasonIndex = {}, timer = null, observers = [];
  function index(map, list, key) {
    var k = '$' + key;
    if (map[k] === undefined) { map[k] = list.length; list.push(key); }
    return map[k];
  }
  function nameOf(f) {
    var t = f.type; if (!t) return null;
    return t.displayName || t.name || (t.render && (t.render.displayName || t.render.name)) || (t.type && (t.type.displayName || t.type.name)) || 'Anonymous';
  }
  function why(f, p) {
    var out = [], a = p.memoizedProps || {}, b = f.memoizedProps || {}, keys = [];
    if (a !== b) { for (var k in b) if (a[k] !== b[k]) keys.push(k); for (var j in a) if (!(j in b)) keys.push(j); }
    if (keys.length) out.push('props:' + keys.slice(0, 8).join(','));
    if (f.tag === 1) { if (f.memoizedState !== p.memoizedState) out.push('state'); }
    else {
      var x = p.memoizedState, y = f.memoizedState, i = 0, hooks = [];
      while (x && y && typeof y === 'object' && 'next' in y) { if (y.queue && x.memoizedState !== y.memoizedState) hooks.push(i); x = x.next; y = y.next; i++; }
      if (hooks.length) out.push('state-hook:' + hooks.join(','));
    }
    var c = f.dependencies && f.dependencies.firstContext, d = p.dependencies && p.dependencies.firstContext;
    while (c && d) { if (c.memoizedValue !== d.memoizedValue) { out.push('context:' + ((c.context && c.context.displayName) || '?')); break; } c = c.next; d = d.next; }
    return out.length ? out.join(' ') : 'parent-rendered';
  }
  // Walked with its own stack: a deep tree must not overflow Hermes.
  function walk(root, commit) {
    var stack = [[root, 0]];
    while (stack.length) {
      var item = stack.pop(), f = item[0], depth = item[1];
      if (f.sibling) stack.push([f.sibling, depth]);
      var p = f.alternate, mounted = !p, inner = depth;
      if (COMPOSITE[f.tag] && (mounted || (f.flags & 1))) {
        var name = nameOf(f), total = f.actualDuration || 0, self = total;
        for (var ch = f.child; ch; ch = ch.sibling) if (mounted || f.child !== p.child) self -= ch.actualDuration || 0;
        self = Math.max(0, self);
        var reason = mounted ? 'mount' : why(f, p);
        var key = '$' + name;
        var s = rec.stats[key] || (rec.stats[key] = { name: name, renders: 0, mounts: 0, selfMs: 0, maxMs: 0, why: {} });
        s.renders++; if (mounted) s.mounts++; s.selfMs += self; if (self > s.maxMs) s.maxMs = self;
        s.why[reason] = (s.why[reason] || 0) + 1;
        commit.rendered++;
        if (total >= 0.2 && typeof f.actualStartTime === 'number' && f.actualStartTime >= 0) {
          // [name, start, total, self, depth, mounted, reason, commit]
          if (rec.spans.length < 40000) rec.spans.push([index(nameIndex, rec.names, name), +(f.actualStartTime - rec.t0).toFixed(2), +total.toFixed(2), +self.toFixed(2), depth, mounted ? 1 : 0, index(reasonIndex, rec.reasons, reason), rec.commits.length]);
          else rec.dropped++;
          inner = depth + 1;
        }
      }
      if (f.child && (mounted || f.child !== p.child)) stack.push([f.child, inner]);
    }
  }
  // Started at the first commit, when timers and PerformanceObserver exist even on a fresh launch.
  function watchThread() {
    var last = now();
    timer = setInterval(function () {
      var t = now(), late = t - last - 50;
      if (late > 50 && rec.stalls.length < 2000) rec.stalls.push([+(last + 50 - rec.t0).toFixed(1), +late.toFixed(1)]);
      last = t;
    }, 50);
    if (!g.PerformanceObserver) return;
    ['event', 'longtask', 'measure', 'mark'].forEach(function (type) {
      try {
        var o = new g.PerformanceObserver(function (list) {
          list.getEntries().forEach(function (e) {
            if (rec.entries.length < 5000) rec.entries.push([type, String(e.name).slice(0, 80), +(e.startTime - rec.t0).toFixed(1), +(e.duration || 0).toFixed(1)]);
          });
        });
        o.observe({ type: type, buffered: true });
        observers.push(o);
      } catch (e) {}
    });
  }
  function attach(hook) {
    var original = hook.onCommitFiberRoot;
    var wrapper = function (id, root) {
      if (rec.on) {
        try {
          if (!timer) watchThread();
          var entered = now(), began = root.current.actualStartTime;
          var commit = { t: +(entered - rec.t0).toFixed(1), ms: +((root.current.actualDuration || 0).toFixed(2)), rendered: 0 };
          var first = rec.spans.length;
          walk(root.current, commit);
          // When rendering began, and what reading the tree cost (that time is the recorder's, not the app's).
          if (!(typeof began === 'number' && began > 0)) for (var i = first; i < rec.spans.length; i++) { var at = rec.spans[i][1] + rec.t0; if (!(began > 0) || at < began) began = at; }
          commit.start = +((began > 0 ? began : entered - commit.ms) - rec.t0).toFixed(1);
          commit.walk = +(now() - entered).toFixed(1);
          if (rec.commits.length < 5000) rec.commits.push(commit);
        } catch (e) { rec.errors++; rec.lastError = String(e); }
      }
      return original && original.apply(this, arguments);
    };
    hook.onCommitFiberRoot = wrapper;
    rec.hooked = true;
    rec.detach = function () { if (hook.onCommitFiberRoot === wrapper) hook.onCommitFiberRoot = original; };
  }
  var restore = null;
  if (g.__REACT_DEVTOOLS_GLOBAL_HOOK__) attach(g.__REACT_DEVTOOLS_GLOBAL_HOOK__);
  else {
    // Before the bundle: React installs its hook with Object.defineProperty, so wait for that call.
    // (Defining the property ourselves would stop React installing it at all.)
    var define = Object.defineProperty;
    var spy = function (target, prop) {
      var result = define.apply(Object, arguments);
      if (prop === '__REACT_DEVTOOLS_GLOBAL_HOOK__') { Object.defineProperty = define; attach(target[prop]); }
      return result;
    };
    Object.defineProperty = spy;
    restore = function () { if (Object.defineProperty === spy) Object.defineProperty = define; };
  }
  rec.watch = function () { if (!timer) watchThread(); };
  rec.stop = function () {
    rec.on = false;
    if (timer) clearInterval(timer);
    observers.forEach(function (o) { o.disconnect(); });
    if (rec.detach) rec.detach();
    if (restore) restore();
    delete g.__phoneRec;
  };
  rec.collect = function () {
    var startup = null;
    try {
      var s = g.performance.rnStartupTiming;
      if (s) { startup = {}; ['startTime', 'initializeRuntimeStart', 'executeJavaScriptBundleEntryPointStart', 'executeJavaScriptBundleEntryPointEnd', 'endTime'].forEach(function (k) { if (typeof s[k] === 'number') startup[k] = s[k] - rec.t0; }); }
    } catch (e) {}
    var out = {
      wall: Date.now() - (now() - rec.t0), ms: now() - rec.t0, commits: rec.commits, names: rec.names, reasons: rec.reasons, spans: rec.spans,
      stats: Object.keys(rec.stats).map(function (k) { return rec.stats[k]; }), stalls: rec.stalls,
      entries: rec.entries.filter(function (e) { return e[2] >= 0; }), startup: startup, dropped: rec.dropped, errors: rec.errors, lastError: rec.lastError,
    };
    rec.stop();
    return out;
  };
  return rec.hooked ? 'recording' : 'waiting';
})()
;
  return started;
};
globalThis.__phoneStart();

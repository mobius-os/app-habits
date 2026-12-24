import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

import { adjustEntry, getDayLog, loadAllLogs, loadHabits, purgeHabit, saveHabits, setEntry } from './storage.js';

// CI supplies the platform frontend checkout alongside its shared dependencies.
// Loaded before any test sets a stub `window`, so its fake IndexedDB installs
// IDBKeyRange globally, as a browser does.
const frontendModules = process.env.MOBIUS_FRONTEND_NODE_MODULES;
const runtimeHarness = frontendModules
  && await import(pathToFileURL(resolve(frontendModules, '../src/lib/__tests__/mobiusRuntimeHarness.mjs')));

test('offline manifest is backed by the Mobius storage runtime', async () => {
  const manifest = JSON.parse(readFileSync(new URL('./mobius.json', import.meta.url), 'utf8'));
  assert.equal(manifest.offline_capable, true);
  assert.deepEqual(
    { reads: manifest.offline.reads, writes: manifest.offline.writes, execution: manifest.offline.execution },
    { reads: true, writes: 'queued', execution: 'full' },
  );

  const values = new Map([['habits.json', [{ id: 'walk' }]]]);
  const calls = [];
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      storage: {
        get: async (path) => values.get(path) ?? null,
        set: async (path, value) => {
          calls.push(path);
          values.set(path, structuredClone(value));
          return { queued: true };
        },
      },
    },
  };

  try {
    assert.deepEqual(await loadHabits(), [{ id: 'walk' }]);
    await saveHabits([{ id: 'walk' }, { id: 'read' }]);

    // Rapid offline taps must accumulate before the runtime queues each write;
    // otherwise two read-modify-writes can silently lose one update.
    await Promise.all([
      adjustEntry('2026-07-16', 'walk', 1000),
      adjustEntry('2026-07-16', 'walk', 1000),
    ]);
    assert.deepEqual(await getDayLog('2026-07-16'), { walk: 2000 });
    assert.equal(values.get('logs/2026-07-16.json')._mobius.applied.length, 2);
    assert.deepEqual(calls, [
      'habits.json',
      'logs/2026-07-16.json',
      'logs/2026-07-16.json',
    ]);
  } finally {
    delete globalThis.window;
  }
});

test('older runtimes keep day writes on the non-CAS compatibility path', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const calls = [];
  globalThis.window = {
    mobius: {
      storage: {
        onConflict() { throw new Error('legacy runtime must not install recovery'); },
        async get() { calls.push('get'); return {}; },
        async set() { calls.push('set'); return { queued: true }; },
        async getWithVersion() { throw new Error('legacy runtime must not use versioned reads'); },
        async durableWrite() { throw new Error('legacy runtime must not use conditional writes'); },
      },
    },
  };
  await setEntry('2026-09-25', 'walk', 1);
  assert.deepEqual(calls, ['get', 'set']);
});

test('history keeps its prior view for an incomplete offline listing and refreshes when complete', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });

  let listing = {
    entries: [{ name: '2026-09-20.json', path: 'logs/2026-09-20.json', type: 'file' }],
    complete: true,
    source: 'server',
  };
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      online: true,
      storage: {
        listWithStatus: async () => listing,
        get: async (path) => ({ [path.includes('21') ? 'walk' : path.includes('22') ? 'read' : 'sleep']: 1 }),
      },
    },
  };

  assert.deepEqual(await loadAllLogs(), {
    '2026-09-20': { sleep: 1 },
  });

  listing = {
    entries: [{ name: '2026-09-21.json', path: 'logs/2026-09-21.json', type: 'file' }],
    complete: false,
    source: 'derived',
  };
  globalThis.window.mobius.online = false;
  assert.equal(await loadAllLogs(), null);

  listing = {
    entries: [
      { name: '2026-09-21.json', path: 'logs/2026-09-21.json', type: 'file' },
      { name: '2026-09-22.json', path: 'logs/2026-09-22.json', type: 'file' },
    ],
    complete: true,
    source: 'server',
  };
  globalThis.window.mobius.online = true;
  assert.deepEqual(await loadAllLogs(), {
    '2026-09-21': { walk: 1 },
    '2026-09-22': { read: 1 },
  });
});

test('complete history membership remains unknown when any listed body is absent', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      online: false,
      storage: {
        listWithStatus: async () => ({
          complete: true,
          source: 'cache',
          entries: [{ name: '2026-09-21.json', path: 'logs/2026-09-21.json', type: 'file' }],
        }),
        get: async () => null,
      },
    },
  };

  assert.equal(await loadAllLogs(), null);
});

test('an offline day intent replays over a disjoint remote habit update exactly once', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  let listener;
  let readCount = 0;
  const writes = [];
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      storage: {
        onConflict(cb) { listener = cb; return () => { listener = null; }; },
        async getWithVersion() {
          readCount += 1;
          return readCount === 1
            ? { value: {}, version: 'baseline-v1' }
            : { value: { read: 1 }, version: 'remote-v2' };
        },
        async durableWrite(path, value, options) {
          writes.push({ path, value, options });
          return { durability: writes.length === 1 ? 'queued' : 'synced' };
        },
      },
    },
  };

  await setEntry('2026-09-23', 'walk', 1);
  const queued = writes[0];
  assert.equal(await listener({
    path: queued.path,
    refusedValue: queued.value,
    conflictContext: queued.options.conflictContext,
  }), true);

  assert.deepEqual(
    Object.fromEntries(Object.entries(writes[1].value).filter(([key]) => key !== '_mobius')),
    { read: 1, walk: 1 },
  );
  assert.equal(writes[1].options.ifMatch, 'remote-v2');
  // Replaying the same outcome against a server that already records its id is a no-op.
  globalThis.window.mobius.storage.getWithVersion = async () => ({
    value: writes[1].value,
    version: 'remote-v3',
  });
  assert.equal(await listener({
    path: queued.path,
    refusedValue: queued.value,
    conflictContext: queued.options.conflictContext,
  }), true);
  assert.equal(writes.length, 2);
});

test('an ordered day-intent batch preserves multiple edits and a reversal', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  let listener;
  const writes = [];
  const context = {
    kind: 'mobius-conflict-context-batch',
    version: 1,
    items: [
      { kind: 'habits-day-entry', id: 'walk-on', habitId: 'walk', operation: 'set', value: 1 },
      { kind: 'habits-day-entry', id: 'run-on', habitId: 'run', operation: 'set', value: 1 },
      { kind: 'habits-day-entry', id: 'walk-off', habitId: 'walk', operation: 'delete' },
    ],
  };
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      storage: {
        onConflict(cb) { listener = cb; return () => {}; },
        async getWithVersion() { return { value: { read: 1 }, version: 'remote-v2' }; },
        async durableWrite(path, value, options) {
          writes.push({ path, value, options });
          return { durability: 'synced' };
        },
      },
    },
  };

  await setEntry('2026-09-24', 'bootstrap', 1);
  writes.length = 0;
  assert.equal(await listener({
    path: 'logs/2026-09-23.json',
    refusedValue: { run: 1 },
    conflictContext: context,
  }), true);
  assert.deepEqual(
    Object.fromEntries(Object.entries(writes[0].value).filter(([key]) => key !== '_mobius')),
    { read: 1, run: 1 },
  );
  assert.deepEqual(writes[0].options.conflictContext, context);
});
test('a remounted recovery never treats its queued adjustment overlay as server confirmation', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  let listener;
  let phase = 'initial';
  let recovering = false;
  let recoveryWrites = 0;
  const context = {
    kind: 'habits-day-entry', id: 'walk-plus', habitId: 'walk', operation: 'adjust', deltaRaw: 1000,
  };
  const storage = () => ({
    onConflict(cb) { listener = cb; return () => {}; },
    get: async () => null,
    async getWithVersion() {
      if (phase !== 'confirmed') return { value: { read: 1 }, version: 'remote-v1' };
      return { value: {
        read: 1, walk: 1000, _mobius: { applied: ['walk-plus'] },
      }, version: 'remote-v2' };
    },
    pendingCount: async () => { throw new Error('recovery must not race a separate queue count') },
    async durableWrite() {
      if (!recovering) return { durability: 'synced' };
      recoveryWrites += 1;
      return { durability: phase === 'confirmed' ? 'synced' : 'queued' };
    },
  });
  globalThis.window = {
    mobius: {
      runtimeFeatures: { authoritativeVersionedReads: true },
      storage: storage(),
    },
  };

  await setEntry('2026-09-24', 'bootstrap', 1);
  const conflict = { path: 'logs/2026-09-23.json', conflictContext: context };
  recovering = true;
  assert.equal(await listener(conflict), false);
  phase = 'queued';
  // A new frame has no in-memory recovery state, but its queued overlay still
  // cannot be used as proof that the server accepted the adjustment.
  globalThis.window.mobius.storage = storage();
  await getDayLog('2026-09-23');
  assert.equal(await listener(conflict), false);
  assert.equal(recoveryWrites, 2);
  phase = 'confirmed';
  assert.equal(await listener(conflict), true);
  assert.equal(recoveryWrites, 2);
});

test('metadata-only history reloads follow runtime bodies even under unchanged server stamps', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const days = new Map([
    ['logs/2030-01-01.json', { stamp: 't1', log: { walk: 1 } }],
    ['logs/2030-01-02.json', { stamp: 't1', log: { read: 1 } }],
  ]);
  const gets = [];
  globalThis.window = {
    mobius: {
      online: true,
      storage: {
        listWithStatus: async () => ({
          complete: true,
          source: 'server',
          entries: [...days].map(([path, day]) => ({
            name: path.slice(5), path, type: 'file', modified_at: day.stamp, size: 12,
          })),
        }),
        get: async (path) => { gets.push(path); return days.get(path)?.log ?? null; },
        set: async (path, value) => {
          days.set(path, { stamp: 'local', log: value });
          return { queued: false };
        },
      },
    },
  };

  await loadAllLogs();
  assert.deepEqual(gets.sort(), ['logs/2030-01-01.json', 'logs/2030-01-02.json']);

  gets.length = 0;
  days.set('logs/2030-01-02.json', { stamp: 't2', log: { read: 2 } });
  assert.deepEqual(await loadAllLogs(), { '2030-01-01': { walk: 1 }, '2030-01-02': { read: 2 } });
  assert.deepEqual(gets.sort(), ['logs/2030-01-01.json', 'logs/2030-01-02.json']);

  gets.length = 0;
  await setEntry('2030-01-01', 'walk', 3);
  // The server stamp has not moved yet (e.g. the write is still queued).
  days.set('logs/2030-01-01.json', { stamp: 't1', log: { walk: 3 } });
  gets.length = 0;
  assert.deepEqual((await loadAllLogs())['2030-01-01'], { walk: 3 });
  assert.deepEqual(gets.sort(), ['logs/2030-01-01.json', 'logs/2030-01-02.json']);

  // Reconciliation/SWR can replace a body without any app write or stamp change.
  days.set('logs/2030-01-01.json', { stamp: 't1', log: { walk: 1 } });
  gets.length = 0;
  assert.deepEqual((await loadAllLogs())['2030-01-01'], { walk: 1 });
  assert.deepEqual(gets.sort(), ['logs/2030-01-01.json', 'logs/2030-01-02.json']);
});

test('history reads the current runtime body instead of a stale inline listing snapshot', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  let current = { walk: 6, _mobius: { version: 1, applied: [] } };
  globalThis.window = {
    mobius: {
      online: true,
      storage: {
        listWithStatus: async () => ({
          complete: true,
          source: 'server',
          entries: [{
            name: '2030-02-01.json', path: 'logs/2030-02-01.json', type: 'file',
            content: { walk: 5 },
          }],
        }),
        get: async () => current,
      },
    },
  };
  assert.deepEqual(await loadAllLogs(), { '2030-02-01': { walk: 6 } });
  current = null;
  assert.equal(await loadAllLogs(), null, 'a stale inline body cannot stand in for an unavailable current body');
});

test('a history reload after an overlapping day write reads the new body', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const path = 'logs/2030-03-01.json';
  const days = new Map([[path, { walk: 1 }]]);
  const gets = [];
  let duringRead = null;
  globalThis.window = {
    mobius: {
      online: true,
      storage: {
        // The server stamp stays the same, as it does while the write is queued.
        listWithStatus: async () => ({
          complete: true,
          source: 'server',
          entries: [{ name: '2030-03-01.json', path, type: 'file', modified_at: 't1', size: 12 }],
        }),
        get: async (p) => {
          gets.push(p);
          const value = days.get(p) ?? null;
          const hook = duringRead;
          duringRead = null;
          if (hook) await hook();
          return value;
        },
        set: async (p, value) => { days.set(p, value); return { queued: true }; },
      },
    },
  };

  duringRead = () => setEntry('2030-03-01', 'walk', 4);
  await loadAllLogs();
  gets.length = 0;
  assert.deepEqual((await loadAllLogs())['2030-03-01'], { walk: 4 });
  assert.deepEqual(gets, [path], 'the overlapping reload did not cache the pre-write day');
});

// A day whose write is held open while history reloads. The listing never
// carries content and its server stamp never moves, as while a write is queued.
let heldWriteModule = 0;
async function heldDayWrite(t, { versioned }) {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  // A fresh module per case, so no earlier write queue or listener leaks in.
  const api = await import(`./storage.js?held-write=${++heldWriteModule}`);
  const date = '2030-05-01';
  const path = `logs/${date}.json`;
  let day = { walk: 1 };
  let releaseWrite;
  const writeHeld = new Promise((resolve) => { releaseWrite = resolve; });
  let writeStarted;
  const started = new Promise((resolve) => { writeStarted = resolve; });
  let conflictListener = null;
  const gets = [];
  const commit = async (value) => {
    writeStarted();
    await writeHeld;
    day = structuredClone(value);
  };
  globalThis.window = {
    mobius: {
      online: true,
      runtimeFeatures: { authoritativeVersionedReads: versioned },
      storage: {
        listWithStatus: async () => ({
          complete: true,
          source: 'server',
          entries: [{ name: `${date}.json`, path, type: 'file', modified_at: 't1', size: 12 }],
        }),
        get: async (p) => {
          if (p !== path) return null;
          gets.push(p);
          return structuredClone(day);
        },
        set: async (p, value) => {
          if (p === path) await commit(value);
          return { queued: true };
        },
        getWithVersion: async () => ({ value: structuredClone(day), version: 'v1' }),
        durableWrite: async (_p, value) => { await commit(value); return { durability: 'queued' }; },
        onConflict: (listener) => { conflictListener = listener; return () => {}; },
        subscribe: () => () => {},
      },
    },
  };
  return { api, date, path, gets, started, releaseWrite, conflict: () => conflictListener };
}

for (const versioned of [false, true]) {
  test(`history reloaded during a pending day write shows the written day afterwards (${versioned ? 'versioned' : 'legacy'})`, async (t) => {
    const f = await heldDayWrite(t, { versioned });
    const write = f.api.setEntry(f.date, 'walk', 4);
    await f.started;
    assert.deepEqual((await f.api.loadAllLogs())[f.date], { walk: 1 });
    f.releaseWrite();
    await write;

    f.gets.length = 0;
    assert.deepEqual((await f.api.loadAllLogs())[f.date], { walk: 4 });
    assert.deepEqual(f.gets, [f.path], 'the pre-write body read during the write is not reused');
    f.gets.length = 0;
    await f.api.loadAllLogs();
    assert.deepEqual(f.gets, [f.path], 'the runtime remains the freshness owner after a write settles');
  });
}

test('history reloaded during a conflict recovery write shows the recovered day afterwards', async (t) => {
  const f = await heldDayWrite(t, { versioned: true });
  await f.api.loadAllLogs(); // registers conflict recovery and reads the day
  const recovery = f.conflict()({
    path: f.path,
    conflictContext: { kind: 'habits-day-entry', id: 'recover-1', habitId: 'walk', operation: 'set', value: 4 },
  });
  await f.started;
  assert.deepEqual((await f.api.loadAllLogs())[f.date], { walk: 1 });
  f.releaseWrite();
  await recovery;

  f.gets.length = 0;
  assert.deepEqual((await f.api.loadAllLogs())[f.date], { walk: 4 });
  assert.deepEqual(f.gets, [f.path]);
});

test('deleting a habit purges it from a day written while history was reloading', async (t) => {
  const f = await heldDayWrite(t, { versioned: false });
  const write = f.api.setEntry(f.date, 'read', 2);
  await f.started;
  await f.api.loadAllLogs(); // reads { walk: 1 } while the write is pending
  f.releaseWrite();
  await write;

  const purged = [];
  const set = globalThis.window.mobius.storage.set;
  globalThis.window.mobius.storage.set = async (p, value) => {
    if (p.startsWith('logs/')) purged.push(p);
    return set(p, value);
  };
  await f.api.purgeHabit('read');
  assert.deepEqual(purged, [f.path], 'the purge saw the day that now holds the habit');
});

// These tests run the real outbox/mirror, not an app-level approximation of it.
let runtimeTestModule = 0;
async function actualRuntime(t) {
  const globals = ['window', 'document', 'navigator', 'fetch', 'indexedDB', 'IDBKeyRange', 'crypto'];
  const previous = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const runtimes = [];
  t.after(() => {
    for (const runtime of runtimes) runtime._destroy();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete globalThis[key];
    }
  });
  const frontend = resolve(frontendModules, '..');
  const { freshEnv, waitFor } = runtimeHarness;
  const { makeStorage } = await import(pathToFileURL(resolve(frontend, 'public/mobius-runtime.js')));
  delete globalThis.window;
  const { server } = freshEnv();
  const payload = Buffer.from(JSON.stringify({ scope: 'app', app_id: '1', rev: '1' })).toString('base64url');
  // Tabs share the browser's queue but not app memory; `window.mobius` is the
  // most recently opened tab's.
  const openTab = () => {
    const runtime = makeStorage({ appId: '1', getToken: async () => `header.${payload}.signature` });
    runtimes.push(runtime);
    window.mobius = { storage: runtime, runtimeFeatures: { authoritativeVersionedReads: true }, online: true };
    return import(`./storage.js?actual-runtime=${++runtimeTestModule}`);
  };
  const api = await openTab();
  return { server, runtime: runtimes[0], api, openTab, waitFor };
}

for (const path of ['habits.json', 'timers.json']) {
  test(`a refused ${path} save cannot finish disabling a timer`, {
    skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES for the runtime tests',
  }, async t => {
    const { api, server } = await actualRuntime(t);
    const enabled = { id: 'walk', useTimer: true };
    const disabled = { ...enabled, useTimer: false };
    server.seed('habits.json', [enabled]);
    server.seed('timers.json', { walk: { date: '2030-01-01', elapsedMs: 42, runningSince: null } });
    server.forceWrite(path, 413);
    await assert.rejects(api.saveHabitsWithTimerPolicy([disabled], disabled), { status: 413 });
    assert.deepEqual(server.serverValue('habits.json'), [enabled]);
  });
}

test('a transient habit save still queues and syncs on reconnect', {
  skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES for the runtime tests',
}, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const habits = [{ id: 'walk', useTimer: true }];
  server.forceWrite('habits.json', 503);
  await api.saveHabits(habits);
  assert.equal(await runtime.pendingCount(), 1);
  await runtime._drain();
  assert.deepEqual(server.serverValue('habits.json'), habits);
});

const runtimeOnly = { skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES for the runtime tests' };

// Refuse matching requests with a retryable 503 until released; reads (or
// writes) that do not match keep working, as in a partial server outage.
function failRequests(t, matches) {
  const { fetch } = globalThis;
  let failing = true;
  t.after(() => { failing = false; });
  globalThis.fetch = async (url, init = {}) => (
    failing && matches(url, init.method || 'GET')
      ? { ok: false, status: 503, headers: { get: () => null } }
      : fetch(url, init)
  );
  return () => { failing = false; };
}
const isWrite = (_url, method) => method === 'PUT';
const isListing = (url) => url.includes('/apps-list/');

for (const caller of ['clear', 'habit deletion']) {
  const remove = (api, date) => (caller === 'clear'
    ? api.setEntry(date, 'walk', null)
    : api.deleteHabit('walk', () => [{ id: 'walk' }, { id: 'read' }]));

  test(`a queued check-in never reaches the server after a ${caller}`, runtimeOnly, async t => {
    const { api, server, runtime } = await actualRuntime(t);
    const path = 'logs/2030-06-02.json';
    server.seed('logs/2030-06-01.json', { read: 5 });
    server.seed(path, { read: 1 });
    const recover = failRequests(t, isWrite);
    await api.setEntry('2030-06-02', 'walk', 1);
    await remove(api, '2030-06-02');
    assert.deepEqual((await api.loadAllLogs())['2030-06-02'], { read: 1 });
    recover();
    await runtime._drain();
    assert.equal(await runtime.pendingCount(), 0);
    assert.deepEqual(server.serverValue(path), { read: 1 });
    assert.deepEqual(server.serverValue('logs/2030-06-01.json'), { read: 5 });
  });

  test(`a ${caller} keeps other queued changes to the same day`, runtimeOnly, async t => {
    const { api, server, runtime } = await actualRuntime(t);
    const path = 'logs/2030-06-02.json';
    server.seed(path, { run: 1 });
    await api.loadAllLogs();
    server.setOnline(false);
    await api.setEntry('2030-06-02', 'walk', 1);
    await api.setEntry('2030-06-02', 'run', null);
    const recover = failRequests(t, isWrite);
    server.setOnline(true);
    await api.adjustEntry('2030-06-02', 'read', 2000);
    await remove(api, '2030-06-02');
    recover();
    await runtime._drain();
    const { _mobius, ...values } = server.serverValue(path);
    assert.deepEqual(values, { read: 2000 });
  });

  test(`a ${caller} cancels a check-in queued by an earlier frame`, runtimeOnly, async t => {
    const { api, server, runtime } = await actualRuntime(t);
    const recover = failRequests(t, isWrite);
    await api.setEntry('2030-06-02', 'walk', 1);
    const reopened = await import(`./storage.js?actual-runtime=${++runtimeTestModule}`);
    await remove(reopened, '2030-06-02');
    recover();
    await runtime._drain();
    assert.deepEqual(server.serverValue('logs/2030-06-02.json'), {});
  });
}

test('a synced day change is not replayed over a later change from another device', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  const recover = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'walk', 1);
  recover();
  await runtime._drain();
  server.seed(path, { walk: 3 });
  await api.setEntry('2030-06-02', 'read', 1);
  assert.deepEqual(server.serverValue(path), { walk: 3, read: 1 });
  server.setOnline(false);
  await api.setEntry('2030-06-02', 'run', 1);
  server.setOnline(true);
  await runtime._drain();
  assert.deepEqual(server.serverValue(path), { walk: 3, read: 1, run: 1 });
});

test('a day change synced before going offline again is not replayed while another file waits', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  server.setOnline(false);
  await api.setEntry('2030-06-02', 'walk', 1);
  server.setOnline(true);
  await runtime._drain();
  server.seed(path, { walk: 3 });
  server.setOnline(false);
  await api.toggleTimerState('walk', '2030-06-02', 0);
  await api.setEntry('2030-06-02', 'run', 1);
  server.setOnline(true);
  await api.setEntry('2030-06-02', 'read', 5);
  await runtime._drain();
  assert.deepEqual(server.serverValue(path), { walk: 3, run: 1, read: 5 });
});

test('a synced day change is not replayed while another tab has a change queued', runtimeOnly, async t => {
  const { api, server, runtime, openTab } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  const recover = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'walk', 1);
  recover();
  await runtime._drain();
  server.seed(path, { walk: 3 });
  const tabA = window.mobius;
  const tabB = await openTab();
  const recoverAgain = failRequests(t, isWrite);
  await tabB.setEntry('2030-06-02', 'read', 5);
  window.mobius = tabA;
  await api.setEntry('2030-06-02', 'run', 1);
  recoverAgain();
  await runtime._drain();
  const { walk, run } = server.serverValue(path);
  assert.deepEqual({ walk, run }, { walk: 3, run: 1 });
});

test('a synced day change is not replayed while a later change is queued', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  const recover = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'walk', 1);
  recover();
  await runtime._drain();
  const recoverAgain = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'run', 1);
  server.seed(path, { walk: 3 });
  await api.setEntry('2030-06-02', 'read', 5);
  recoverAgain();
  await runtime._drain();
  assert.deepEqual(server.serverValue(path), { walk: 3, run: 1, read: 5 });
});

test('queued day changes survive when another device saved the same day first', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  server.seed(path, { walk: 1 });
  await api.loadAllLogs();
  const recover = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'walk', 2);
  server.seed(path, { walk: 2 });
  await api.setEntry('2030-06-02', 'run', 1);
  server.setOnline(false);
  await api.setEntry('2030-06-02', 'sleep', 1);
  server.setOnline(true);
  await api.setEntry('2030-06-02', 'read', 5);
  recover();
  await runtime._drain();
  assert.deepEqual(server.serverValue(path), { walk: 2, run: 1, sleep: 1, read: 5 });
});

test('changes queued offline for a new day survive further changes once online', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  server.setOnline(false);
  await api.setEntry('2030-06-02', 'walk', 1);
  await api.setEntry('2030-06-02', 'run', 1);
  const recover = failRequests(t, isWrite);
  server.setOnline(true);
  await api.setEntry('2030-06-02', 'read', 5);
  await api.setEntry('2030-06-02', 'run', null);
  recover();
  await runtime._drain();
  assert.deepEqual(server.serverValue('logs/2030-06-02.json'), { walk: 1, read: 5 });
});

test('a change whose conflict recovery is still being saved survives a later change', runtimeOnly, async t => {
  const { api, server, runtime, waitFor } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  server.seed(path, { sleep: 1 });
  await api.loadAllLogs();
  server.setOnline(false);
  await api.adjustEntry('2030-06-02', 'walk', 1000);
  server.seed(path, { sleep: 2 });
  let refused = false;
  const recover = failRequests(t, (_url, method) => {
    if (method !== 'PUT') return false;
    const recovering = refused;
    refused = true;
    return recovering;
  });
  let settleRecovery;
  const { durableWrite } = runtime;
  runtime.durableWrite = async (...args) => {
    runtime.durableWrite = durableWrite;
    const result = await durableWrite(...args);
    await new Promise((resolve) => { settleRecovery = resolve; });
    return result;
  };
  server.setOnline(true);
  await runtime._drain();
  await waitFor(() => settleRecovery);
  await api.setEntry('2030-06-02', 'run', 1);
  settleRecovery();
  recover();
  await runtime._drain();
  const { _mobius, ...values } = server.serverValue(path);
  assert.deepEqual(values, { sleep: 2, walk: 1000, run: 1 });
});

test('clearing a queued check-in leaves a replaced non-day file untouched', runtimeOnly, async t => {
  const { api, server, runtime } = await actualRuntime(t);
  const path = 'logs/2030-06-02.json';
  const recover = failRequests(t, isWrite);
  await api.setEntry('2030-06-02', 'walk', 1);
  server.seed(path, ['replaced']);
  await api.setEntry('2030-06-02', 'walk', null);
  recover();
  await runtime._drain();
  assert.equal(await runtime.pendingCount(), 0);
  assert.deepEqual(server.serverValue(path), ['replaced']);
});

const timer = { date: '2030-06-01', elapsedMs: 42, runningSince: 1 };
function seedHabitWithHistory(server) {
  server.seed('habits.json', [{ id: 'walk' }, { id: 'read' }]);
  server.seed('timers.json', { walk: timer });
  server.seed('logs/2030-06-01.json', { walk: 1, read: 2 });
}
const storedState = (server) => ['habits.json', 'timers.json', 'logs/2030-06-01.json'].map(server.serverValue);

test('a habit whose history cannot be listed stays intact until deletion is retried', runtimeOnly, async t => {
  const { api, server } = await actualRuntime(t);
  seedHabitWithHistory(server);
  const before = structuredClone(storedState(server));
  const recover = failRequests(t, isListing);
  const habits = () => server.serverValue('habits.json');
  await assert.rejects(api.deleteHabit('walk', habits), /not fully available/);
  assert.deepEqual(storedState(server), before);
  recover();
  await api.deleteHabit('walk', habits);
  assert.deepEqual(storedState(server), [[{ id: 'read' }], {}, { read: 2 }]);
});

test('a listing lost after the habit is removed still finishes the cleanup', runtimeOnly, async t => {
  const { api, server } = await actualRuntime(t);
  seedHabitWithHistory(server);
  let habitSaved = false;
  failRequests(t, (url, method) => {
    if (method === 'PUT' && url.includes('habits.json')) habitSaved = true;
    return habitSaved && isListing(url);
  });
  await api.deleteHabit('walk', () => server.serverValue('habits.json'));
  assert.deepEqual(storedState(server), [[{ id: 'read' }], {}, { read: 2 }]);
});

test('a refused habit removal leaves its history and timer intact', runtimeOnly, async t => {
  const { api, server } = await actualRuntime(t);
  seedHabitWithHistory(server);
  const before = structuredClone(storedState(server));
  server.forceWrite('habits.json', 413);
  await assert.rejects(api.deleteHabit('walk', () => server.serverValue('habits.json')), { status: 413 });
  assert.deepEqual(storedState(server), before);
});

test('habit deletion removes a check-in restored when its queued clear is refused', runtimeOnly, async t => {
  const { api, server } = await actualRuntime(t);
  seedHabitWithHistory(server);
  server.forceWrite('logs/2030-06-01.json', 503);
  await api.setEntry('2030-06-01', 'walk', null);
  // Saving the shorter habit list drains the queue, which refuses the clear.
  server.forceWrite('logs/2030-06-01.json', 422);
  await api.deleteHabit('walk', () => server.serverValue('habits.json'));
  assert.deepEqual(storedState(server), [[{ id: 'read' }], {}, { read: 2 }]);
});

for (const value of [4, null]) {
  test(`runtime rejection refreshes history after a queued ${value === null ? 'deletion and purge' : 'mutation'}`, {
    skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES to run the actual-runtime regressions',
  }, async (t) => {
    const { server, runtime, api } = await actualRuntime(t);
    const date = '2030-06-01';
    const path = `logs/${date}.json`;
    // Only synthetic intent metadata is large; public history stays small.
    const raw = { walk: 1, _mobius: { padding: 'x'.repeat(66 * 1024) } };
    server.seed(path, raw);
    const size = Buffer.byteLength(JSON.stringify(raw));
    assert.ok(size > 64 * 1024);
    let metadataOnlyLists = 0;
    // The shared server supplies JSON bodies but not backend file metadata or
    // its per-file inline cap. Model those at the HTTP boundary; leave runtime
    // overlay, durable queue, rejection and reconciliation completely intact.
    globalThis.fetch = async (...args) => {
      const response = await server.fetch(...args);
      if (!args[0].includes('/apps-list/') || !response.ok) return response;
      const body = await response.json();
      for (const entry of body.entries) {
        entry.modified_at = '2030-06-01T00:00:00Z';
        entry.size = Buffer.byteLength(JSON.stringify(server.serverValue(entry.path)));
        if (entry.size > 64 * 1024) {
          delete entry.content;
          metadataOnlyLists += 1;
        }
      }
      return { ...response, json: async () => body };
    };

    server.forceWrite(path, 503);
    await api.setEntry(date, 'walk', value);
    assert.equal(await runtime.pendingCount(), 1);
    assert.deepEqual((await api.loadAllLogs())[date], value === null ? {} : { walk: 4 });
    assert.equal(metadataOnlyLists, 1);
    assert.deepEqual(server.serverValue(path), raw, 'the transient failure never changes the server file');

    server.forceWrite(path, 422);
    await runtime._drain();
    assert.equal(await runtime.pendingCount(), 0);
    assert.equal((await runtime.get(path)).walk, 1, 'runtime reconciled the refused overlay');
    assert.deepEqual(server.serverValue(path), raw, 'rejection leaves the same server body and stamp');
    if (value === null) {
      // Do not reload first: purge itself must discover the restored habit
      // after history previously saw an empty public day during queued delete.
      await api.purgeHabit('walk');
      assert.equal(Object.hasOwn(server.serverValue(path), 'walk'), false);
      assert.deepEqual(server.serverValue(path)._mobius, raw._mobius);
      assert.deepEqual((await api.loadAllLogs())[date], {});
    } else {
      assert.deepEqual((await api.loadAllLogs())[date], { walk: 1 });
    }
    assert.ok(metadataOnlyLists >= 2);
  });
}

test('history batches all day reads eight at a time and ignores inline snapshots and non-day entries', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  const files = Array.from({ length: 19 }, (_, index) => {
    const name = `2030-07-${String(index + 1).padStart(2, '0')}.json`;
    return { name, path: `logs/${name}`, type: 'file' };
  });
  let active = 0;
  let maximum = 0;
  const reads = [];
  globalThis.window = { mobius: { storage: {
    listWithStatus: async (_prefix, options) => {
      assert.equal(options, undefined);
      return { complete: true, entries: [
        ...files,
        { name: '2030-07-20.json', path: 'logs/2030-07-20.json', type: 'file', content: { walk: 2 } },
        { name: 'nested.json', path: 'logs/nested.json', type: 'directory' },
        { name: 'readme.txt', path: 'logs/readme.txt', type: 'file' },
      ] };
    },
    get: async (path) => {
      reads.push(path);
      maximum = Math.max(maximum, ++active);
      // All reads started in this batch remain active for a full turn.
      await new Promise((resolve) => setImmediate(resolve));
      active -= 1;
      return { walk: 1, _mobius: { applied: [] } };
    },
  } } };
  const logs = await loadAllLogs();
  assert.equal(maximum, 8);
  assert.deepEqual(reads, [...files.map((entry) => entry.path), 'logs/2030-07-20.json']);
  assert.equal(Object.keys(logs).length, 20);
  assert.deepEqual(logs['2030-07-01'], { walk: 1 });
  assert.deepEqual(logs['2030-07-20'], { walk: 1 });
});

test('legacy history listing remains unavailable offline and reloads runtime bodies online', async (t) => {
  const previousWindow = globalThis.window;
  t.after(() => { globalThis.window = previousWindow; });
  let day = { walk: 1 };
  let reads = 0;
  globalThis.window = { mobius: { online: false, storage: {
    list: async () => [{ name: '2030-08-01.json', path: 'logs/2030-08-01.json', type: 'file' }],
    get: async () => { reads += 1; return day; },
  } } };
  assert.equal(await loadAllLogs(), null);
  assert.equal(reads, 0);
  window.mobius.online = true;
  assert.deepEqual(await loadAllLogs(), { '2030-08-01': { walk: 1 } });
  day = { walk: 2 };
  assert.deepEqual(await loadAllLogs(), { '2030-08-01': { walk: 2 } });
  assert.equal(reads, 2);
});

for (const action of ['history', 'purge']) {
  test(`runtime ${action} reads the current day after a write completes during listing`, {
    skip: !frontendModules && 'set MOBIUS_FRONTEND_NODE_MODULES to run the actual-runtime regressions',
  }, async (t) => {
    const { server, runtime, api } = await actualRuntime(t);
    const date = '2030-09-01';
    const path = `logs/${date}.json`;
    const initial = action === 'history' ? { walk: 1 } : { read: 2 };
    server.seed(path, initial);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    t.after(release);
    let listingStarted;
    const started = new Promise((resolve) => { listingStarted = resolve; });
    let holdNextListing = true;
    globalThis.fetch = async (...args) => {
      const response = await server.fetch(...args);
      if (!args[0].includes('/apps-list/') || !holdNextListing) return response;
      holdNextListing = false;
      // Capture the response before the concurrent write, as if the HTTP
      // response were still in flight. All mirror/nonce/queue logic is real.
      const body = structuredClone(await response.json());
      listingStarted();
      await held;
      return { ...response, json: async () => body };
    };
    const operation = action === 'history' ? api.loadAllLogs() : api.purgeHabit('walk');
    await started;
    await api.setEntry(date, 'walk', 4);
    await runtime._drain();
    assert.equal(await runtime.pendingCount(), 0);
    assert.equal(server.serverValue(path).walk, 4);
    release();
    const result = await operation;
    if (action === 'history') {
      assert.deepEqual(result[date], { walk: 4 });
      assert.equal((await runtime.get(path)).walk, 4);
    } else {
      assert.deepEqual(server.serverValue(path), { read: 2 }, 'purge must scrub the entry saved during listing');
    }
  });
}

test('purge limits concurrent day updates and does not rewrite other JSON documents', async (t) => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const names = Array.from({ length: 28 }, (_, i) => `2028-02-${String(i + 1).padStart(2, '0')}.json`);
  const writes = [];
  let active = 0;
  let peak = 0;
  globalThis.window = { mobius: { storage: {
    list: async () => [...names, 'backup.json', '2028-02-31.json'].map(name => ({
      name, path: `logs/${name}`, type: 'file',
    })),
    get: async path => path === 'timers.json' ? {} : { walk: 1, read: 2 },
    set: async (path, body) => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setImmediate(resolve));
      writes.push(path);
      assert.deepEqual(body, { read: 2 });
      active--;
    },
  } } };
  const logs = await loadAllLogs();
  await purgeHabit('walk');
  assert.ok(peak <= 8, `peak concurrent day writes: ${peak}`);
  assert.deepEqual(Object.keys(logs).sort(), names.map(name => name.slice(0, -5)));
  assert.deepEqual(writes.sort(), names.map(name => `logs/${name}`));
});

test('a non-day body neither hides valid history nor blocks purging it', async (t) => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const days = new Map([
    ['logs/2028-02-28.json', { walk: 1, read: 2 }],
    ['logs/2028-02-29.json', ['not', 'a', 'day']],
  ]);
  const writes = [];
  globalThis.window = { mobius: { storage: {
    list: async () => [...days.keys()].map(path => ({ name: path.slice(5), path, type: 'file' })),
    get: async path => structuredClone(days.get(path) ?? null),
    set: async (path, body) => { writes.push(path); days.set(path, body); },
  } } };
  assert.deepEqual(await loadAllLogs(), { '2028-02-28': { walk: 1, read: 2 } });
  await purgeHabit('walk');
  assert.deepEqual(writes, ['logs/2028-02-28.json']);
  assert.deepEqual(days.get('logs/2028-02-28.json'), { read: 2 });
  assert.deepEqual(days.get('logs/2028-02-29.json'), ['not', 'a', 'day']);
});

test('purge reports failure instead of success when history is not fully available', async (t) => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const writes = [];
  globalThis.window = { mobius: { online: true, storage: {
    listWithStatus: async () => ({ complete: false, entries: [] }),
    get: async () => ({ walk: { date: '2028-02-28', elapsedMs: 1, runningSince: null } }),
    set: async path => { writes.push(path); },
  } } };
  await assert.rejects(purgeHabit('walk'), /not fully available/);
  assert.deepEqual(writes, []);
});

// Nine days, so the last one waits for a second batch. While the first eight
// writes hold their reads, the ninth file is replaced with a non-day document.
let replacedDayModule = 0;
for (const versioned of [false, true]) {
  test(`purge leaves a day replaced after listing untouched (${versioned ? 'versioned' : 'legacy'})`, async (t) => {
    const previous = globalThis.window;
    t.after(() => { globalThis.window = previous; });
    const api = await import(`./storage.js?replaced-day=${++replacedDayModule}`);
    const paths = Array.from({ length: 9 }, (_, i) => `logs/2028-03-0${i + 1}.json`);
    const days = new Map(paths.map(path => [path, { walk: 1 }]));
    const versions = new Map(paths.map(path => [path, 1]));
    const reads = new Map();
    let releaseReads;
    const held = new Promise(resolve => { releaseReads = resolve; });
    let heldCount = 0;
    let allHeld;
    const eightHeld = new Promise(resolve => { allHeld = resolve; });
    const read = async (path) => {
      reads.set(path, (reads.get(path) || 0) + 1);
      // The first read of each day is the purge's history snapshot; the
      // second is its write. Hold the first batch's writes at their reads.
      if (reads.get(path) === 2 && path !== paths[8]) {
        if (++heldCount === 8) allHeld();
        await held;
      }
      return structuredClone(days.get(path) ?? null);
    };
    const commit = (path, value, opts = {}) => {
      if (opts.ifMatch && opts.ifMatch !== `v${versions.get(path)}`) {
        throw Object.assign(new Error('conflict'), { code: 'conflict' });
      }
      days.set(path, structuredClone(value));
      versions.set(path, (versions.get(path) || 0) + 1);
    };
    globalThis.window = { mobius: {
      online: true,
      runtimeFeatures: { authoritativeVersionedReads: versioned },
      storage: {
        list: async () => paths.map(path => ({ name: path.slice(5), path, type: 'file' })),
        get: read,
        set: async (path, value) => { commit(path, value); },
        getWithVersion: async (path) => {
          const value = await read(path);
          return { value, version: `v${versions.get(path)}` };
        },
        durableWrite: async (path, value, opts) => {
          commit(path, value, opts);
          return { durability: 'synced' };
        },
        onConflict: () => () => {},
      },
    } };

    const purge = api.purgeHabit('walk');
    await eightHeld;
    commit(paths[8], ['replaced']);
    releaseReads();
    await purge;
    for (const path of paths.slice(0, 8)) assert.deepEqual(days.get(path), {});
    assert.deepEqual(days.get(paths[8]), ['replaced']);
  });
}

test('conflict replay of a purge leaves a replaced non-day body untouched', async (t) => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const api = await import('./storage.js?replay-replaced-day');
  let listener;
  const writes = [];
  globalThis.window = { mobius: {
    online: true,
    runtimeFeatures: { authoritativeVersionedReads: true },
    storage: {
      get: async () => null,
      getWithVersion: async () => ({ value: ['replaced'], version: 'v2' }),
      durableWrite: async (path) => { writes.push(path); return { durability: 'synced' }; },
      onConflict: (fn) => { listener = fn; return () => {}; },
    },
  } };
  await api.getDayLog('2028-03-09');
  const handled = await listener({
    path: 'logs/2028-03-09.json',
    conflictContext: { kind: 'habits-day-entry', id: 'purge-1', habitId: 'walk', operation: 'delete' },
  });
  assert.equal(handled, true);
  assert.deepEqual(writes, []);
});

test('purge still attempts later batches and clears the timer after a refused day, then reports the failure', async t => {
  const previous = globalThis.window;
  t.after(() => { globalThis.window = previous; });
  const names = Array.from({ length: 10 }, (_, i) => `2028-02-${i + 10}.json`);
  const writes = [];
  globalThis.window = { mobius: { storage: {
    list: async () => names.map(name => ({ name, path: `logs/${name}`, type: 'file' })),
    get: async () => ({ walk: 1 }),
    set: async path => {
      writes.push(path);
      if (path.endsWith(names[0])) throw new Error('refused day');
    },
  } } };
  await assert.rejects(purgeHabit('walk'), /refused day/);
  assert.deepEqual(writes.sort(), [...names.map(name => `logs/${name}`), 'timers.json']);
});

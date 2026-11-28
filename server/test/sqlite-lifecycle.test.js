const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const serverPackage = path.resolve(__dirname, '..', 'package.json');
const completed = 'sqlite-lifecycle-completed';

// Keep native assertions in a child process so an addon abort is reported as a
// failed test instead of taking down the entire test runner.
function runLifecycle(body, nodeArgs = []) {
  const tempRoot = fs.realpathSync(os.tmpdir());
  const tempDir = fs.mkdtempSync(path.join(tempRoot, 'zhangben-sqlite-lifecycle-'));
  const script = `
    const assert = require('node:assert/strict');
    const requireFromServer = require('node:module').createRequire(${JSON.stringify(serverPackage)});
    const Database = requireFromServer('better-sqlite3');
    assert.equal(typeof global.gc, 'function');

    async function collectGarbage() {
      // Yield between collections so native weak callbacks can finish while
      // the Node environment is still alive.
      for (let cycle = 0; cycle < 3; cycle++) {
        global.gc();
        await new Promise(resolve => setImmediate(resolve));
      }
    }

    async function main() {
      ${body}
      console.log(${JSON.stringify(completed)});
    }
    main().catch(error => {
      console.error(error);
      process.exitCode = 1;
    });
  `;

  try {
    const result = spawnSync(process.execPath, [...nodeArgs, '--expose-gc', '--eval', script], {
      cwd: tempDir,
      env: {
        ...process.env,
        DATA_DIR: tempDir,
        INITIAL_ADMIN_PASSWORD: 'sqlite-lifecycle-test-password',
      },
      encoding: 'utf8',
      timeout: 15000,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    const diagnostic = [
      result.error && result.error.message,
      `exit status: ${result.status}; signal: ${result.signal}`,
      result.stdout,
      result.stderr,
    ].filter(Boolean).join('\n');
    assert.ifError(result.error);
    assert.equal(result.signal, null, diagnostic);
    assert.equal(result.status, 0, diagnostic);
    assert.ok(result.stdout.includes(completed), diagnostic);
  } finally {
    assert.equal(path.dirname(path.resolve(tempDir)), tempRoot);
    assert.ok(path.basename(tempDir).startsWith('zhangben-sqlite-lifecycle-'));
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

test('temporary SQLite statements survive repeated garbage collection and connection close', { timeout: 20000 }, () => {
  runLifecycle(`
    const { PerformanceObserver } = require('node:perf_hooks');
    let allocationCollections = 0;
    const observer = new PerformanceObserver(list => {
      allocationCollections += list.getEntries().length;
    });
    observer.observe({ entryTypes: ['gc'] });
    let db = new Database(':memory:');
    let allocationPressure = [];
    function queryBatch(round) {
      for (let index = 0; index < 5000; index++) {
        assert.equal(db.prepare('SELECT ? AS value').get(index).value, index);
        allocationPressure.push({ round, index, payload: new Array(32).fill(index) });
        if (allocationPressure.length === 2048) allocationPressure = [];
      }
    }
    // Node's ObjectWrap cleanup-hook regression can require allocation-driven
    // GC; explicit global.gc() alone does not reproduce it (nodejs/node#65262).
    // A small heap and rolling allocations trigger GC with bounded live data.
    for (let round = 0; round < 20; round++) {
      queryBatch(round);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(db.prepare('SELECT 42 AS value').get().value, 42);
    }
    await new Promise(resolve => setImmediate(resolve));
    observer.disconnect();
    assert.ok(allocationCollections > 0, 'allocation pressure did not trigger garbage collection');
    allocationPressure = null;
    await collectGarbage();
    // Also collect statements whose connection has already been closed.
    let retainedStatements = Array.from({ length: 1000 }, () => db.prepare('SELECT 1'));
    db.close();
    assert.equal(db.open, false);
    assert.equal(retainedStatements.length, 1000);
    retainedStatements = null;
    db = null;
    await collectGarbage();
  `, ['--max-old-space-size=32', '--max-semi-space-size=1']);
});

test('database initialization releases closed connections before later garbage collection', { timeout: 20000 }, () => {
  runLifecycle(`
    const { initDatabase } = requireFromServer('./database/init');
    for (let round = 0; round < 4; round++) {
      initDatabase({ dbPath: ':memory:' });
      await collectGarbage();
    }
  `);
});

test('session-store periodic cleanup survives statement collection and closes its connection', { timeout: 20000 }, () => {
  runLifecycle(`
    const Store = requireFromServer('./middleware/session-store');
    const originalSetInterval = global.setInterval;
    let cleanupRuns = 0;
    let store;
    // Exercise the real scheduled callback without waiting a minute per cycle.
    global.setInterval = (callback, delay, ...args) => {
      assert.equal(delay, 60000);
      return originalSetInterval(() => {
        callback(...args);
        cleanupRuns++;
      }, 5);
    };
    try {
      store = new Store({ dbPath: ':memory:' });
    } finally {
      global.setInterval = originalSetInterval;
    }
    function callStore(method, ...args) {
      return new Promise((resolve, reject) => {
        store[method](...args, (error, value) => error ? reject(error) : resolve(value));
      });
    }
    try {
      await callStore('set', 'active', { userId: 1, cookie: { maxAge: 60000 } });
      for (let round = 0; round < 6; round++) {
        const previousRuns = cleanupRuns;
        for (let index = 0; index < 100; index++) {
          const sid = round + '-' + index;
          await callStore('set', sid, { cookie: { maxAge: 60000 } });
          assert.ok(await callStore('get', sid));
        }
        store.db.prepare("UPDATE sessions SET expired = ? WHERE sid != 'active'").run(Date.now() - 1000);
        const deadline = Date.now() + 5000;
        while (cleanupRuns === previousRuns || store.db.prepare('SELECT COUNT(*) AS count FROM sessions').get().count !== 1) {
          assert.ok(Date.now() < deadline, 'scheduled cleanup did not remove expired sessions');
          await new Promise(resolve => setTimeout(resolve, 5));
        }
        assert.equal((await callStore('get', 'active')).userId, 1);
        await collectGarbage();
      }
      await callStore('destroy', 'active');
      assert.equal(await callStore('get', 'active'), null);
    } finally {
      store.close();
    }
    assert.equal(store.db.open, false);
    store = null;
    await collectGarbage();
  `);
});

test('Node exits normally with live SQLite connections and statements', { timeout: 20000 }, () => {
  runLifecycle(`
    const db = new Database(':memory:');
    const statement = db.prepare('SELECT 1 AS value');
    assert.equal(statement.get().value, 1);
    await collectGarbage();
    // Keep both objects alive until Node tears down its native environment.
    globalThis.sqliteShutdownFixture = { db, statement };
  `);
});

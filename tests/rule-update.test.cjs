const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const digest = body => createHash('sha256').update(body).digest('hex');
const rules = name => JSON.stringify({ providers: {
  [name]: { urlPattern: '.*', rules: ['utm_source', name] },
} });
const old = rules('old');
const fresh = rules('fresh');
const cache = () => ({ ClearURLsData: old, dataHash: digest(old), hashStatus: 'hash_status_code_1' });

async function boot(disk, replies) {
  const events = {};
  const calls = [];
  const writes = [];
  const hook = key => ({ addListener(fn) { events[key] = fn; } });
  const noop = async () => {};
  let saved;
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('No update status was saved')), 1500);
    saved = () => { clearTimeout(timer); resolve(); };
  });
  const context = vm.createContext({
    URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa, crypto: webcrypto,
    console: { log() {}, error() {} },
    chrome: { runtime: { getPlatformInfo: fn => fn({ os: 'mac' }) } },
    setInterval(fn) { events.watch = fn; }, setTimeout() {},
    async fetch(address) {
      const body = await replies[calls.push(address) - 1];
      if (body === undefined) throw new Error('offline');
      return new Response(body);
    },
    browser: {
      runtime: { onMessage: hook('message'), reload() { events.reload = true; }, getURL: s => s },
      storage: { local: {
        get: async () => ({ ...disk }),
        async set(values) {
          writes.push(values);
          Object.assign(disk, values);
          if ('hashStatus' in values) saved();
        },
      } },
      webRequest: { onBeforeRequest: hook('request'), onHeadersReceived: hook('headers') },
      tabs: { onUpdated: hook('tabs'), update: noop, executeScript: noop },
      webNavigation: { onHistoryStateUpdated: hook('history') },
      contextMenus: { create: noop, onClicked: hook('menu') },
      browserAction: { setBadgeText: noop, setBadgeTextColor: noop, setBadgeBackgroundColor: noop, setIcon: noop },
      i18n: { getMessage: key => key },
    },
  });
  context.window = context;
  for (const file of JSON.parse(read('manifest.json')).background.scripts) {
    if (file !== 'browser-polyfill.js') vm.runInContext(read(file), context, { filename: file });
  }
  await new Promise(setImmediate);
  const request = () => events.request({
    url: 'https://example.test/?utm_source=x&old=x&fresh=x', type: 'main_frame', method: 'GET', tabId: 1,
  }).redirectUrl;
  return { context, events, calls, writes, ready, request };
}

const broken = JSON.stringify({ providers: { ...JSON.parse(fresh).providers, bad: { urlPattern: '[' } } });
for (const [name, replies] of [
  ['offline', []], ['empty hash', [' ']], ['rules offline', [digest(fresh)]],
  ['hash mismatch', [digest('other'), fresh]], ['invalid JSON', [digest('{'), '{']],
  ['partial provider build', [digest(broken), broken]],
]) {
  test(name + ' keeps cached cleaning and leaves both cache keys intact', async () => {
    const disk = cache();
    const app = await boot(disk, replies);
    await app.ready;
    assert.equal(app.request(), 'https://example.test/?fresh=x');
    assert.equal(app.context.providers.length, 1);
    assert.equal(disk.hashStatus, 'hash_status_code_4');
    assert.ok(app.writes.every(write => !('ClearURLsData' in write || 'dataHash' in write)));
    app.events.watch();
    assert.ok(!app.events.reload);
    app.context.saveOnExit();
    assert.equal(disk.dataHash, digest(old));
    assert.equal(disk.ClearURLsData, old);
    if (name === 'invalid JSON') {
      const next = await boot(disk, replies);
      await next.ready;
      assert.equal(next.calls.length, 2);
    }
  });
}

test('cache is active during a slow hash check and replaced once on success', async () => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const disk = cache();
  const app = await boot(disk, [pending, fresh]);
  const early = app.request();
  app.events.watch();
  release(digest(fresh));
  await app.ready;
  assert.equal(early, 'https://example.test/?fresh=x');
  assert.ok(!app.events.reload);
  assert.equal(app.request(), 'https://example.test/?old=x');
  assert.equal(app.context.providers.length, 1);
  assert.equal(disk.hashStatus, 'hash_status_code_2');
  assert.equal(disk.ClearURLsData, fresh);
  assert.equal(disk.dataHash, digest(fresh));
  const next = await boot(disk, [digest(fresh)]);
  await next.ready;
  assert.equal(next.calls.length, 1);
  assert.equal(next.context.providers.length, 1);
  assert.equal(next.request(), 'https://example.test/?old=x');
  assert.equal(disk.hashStatus, 'hash_status_code_1');
});

test('missing or corrupt cache disables cleaning without watchdog reloads on failure', async () => {
  for (const disk of [{}, { ClearURLsData: '{' }, { ClearURLsData: broken },
    { ClearURLsData: 'null' }, { ClearURLsData: '{"providers":{}}' },
    { ClearURLsData: JSON.stringify({ providers: { bad: { urlPattern: '.*', rules: ['['] } } }) }]) {
    const app = await boot(disk, []);
    await app.ready;
    assert.equal(disk.globalStatus, false);
    assert.equal(disk.hashStatus, 'hash_status_code_5');
    assert.equal(app.context.providers.length, 0);
    app.events.watch();
    assert.ok(!app.events.reload);
  }
});

test('corrupt cache cannot suppress a download with the same hash', async () => {
  const disk = { ...cache(), ClearURLsData: '"{"' };
  const app = await boot(disk, [digest(old), old]);
  await app.ready;
  assert.equal(app.calls.length, 2);
  assert.equal(app.request(), 'https://example.test/?fresh=x');
  assert.equal(disk.hashStatus, 'hash_status_code_2');
});

test('unverified or malformed downloads cannot enable an empty installation', async () => {
  for (const replies of [[digest('other'), fresh], [digest('{'), '{']]) {
    const disk = {};
    const app = await boot(disk, replies);
    await app.ready;
    assert.equal(disk.globalStatus, false);
    assert.equal(disk.hashStatus, 'hash_status_code_5');
    assert.equal(disk.dataHash, '');
    assert.equal(disk.ClearURLsData, '[]');
    assert.equal(app.context.providers.length, 0);
  }
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.resolve(__dirname, '../core_js', file), 'utf8');
const tick = () => new Promise(setImmediate);

async function background(local) {
  const runtime = { onMessage: { addListener(fn) { runtime.sendMessage = request => fn(request); } } };
  const context = vm.createContext({
    browser: { runtime, storage: { local } }, console: { log() {} },
    getBrowser: () => 'Chrome', isEmpty: obj => !Object.keys(obj).length,
    start() {}, changeIcon() {}, contextMenuStart() {}, historyListenerStart() {},
    handleError(error) { throw error; }, translate: key => key,
  });
  context.window = context;
  for (const file of ['message_handler.js', 'storage.js']) {
    vm.runInContext(read(file), context, { filename: file });
  }
  await tick();
  return context;
}

async function openLog(runtime, reload) {
  const button = { setAttribute() {} };
  const page = vm.createContext({
    browser: { runtime, i18n: { getMessage: key => key, getUILanguage: () => 'en' } },
    document: { getElementById: id => id === 'reset_log_btn' ? button : { setAttribute() {} } },
    location: { reload }, console: { log() {} },
    $: () => ({ DataTable: () => ({ order: () => ({ draw() {} }) }) }),
  });
  vm.runInContext(read('log.js'), page);
  await tick();
  return button;
}

test('reset waits for local storage and a new background reads an empty log', async () => {
  const disk = { log: JSON.stringify({ log: [{ before: 'https://example.test/' }] }) };
  const events = [];
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const local = {
    get: async () => ({ ...disk }),
    async set(values) {
      events.push('write');
      await pending;
      Object.assign(disk, values);
      events.push('saved');
    },
  };
  const app = await background(local);
  assert.equal(app.storage.log.log.length, 1);
  const button = await openLog(app.browser.runtime, () => events.push('reload'));
  button.onclick();
  await tick();
  assert.deepEqual(events, ['write']);
  assert.equal(app.storage.log.log.length, 0);
  release();
  await tick();
  assert.deepEqual(events, ['write', 'saved', 'reload']);
  assert.deepEqual(JSON.parse(disk.log), { log: [] });
  assert.equal((await background(local)).storage.log.log.length, 0);
});

test('a failed log write does not reload the page', async () => {
  let reloads = 0;
  let writes = 0;
  const app = await background({
    get: async () => ({}),
    async set() { writes++; throw new Error('write failed'); },
  });
  const button = await openLog(app.browser.runtime, () => reloads++);
  button.onclick();
  await tick();
  assert.equal(reloads, 0);
  assert.equal(writes, 1);
});

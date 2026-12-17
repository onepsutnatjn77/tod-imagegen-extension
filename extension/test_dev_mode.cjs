const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const store = {};
const attachedTabs = new Set();
const debuggerCalls = [];

const context = vm.createContext({
  module: { exports: {} },
  STUDIO_BRIDGE_TOKEN: 'test-token',
  AbortController,
  AbortSignal,
  setTimeout,
  clearTimeout,
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  chrome: {
    runtime: { id: 'ext-id' },
    storage: {
      local: {
        async get(key) { return { [key]: store[key] }; },
        async set(obj) { Object.assign(store, obj); },
      },
    },
    tabs: {
      async query() { return [{ id: 10, windowId: 1, active: true, index: 0, title: 'Flow', url: 'https://flow.google.com/project/1', status: 'complete' }]; },
      async get(id) { return { id, windowId: 1, active: true, url: 'https://flow.google.com/project/1', title: 'Flow', status: 'complete' }; },
      async captureVisibleTab() { return 'data:image/png;base64,iVBORw0KGgo='; },
    },
    scripting: {
      async executeScript({ func, args }) {
        return [{ result: { ok: true, calledWith: args, fnName: func.name || 'anon' } }];
      },
    },
    debugger: {
      async getTargets() { return [...attachedTabs].map((tabId) => ({ attached: true, tabId })); },
      async attach({ tabId }) { attachedTabs.add(tabId); debuggerCalls.push(['attach', tabId]); },
      async detach({ tabId }) { attachedTabs.delete(tabId); debuggerCalls.push(['detach', tabId]); },
      async sendCommand({ tabId }, method, params) {
        debuggerCalls.push(['cmd', tabId, method, params?.expression]);
        return { result: { value: 42, type: 'number' } };
      },
    },
  },
});

vm.runInContext(fs.readFileSync(path.join(__dirname, 'dev_mode_bg.js'), 'utf8'), context);
const dev = context.module.exports;

(async () => {
  assert.equal(await dev.devIsEnabled(), false);
  await assert.rejects(dev.devExecute('list_tabs', {}), /dev_mode_disabled/);

  await dev.devSetEnabled(true);
  assert.equal(await dev.devIsEnabled(), true);

  const tabsRes = await dev.devExecute('list_tabs', {});
  assert.equal(tabsRes.tabs.length, 1);
  assert.equal(tabsRes.tabs[0].url, 'https://flow.google.com/project/1');

  const evalRes = await dev.devExecute('eval_js', { tabId: 10, code: 'return 42;' });
  assert.equal(evalRes.value, 42);
  assert.deepEqual(debuggerCalls.map((c) => c[0]), ['attach', 'cmd', 'detach']);

  // Must not detach an already-attached shield debugger
  attachedTabs.add(10);
  debuggerCalls.length = 0;
  await dev.devExecute('eval_js', { tabId: 10, code: 'return 42;' });
  assert.deepEqual(debuggerCalls.map((c) => c[0]), ['cmd']);

  const shot = await dev.devExecute('screenshot', { tabId: 10 });
  assert.equal(shot.mime, 'image/png');
  assert.equal(shot.base64, 'iVBORw0KGgo=');

  await dev.devSetEnabled(false);
  await assert.rejects(dev.devExecute('list_tabs', {}), /dev_mode_disabled/);
  console.log('PASS Dev Mode opt-in gating, tab listing, CDP eval and screenshot');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

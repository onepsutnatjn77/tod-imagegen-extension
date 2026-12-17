const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const handlers = [];
const storage = {
  imagegenTabs: { 42: { job_id: 'ig123', provider: 'gemini', mode: 'run' }, 99: { job_id: 'igold', provider: 'qwen', mode: 'run' } },
  visibilityShield: 'on', dashboardRefreshSeconds: 5,
};
let bridgeMode = 'online';
const chrome = {
  runtime: { id: 'ext-id', getURL: (s) => 'chrome-extension://ext-id/' + s, onMessage: { addListener: (fn) => handlers.push(fn) }, onStartup: { addListener() {} }, onInstalled: { addListener() {} } },
  storage: { local: {
    get: async (key) => Object.fromEntries((Array.isArray(key) ? key : [key]).map((k) => [k, storage[k]])),
    set: async (data) => Object.assign(storage, data), remove: async (key) => delete storage[key],
  } },
  tabs: { query: async () => [{ id: 42, url: 'https://gemini.google.com/app' }, { id: 5, url: 'https://chatgpt.com/' }, { id: 6, url: 'https://chatgpt.com/c/test' }], onRemoved: { addListener() {} } },
  debugger: { getTargets: async () => [{ tabId: 42, attached: true }], onDetach: { addListener() {} } },
  alarms: { create() {}, onAlarm: { addListener() {} } },
};
const fetch = async (url, init) => {
  assert.equal(init.headers['X-Bridge-Token'], 'test-secret');
  if (url.endsWith('/status')) {
    if (bridgeMode === 'offline') throw Error('network');
    if (bridgeMode === 'unauthorized') return { status: 403, ok: false };
    return { status: 200, ok: true, json: async () => ({ worker_connected: true, text_worker_connected: true, recovery_client_ready: true }) };
  }
  if (url.includes('/jobs/')) return { status: 200, ok: true, json: async () => ({ status: 'running', stage: 'generating', prompt: 'must not leak' }) };
  throw Error('Unexpected request');
};
let source = fs.readFileSync(path.join(__dirname, 'imagegen_bg.js'), 'utf8');
source = source.replace(/\nigLoop\(\);\s*$/, '\n');
const context = vm.createContext({ chrome, fetch, URL, AbortSignal, setTimeout, clearTimeout,
  importScripts() {}, STUDIO_BRIDGE_TOKEN: 'test-secret' });
vm.runInContext(source, context, { filename: 'imagegen_bg.js' });
const listener = handlers.find((fn) => String(fn).includes('todbot-dashboard'));
assert.ok(listener);
const sender = { id: 'ext-id', url: 'chrome-extension://ext-id/dashboard.html' };
function send(message, from = sender) {
  return new Promise((resolve) => {
    const asynchronous = listener({ origin: 'todbot-dashboard', ...message }, from, resolve);
    if (asynchronous !== true && from === sender) throw Error('Expected asynchronous reply');
  });
}
(async () => {
  const status = await send({ type: 'status' });
  assert.equal(status.bridge.state, 'online'); assert.equal(status.bridge.workerConnected, true);
  assert.equal(status.sites.chatgpt, 2); assert.equal(status.sites.gemini, 1);
  assert.equal(status.jobs.length, 1); assert.equal(status.jobs[0].status, 'running'); assert.equal(status.jobs[0].shield, 'on');
  assert.doesNotMatch(JSON.stringify(status), /test-secret|must not leak|ig123/);
  assert.equal((await send({ type: 'shield-set', enabled: false })).ok, true); assert.equal(storage.visibilityShield, 'off');
  assert.equal((await send({ type: 'refresh-set', seconds: 30 })).ok, true); assert.equal(storage.dashboardRefreshSeconds, 30);
  assert.equal((await send({ type: 'refresh-set', seconds: 2 })).error, 'invalid_request');
  bridgeMode = 'unauthorized'; assert.equal((await send({ type: 'status' })).bridge.state, 'unauthorized');
  bridgeMode = 'offline'; assert.equal((await send({ type: 'status' })).bridge.state, 'offline');
  assert.equal((await send({ type: 'status' }, { id: 'ext-id', url: 'https://chatgpt.com/' })).error, 'unauthorized');
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'manifest.json'), 'utf8'));
  assert.equal(manifest.action.default_popup, 'dashboard.html');
  console.log('PASS dashboard status, job privacy, settings, offline/auth errors and sender validation');
})().catch((error) => { console.error(error); process.exitCode = 1; });

const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const moduleMock = { exports: {} };
const context = vm.createContext({ module: moduleMock, URL });
vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/arena_imagegen.js'), 'utf8'), context);
const Arena = moduleMock.exports;
const editor = { closest: () => form };
const form = { querySelector: () => ({ textContent: 'Direct' }),
  querySelectorAll: () => [{ textContent: 'Max' }] };
context.location = { pathname: '/image/direct' };
context.document = { querySelector: (selector) => selector.startsWith('textarea') ? editor : null };
assert.equal(Arena.newChat('image'), true);
assert.doesNotThrow(() => Arena.checkModel({ model: 'max' }, 'image'));
assert.throws(() => Arena.checkModel({ model: 'other' }, 'image'), /model/);
context.location.pathname = '/image/side-by-side';
assert.throws(() => Arena.checkModel({ model: 'max' }, 'image'), /Direct/);
const source = 'https://messages-prod.27c852f3500f38c1e7786e2c9ff9e48f.r2.cloudflarestorage.com/image.png';
const image = (overrides = {}) => ({ src: source, currentSrc: source, complete: true,
  naturalWidth: 1024, naturalHeight: 1024, className: 'h-[50vh]', closest: () => null, ...overrides });
const result = image();
context.document.querySelectorAll = () => [result, image({ src: 'https://evil.test/x', currentSrc: 'https://evil.test/x' }),
  image({ closest: () => ({}) }), image({ naturalWidth: 100 })];
assert.equal(Arena.images().length, 1);
assert.equal(Arena.images()[0], result);
console.log('PASS Arena Direct mode, model validation and generated-image filtering');

(async () => {
  let previews = 0;
  const uploaded = [];
  const input = { files: null, dispatchEvent(event) {
    assert.equal(event.type, 'change');
    assert.equal(event.bubbles, true);
    uploaded.push(this.files[0]);
    previews++;
  } };
  const uploadForm = { querySelector(selector) {
    if (selector === 'button[aria-label="Add files"]') return { disabled: false, getAttribute: () => null };
    if (selector === 'input[type="file"]') return input;
    return null;
  }, querySelectorAll: () => Array(previews).fill({}) };
  Arena.form = () => uploadForm;
  context.DataTransfer = class { constructor() { this.files = []; this.items = { add: (file) => this.files.push(file) }; } };
  context.File = class { constructor(parts, name, options) { this.name = name; this.type = options.type; } };
  context.Event = class { constructor(type, options) { this.type = type; this.bubbles = options.bubbles; } };
  context.atob = (s) => Buffer.from(s, 'base64').toString('binary');
  context.WebChat = { waitFor: async (fn) => fn() };
  await Arena.attachImages([{ base64: 'YQ==', name: 'first.png', mime: 'image/png' },
    { base64: 'Yg==', name: 'second.png', mime: 'image/png' }], Date.now() + 1000);
  assert.deepEqual(uploaded.map((file) => file.name), ['first.png', 'second.png']);
  input.dispatchEvent = () => {};
  await assert.rejects(Arena.attachImages([{ base64: 'YQ==' }], Date.now() + 1000), /không xác nhận được ảnh/);
  console.log('PASS Arena reference file input and missing-preview failure');
})().catch((error) => { console.error(error); process.exitCode = 1; });

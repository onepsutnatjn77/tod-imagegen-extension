const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

const moduleMock = { exports: {} };
const context = vm.createContext({
  module: moduleMock,
  URL,
  location: {
    href: 'https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1',
    origin: 'https://flow.google.com',
    pathname: '/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1',
  },
  getComputedStyle: () => ({ visibility: 'visible' }),
  KeyboardEvent: class { constructor(type, opts) { this.type = type; this.key = opts?.key; } },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  AbortSignal,
});
vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/flow_imagegen.js'), 'utf8'), context);
const Flow = moduleMock.exports;

// 1. URL & auth checks
assert.equal(Flow.projectIdFromUrl('https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1'), 'ed54d824-87e6-408b-b53d-d9ec5a27a9a1');
assert.equal(Flow.projectIdFromUrl('https://flow.google.com/about'), null);
assert.equal(Flow.isAuthRedirect('https://flow.google.com/about?returnUrl=%2Fproject%2F123'), true);
assert.equal(Flow.isAuthRedirect('https://accounts.google.com/v3/signin/identifier'), true);
assert.equal(Flow.isAuthRedirect('https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1'), false);

// 2. Key normalization & grid image filtering
assert.equal(
  Flow.normalizeImageKey('https://flow.google.com/asb/ABC123=s512-rw'),
  'https://flow.google.com/asb/ABC123'
);

const makeImg = (src, overrides = {}) => ({
  src,
  currentSrc: src,
  complete: true,
  naturalWidth: 1600,
  naturalHeight: 900,
  closest: () => null,
  ...overrides,
});

const validTileImg = makeImg('https://flow.google.com/asb/NEW_TILE');
const collectionImg = makeImg('https://flow.google.com/asb/COL_TILE', {
  closest: (sel) => (sel.includes('flow-collection-tile') ? {} : null),
});
const addMenuImg = makeImg('https://flow.google.com/asb/ADD_MENU', {
  closest: (sel) => (sel.includes('flow-add-menu-asset-item') ? {} : null),
});
const tinyImg = makeImg('https://flow.google.com/asb/TINY', { naturalWidth: 64, naturalHeight: 64 });

context.document = {
  querySelectorAll(selector) {
    if (selector.includes('flow-image-tile img')) return [validTileImg, collectionImg, addMenuImg, tinyImg];
    if (selector === 'flow-grid-tile-container') return [
      { querySelector: (s) => (s === 'flow-collection-tile' ? {} : s.includes('progressbar') ? {} : null), querySelectorAll: () => [] },
    ];
    return [];
  },
};

const grid = Flow.gridImages();
assert.equal(grid.length, 2);
const readyGrid = grid.filter((img) => img.ready);
assert.equal(readyGrid.length, 1);
assert.equal(readyGrid[0].src, 'https://flow.google.com/asb/NEW_TILE');
assert.equal(Flow.isGeneratingBusy(new Set()), false);
console.log('PASS Flow URL, grid filtering and collection-tile busy exclusion');

(async () => {
  // 3. Settings selection: switches from Video + x2 -> Hình ảnh + x1 + Nano Banana 2.1
  let overlayOpen = false;
  let menuOpen = false;
  let imageChecked = false;
  let x1Checked = false;
  let modelLabel = '🍌 Nano Banana 3 arrow_drop_down';
  const makeVisible = (extra = {}) => Object.defineProperties({
    getClientRects: () => [1],
    getBoundingClientRect: () => ({ width: 40, height: 24 }),
    closest: () => null,
    getAttribute(name) { return this._attrs?.[name] ?? null; },
  }, Object.getOwnPropertyDescriptors(extra));

  const imgToggle = makeVisible({
    innerText: 'image Hình ảnh',
    get _attrs() { return { role: 'radio', 'aria-checked': String(imageChecked) }; },
    click() { imageChecked = true; },
  });
  const x1Toggle = makeVisible({
    innerText: 'x1',
    get _attrs() { return { role: 'radio', 'aria-checked': String(x1Checked) }; },
    click() { x1Checked = true; },
  });
  const modelTrigger = makeVisible({
    get innerText() { return modelLabel; },
    _attrs: { 'aria-label': 'Chọn nhóm mô hình' },
    click() { menuOpen = true; },
  });
  const modelOpt21 = makeVisible({
    innerText: '🍌 Nano Banana 2.1',
    _attrs: { role: 'menuitem' },
    click() { modelLabel = '🍌 Nano Banana 2.1 arrow_drop_down'; menuOpen = false; },
  });
  const settingsBtn = makeVisible({
    get innerText() { return `${modelLabel.replace(' arrow_drop_down', '')} ${x1Checked ? 'x1' : 'x2'}`; },
    click() { overlayOpen = true; },
  });
  const overlayEl = {
    get children() {
      return overlayOpen ? [{ classList: { contains: (c) => c === 'cdk-overlay-backdrop' }, querySelector: () => null }] : [];
    },
    querySelector(sel) {
      if (!overlayOpen) return null;
      if (sel === '.cdk-overlay-backdrop') return { click() { overlayOpen = false; menuOpen = false; } };
      if (sel.includes('mô hình')) return modelTrigger;
      return null;
    },
    querySelectorAll(sel) {
      if (!overlayOpen) return [];
      if (sel.includes('radio')) return [imgToggle, x1Toggle];
      if (sel.includes('button')) return [imgToggle, x1Toggle, modelTrigger];
      return [];
    },
  };

  context.document = {
    dispatchEvent() {},
    querySelector(sel) {
      if (sel === '.cdk-overlay-container') return overlayEl;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'button.settings-trigger-button') return [settingsBtn];
      if (sel.includes('.cdk-overlay-container [role="menu"]')) return menuOpen ? [modelOpt21] : [];
      return [];
    },
  };

  await Flow.ensureSettings({ model: 'Nano Banana 2.1' }, Date.now() + 10000);
  assert.equal(imageChecked, true);
  assert.equal(x1Checked, true);
  assert.ok(settingsBtn.innerText.includes('Nano Banana 2.1'));
  assert.ok(settingsBtn.innerText.includes('x1'));
  console.log('PASS Flow ensureSettings switches to Image mode, x1 and requested model');

  // 4. Reference attachment via add-menu-trigger + sidebar-upload-btn + file input + asset item
  let attachCount = 0;
  let addMenuOpen = false;
  let inputMounted = false;
  let openUploadCalls = 0;
  let assetItems = [];
  const composerEl = {
    querySelector(sel) {
      if (sel === 'button.generate-icon-button') return {};
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'img') {
        return Array.from({ length: attachCount }, (_, i) => ({
          src: `https://flow.google.com/asb/REF_${i}`,
          currentSrc: `https://flow.google.com/asb/REF_${i}`,
          closest: () => null,
          getBoundingClientRect: () => ({ width: 48, height: 48 }),
          naturalWidth: 48,
        }));
      }
      return [];
    },
  };
  const editorEl = makeVisible({
    parentElement: composerEl,
    focus() {},
  });
  const addTrigger = makeVisible({
    click() { addMenuOpen = true; },
  });
  const uploadMediaBtn = makeVisible({
    innerText: 'upload Tải nội dung nghe nhìn lên',
    classList: { contains: (c) => c === 'sidebar-upload-btn' },
  });
  const addToPromptBtn = makeVisible({
    innerText: 'Thêm vào câu lệnh',
    disabled: false,
    click() { attachCount++; },
  });
  const fileInput = {
    type: 'file',
    accept: '.png,.jpg,.jpeg,.webp',
    multiple: true,
    files: null,
    dispatchEvent(evt) {
      if (evt.type === 'change') {
        assetItems = [makeVisible({
          innerText: 'image ref.png Hình ảnh',
          querySelector: (s) => (s === '.asset-title' ? { textContent: 'ref.png' } : null),
          click() {},
        })];
      }
    },
  };
  const addOverlayEl = {
    get children() {
      return addMenuOpen ? [{ classList: { contains: (c) => c === 'cdk-overlay-backdrop' }, querySelector: () => null }] : [];
    },
    querySelector(sel) {
      if (sel === '.cdk-overlay-backdrop') return { click() { addMenuOpen = false; } };
      return null;
    },
    querySelectorAll(sel) {
      if (!addMenuOpen) return [];
      if (sel === 'input[type="file"]') return inputMounted ? [fileInput] : [];
      if (sel === 'button.asset-item') return assetItems;
      if (sel.includes('sidebar-upload-btn')) return [uploadMediaBtn];
      if (sel.includes('button')) return [addToPromptBtn];
      return [];
    },
  };

  context.DataTransfer = class { constructor() { this.files = []; this.items = { add: (f) => this.files.push(f) }; } };
  context.File = class { constructor(parts, name, opts) { this.name = name; this.type = opts.type; } };
  context.Event = class { constructor(type, opts) { this.type = type; this.bubbles = opts?.bubbles; } };
  context.atob = (s) => Buffer.from(s, 'base64').toString('binary');

  context.document = {
    body: {},
    dispatchEvent() {},
    querySelector(sel) {
      if (sel === '.cdk-overlay-container') return addOverlayEl;
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ProseMirror')) return [editorEl];
      if (sel === 'button.add-menu-trigger') return [addTrigger];
      if (sel === 'input[type="file"]') return inputMounted ? [fileInput] : [];
      return [];
    },
  };

  const mockSend = async (type, payload) => {
    if (type === 'imagegen-flow-open-upload') {
      assert.equal(payload.job_id, 'job-1');
      openUploadCalls++;
      inputMounted = true;
      return { ok: true };
    }
    return { ok: true };
  };

  const count = await Flow.attachImages([{ base64: 'YQ==', name: 'ref.png', mime: 'image/png' }], Date.now() + 10000, mockSend, 'job-1');
  assert.equal(openUploadCalls, 1);
  assert.equal(count, 1);
  assert.equal(attachCount, 1);
  console.log('PASS Flow attachImages triggers sidebar-upload-btn and populates mounted file input');

  // 4b. Asset reuse: when todref_<hash> already exists in Flow's drawer, reuse it with 0 uploads
  const tagHash = await Flow.sha256Hex12(Flow.b64ToBytes('YQ=='));
  const expectedTag = `todref_${tagHash}`;
  let reusedClicks = 0;
  let reuseUploads = 0;
  attachCount = 0;
  addMenuOpen = false;
  assetItems = [makeVisible({
    innerText: `${expectedTag}.png Hình ảnh`,
    querySelector: (s) => (s === '.asset-text' ? { textContent: `${expectedTag}.png` } : null),
    click() { reusedClicks++; attachCount++; addMenuOpen = false; },
  })];
  const reuseSend = async (type) => {
    if (type === 'imagegen-flow-open-upload') reuseUploads++;
    return { ok: true };
  };
  const reusedCount = await Flow.attachImages([{ base64: 'YQ==', name: 'ref.png', mime: 'image/png' }], Date.now() + 10000, reuseSend, 'job-2');
  assert.equal(reusedCount, 1);
  assert.equal(reuseUploads, 0);
  assert.equal(reusedClicks, 1);
  assert.equal(Flow._lastAttachStats.reused, 1);
  assert.equal(Flow._lastAttachStats.uploaded, 0);
  console.log('PASS Flow attachImages reuses existing Flow project assets without re-uploading');

  // 5. Submit path uses imagegen-trusted-click with button center coordinates
  let trustedClickArgs = null;
  let editorValue = '';
  let generatedTiles = [];
  const genBtn = makeVisible({
    disabled: false,
    isConnected: true,
    classList: { contains: () => false },
    getBoundingClientRect: () => ({ left: 1200, top: 800, width: 32, height: 32 }),
    scrollIntoView() {},
    click() { throw new Error('Should not use untrusted submit.click() when trusted click succeeds'); },
  });
  const settingsDoneBtn = makeVisible({ innerText: '🍌 Nano Banana 3 x1', click() {} });
  const radioChecked = (text) => makeVisible({
    innerText: text,
    getAttribute(name) { return name === 'aria-checked' ? 'true' : null; },
  });
  const overlaySettings = {
    children: [],
    querySelector: () => null,
    querySelectorAll(sel) {
      if (sel.includes('radio')) return [radioChecked('image Hình ảnh'), radioChecked('x1')];
      return [];
    },
  };
  const pmEditor = makeVisible({
    parentElement: {
      querySelector: (s) => (s === 'button.generate-icon-button' ? genBtn : null),
      querySelectorAll: () => [],
    },
    get innerText() { return editorValue; },
    set innerText(v) { editorValue = v; },
    focus() {},
  });
  context.document = {
    dispatchEvent() {},
    execCommand(cmd, _ui, val) {
      if (cmd === 'selectAll' || cmd === 'delete') editorValue = '';
      if (cmd === 'insertText') editorValue = val;
      return true;
    },
    querySelector(sel) {
      if (sel === '.cdk-overlay-container') return overlaySettings;
      return null;
    },
    querySelectorAll(sel) {
      if (sel === 'button.settings-trigger-button') return [settingsDoneBtn];
      if (sel.includes('ProseMirror')) return [pmEditor];
      if (sel.includes('generate-icon-button')) return [genBtn];
      if (sel.includes('flow-image-tile img')) return generatedTiles;
      return [];
    },
  };
  context.fetch = async () => ({ ok: true, blob: async () => ({ type: 'image/png', size: 100 }) });
  context.FileReader = class {
    readAsDataURL() { this.result = 'data:image/png;base64,AAAA'; this.onload(); }
  };
  vm.runInContext('FLOW_PACE.resultStableMs = 50; FLOW_PACE.resultPoll = 20;', context);

  const runSend = async (type, data) => {
    if (type === 'imagegen-progress' && data?.data?.stage === 'sending') return { ok: true, body: { status: 'running' } };
    if (type === 'imagegen-trusted-click') {
      trustedClickArgs = data;
      generatedTiles = [makeImg('https://flow.google.com/asb/OUT_1')];
      return { ok: true };
    }
    return { ok: true };
  };
  const runResult = await Flow.run({ job_id: 'job-2', provider: 'flow', prompt: 'Studio tea bottle' }, runSend);
  assert.equal(trustedClickArgs?.job_id, 'job-2');
  assert.equal(trustedClickArgs?.x, 1216);
  assert.equal(trustedClickArgs?.y, 816);
  assert.equal(runResult.images.length, 1);
  assert.equal(runResult.images[0].base64, 'AAAA');
  console.log('PASS Flow run dispatches trusted click and downloads generated image');

  // 6. Reverse Alpha Blending watermark removal & non-watermarked guard
  const revertModuleMock = { exports: {} };
  const revertCtx = vm.createContext({
    module: revertModuleMock,
    exports: revertModuleMock.exports,
    Buffer,
    Uint8Array,
    Uint8ClampedArray,
    Float32Array,
    Map,
    Set,
    Math,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/flow_watermark_revert.js'), 'utf8'), revertCtx);
  const Revert = revertModuleMock.exports;
  const W = 512;
  const H = 512;
  const orig = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      orig[i] = 40 + ((x * 7 + y * 3) % 40);
      orig[i + 1] = 60 + ((x * 5 + y * 11) % 40);
      orig[i + 2] = 90 + ((x * 3 + y * 13) % 40);
      orig[i + 3] = 255;
    }
  }
  // Skip unwatermarked image
  const cleanProbe = Revert.removeWatermarkFromImageData({ width: W, height: H, data: new Uint8ClampedArray(orig) });
  assert.equal(cleanProbe.applied, false);
  assert.equal(cleanProbe.reason, 'no-watermark-detected');

  // Stamp synthetic Flow watermark at proportional size/margin and verify exact reversal
  const sz = Math.round(W / 15);
  const margin = Math.round((W * 2) / 15);
  const wx = W - margin - sz;
  const wy = H - margin - sz;
  const alphaMap = Revert.getAlphaMap(sz);
  const watermarked = new Uint8ClampedArray(orig);
  for (let r = 0; r < sz; r++) {
    for (let c = 0; c < sz; c++) {
      const a = alphaMap[r * sz + c];
      const idx = ((wy + r) * W + (wx + c)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        watermarked[idx + ch] = Math.round(a * 255 + (1 - a) * orig[idx + ch]);
      }
    }
  }
  const restored = Revert.removeWatermarkFromImageData({ width: W, height: H, data: watermarked }, { contourRepair: false });
  assert.equal(restored.applied, true);
  assert.equal(restored.size, sz);
  assert.equal(restored.x, wx);
  assert.equal(restored.y, wy);
  let maxErr = 0;
  for (let i = 0; i < orig.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(restored.imageData.data[i] - orig[i]));
  }
  assert.ok(maxErr <= 2, `Expected max pixel error <= 2, got ${maxErr}`);

  // Bright background (L~210) with a sharp crossing edge through the watermark region
  const brightOrig = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const base = y < wy + Math.floor(sz / 2) ? 205 : 220;
      const seam = Math.abs(y - (wy + Math.floor(sz / 2))) <= 1 ? -45 : 0;
      const v = Math.max(0, Math.min(255, base + seam + ((x + y) % 5)));
      brightOrig[i] = v;
      brightOrig[i + 1] = v - 2;
      brightOrig[i + 2] = v - 6;
      brightOrig[i + 3] = 255;
    }
  }
  const brightClean = Revert.removeWatermarkFromImageData({ width: W, height: H, data: new Uint8ClampedArray(brightOrig) });
  assert.equal(brightClean.applied, false);
  const brightWm = new Uint8ClampedArray(brightOrig);
  for (let r = 0; r < sz; r++) {
    for (let c = 0; c < sz; c++) {
      const a = alphaMap[r * sz + c];
      const idx = ((wy + r) * W + (wx + c)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        brightWm[idx + ch] = Math.round(a * 255 + (1 - a) * brightOrig[idx + ch]);
      }
    }
  }
  const brightRestored = Revert.removeWatermarkFromImageData({ width: W, height: H, data: brightWm });
  assert.equal(brightRestored.applied, true, 'Expected detection on bright background with crossing edge');
  assert.equal(brightRestored.x, wx);
  assert.equal(brightRestored.y, wy);
  console.log('PASS FlowWatermarkRevert reverses watermark mathematically and skips clean images');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

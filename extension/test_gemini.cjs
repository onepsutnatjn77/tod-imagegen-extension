const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// 1. Reverse Alpha Blending across Gemini 48@32 (1.0), 48@96 (0.60), 96@64 (1.0), 96-20260520@192, and unwatermarked images.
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
vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/gemini_watermark_revert.js'), 'utf8'), revertCtx);
const Revert = revertModuleMock.exports;

function makeTexturedImage(w, h) {
  const buf = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      buf[i] = 35 + ((x * 5 + y * 3) % 45);
      buf[i + 1] = 55 + ((x * 7 + y * 11) % 45);
      buf[i + 2] = 85 + ((x * 3 + y * 13) % 45);
      buf[i + 3] = 255;
    }
  }
  return buf;
}

function stampAndVerify(w, h, mapKey, size, margin, gain, expectedSource) {
  const orig = makeTexturedImage(w, h);
  const cleanProbe = Revert.removeWatermarkFromImageData({ width: w, height: h, data: new Uint8ClampedArray(orig) });
  assert.equal(cleanProbe.applied, false);
  assert.equal(cleanProbe.reason, 'no-watermark-detected');

  const alphaMap = Revert.getAlphaMap(mapKey, size);
  const wx = w - margin - size;
  const wy = h - margin - size;
  const watermarked = new Uint8ClampedArray(orig);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const a = Math.min(alphaMap[r * size + c] * gain, 0.99);
      if (a <= 0.002) continue;
      const idx = ((wy + r) * w + (wx + c)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        watermarked[idx + ch] = Math.round(a * 255 + (1 - a) * orig[idx + ch]);
      }
    }
  }

  const res = Revert.removeWatermarkFromImageData(
    { width: w, height: h, data: watermarked },
    { contourRepair: false }
  );
  assert.equal(res.applied, true, `Expected watermark detection on ${w}x${h} ${expectedSource}`);
  assert.equal(res.size, size);
  assert.equal(res.x, wx);
  assert.equal(res.y, wy);
  assert.equal(res.source, expectedSource);
  assert.ok(Math.abs(res.alphaGain - gain) <= 0.04, `Expected alphaGain ~${gain}, got ${res.alphaGain}`);
  let maxErr = 0;
  for (let i = 0; i < orig.length; i++) {
    maxErr = Math.max(maxErr, Math.abs(res.imageData.data[i] - orig[i]));
  }
  assert.ok(maxErr <= 4, `Expected max pixel error <= 4 for ${expectedSource} (gain=${gain}), got ${maxErr}`);
}

stampAndVerify(1024, 1024, '48', 48, 32, 1.0, 'gemini-48-32');
stampAndVerify(1024, 1024, '48', 48, 32, 0.6, 'gemini-48-32');
stampAndVerify(2048, 2048, '48', 48, 96, 0.6, 'gemini-48-96');
stampAndVerify(1600, 1200, '96', 96, 64, 1.0, 'gemini-96-64');
stampAndVerify(2816, 1536, '96-20260520', 96, 192, 1.0, 'gemini-2816x1536-96-20260520');

// Bright background (L~210) with a sharp crossing edge through the 48@96 watermark region
{
  const w = 1024, h = 1024, size = 48, margin = 96;
  const wx = w - margin - size, wy = h - margin - size;
  const brightOrig = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const base = y < wy + 24 ? 204 : 218;
      const seam = Math.abs(y - (wy + 24)) <= 1 ? -40 : 0;
      const v = Math.max(0, Math.min(255, base + seam + ((x + y) % 4)));
      brightOrig[i] = v;
      brightOrig[i + 1] = v - 2;
      brightOrig[i + 2] = v - 5;
      brightOrig[i + 3] = 255;
    }
  }
  assert.equal(Revert.removeWatermarkFromImageData({ width: w, height: h, data: new Uint8ClampedArray(brightOrig) }).applied, false);
  const alphaMap = Revert.getAlphaMap('48', size);
  const brightWm = new Uint8ClampedArray(brightOrig);
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      const a = Math.min(alphaMap[r * size + c] * 0.6, 0.99);
      if (a <= 0.002) continue;
      const idx = ((wy + r) * w + (wx + c)) * 4;
      for (let ch = 0; ch < 3; ch++) {
        brightWm[idx + ch] = Math.round(a * 255 + (1 - a) * brightOrig[idx + ch]);
      }
    }
  }
  const brightRes = Revert.removeWatermarkFromImageData({ width: w, height: h, data: brightWm });
  assert.equal(brightRes.applied, true, 'Expected Gemini detection on bright background with crossing edge');
  assert.equal(brightRes.x, wx);
  assert.equal(brightRes.y, wy);
}
console.log('PASS GeminiWatermarkRevert handles classic, 2026 weak-alpha, 96-20260520, and clean images');

// 2. GeminiImageGen URL routing (/app and /image), conversationId, revoked blob canvas fallback & watermark revert
const gemModuleMock = { exports: {} };
const gemCtx = vm.createContext({
  module: gemModuleMock,
  exports: gemModuleMock.exports,
  URL,
  Blob,
  AbortSignal,
  Buffer,
  Uint8Array,
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  location: { pathname: '/image', origin: 'https://gemini.google.com', href: 'https://gemini.google.com/image?hl=en' },
  GeminiWatermarkRevert: {
    async removeFromBlob(blob) {
      return { applied: true, blob: new Blob(['CLEAN_PNG'], { type: 'image/png' }), source: 'gemini-48-96', size: 48, x: 1904, y: 1904, alphaGain: 0.6, score: 0.99 };
    },
  },
  fetch: async () => { throw new TypeError('Failed to fetch revoked blob'); },
  document: {
    querySelectorAll(sel) {
      if (sel.includes('img')) {
        return [{
          src: 'blob:https://gemini.google.com/revoked-1',
          currentSrc: 'blob:https://gemini.google.com/revoked-1',
          complete: true,
          naturalWidth: 2048,
          naturalHeight: 2048,
        }];
      }
      return [];
    },
    createElement(tag) {
      assert.equal(tag, 'canvas');
      return {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage() {} }),
        toBlob(cb, mime) { cb(new Blob(['RAW_CANVAS_PNG'], { type: mime || 'image/png' })); },
      };
    },
  },
  FileReader: class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((ab) => {
        this.result = 'data:' + (blob.type || 'image/png') + ';base64,' + Buffer.from(ab).toString('base64');
        this.onload();
      });
    }
  },
});
vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/gemini_imagegen.js'), 'utf8'), gemCtx);
const GeminiImageGen = gemModuleMock.exports;

assert.equal(GeminiImageGen.isNewChatPath('/app'), true);
assert.equal(GeminiImageGen.isNewChatPath('/image'), true);
assert.equal(GeminiImageGen.isNewChatPath('/u/0/image/'), true);
assert.equal(GeminiImageGen.isNewChatPath('/app/bc8f8c50e2703a72'), false);
assert.equal(GeminiImageGen.conversationId(), null);
gemCtx.location.pathname = '/app/bc8f8c50e2703a72';
assert.equal(GeminiImageGen.conversationId(), 'bc8f8c50e2703a72');
gemCtx.location.pathname = '/u/1/image/abc_123';
assert.equal(GeminiImageGen.conversationId(), 'abc_123');
console.log('PASS GeminiImageGen supports /app and /image URL states');

// 3. MAIN-world hook intercepts googleusercontent/lh3.google.com images & ignores non-image alr=yes hops and avatars
(async () => {
  const traces = [];
  const dlResult = await GeminiImageGen.download(
    'job-gem-1',
    { src: 'blob:https://gemini.google.com/revoked-1', width: 2048, height: 2048 },
    async () => ({ ok: false }),
    (lvl, msg, detail) => traces.push({ lvl, msg, detail })
  );
  assert.equal(dlResult.mime, 'image/png');
  assert.equal(Buffer.from(dlResult.base64, 'base64').toString('utf8'), 'CLEAN_PNG');
  assert.ok(traces.some((t) => t.msg === 'gemini watermark reverted'));

  // Test HTTPS image path via background bridge fetch
  const rawHttpsB64 = Buffer.from('RAW_HTTPS_BYTES').toString('base64');
  const dlHttps = await GeminiImageGen.download(
    'job-gem-2',
    { src: 'https://lh3.googleusercontent.com/gg/XYZ=s0', width: 2048, height: 2048 },
    async (type) => {
      assert.equal(type, 'imagegen-fetch-gemini-image');
      return { ok: true, base64: rawHttpsB64, mime: 'image/jpeg' };
    },
    () => {}
  );
  assert.equal(Buffer.from(dlHttps.base64, 'base64').toString('utf8'), 'CLEAN_PNG');
  console.log('PASS GeminiImageGen.download reverts watermark on revoked blob: and https paths');

  let baseFetchCalls = 0;
  let anchorClicks = 0;
  const listeners = new Map();
  const baseFetch = async (url) => {
    baseFetchCalls += 1;
    if (String(url).includes('=d-I')) {
      return new Response('https://lh3.googleusercontent.com/rd-gg/FINAL=s0-d-I?alr=yes', {
        status: 200,
        headers: { 'Content-Type': 'text/plain; charset=UTF-8' },
      });
    }
    return new Response('DIRTY_IMAGE', {
      status: 200,
      headers: { 'Content-Type': 'image/png', 'Content-Length': '11' },
    });
  };
  function FakeAnchor() {}
  FakeAnchor.prototype.click = function () { anchorClicks += 1; };

  const hookWindow = { fetch: baseFetch, addEventListener() {} };
  const hookCtx = vm.createContext({
    window: hookWindow,
    globalThis: hookWindow,
    location: { href: 'https://gemini.google.com/app/bc8f8c50e2703a72', origin: 'https://gemini.google.com' },
    URL,
    Blob,
    Request,
    Response,
    Headers,
    setInterval: () => 1,
    HTMLAnchorElement: FakeAnchor,
    document: {
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      createElement: () => new FakeAnchor(),
      body: { appendChild() {} },
    },
    GeminiWatermarkRevert: {
      async removeFromBlob(blob) {
        return { applied: true, blob: new Blob(['HOOK_CLEANED'], { type: 'image/png' }) };
      },
    },
  });
  hookWindow.window = hookWindow;
  vm.runInContext(fs.readFileSync(path.join(__dirname, 'sites/gemini_watermark_hook.js'), 'utf8'), hookCtx);

  // Simulate third-party extension overwriting window.fetch, then pointerdown re-wrap
  hookWindow.fetch = async (u) => baseFetch(u);
  for (const fn of (listeners.get('pointerdown') || [])) fn();

  // Hop 1: text/plain redirect token -> passed through unmodified
  const hop1 = await hookWindow.fetch('https://lh3.googleusercontent.com/gg/ABC=d-I?alr=yes');
  assert.equal(await hop1.text(), 'https://lh3.googleusercontent.com/rd-gg/FINAL=s0-d-I?alr=yes');

  // Hop 2: final image/png -> watermark reverted
  const hop2 = await hookWindow.fetch('https://lh3.googleusercontent.com/rd-gg/FINAL=s0-d-I?alr=yes');
  assert.equal(await hop2.text(), 'HOOK_CLEANED');

  // User avatar (/a/) -> NOT touched by watermark remover
  const avatar = await hookWindow.fetch('https://lh3.googleusercontent.com/a/ACg8ocAvatar=s64');
  assert.equal(await avatar.text(), 'DIRTY_IMAGE');
  assert.equal(baseFetchCalls, 3);
  console.log('PASS gemini_watermark_hook intercepts rd-gg images, survives fetch overwrite, and skips avatars/tokens');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});

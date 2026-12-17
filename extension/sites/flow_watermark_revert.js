/* Reverse Alpha Blending watermark remover for Google Flow images (browser + Node). */
const FlowWatermarkRevert = (() => {
  const BASE_SIZE = 102;
  const QUAD_SIZE = 51;
  const ALPHA_THRESHOLD = 0.002;
  const MAX_ALPHA = 0.99;
  const LOGO_VALUE = 255;
  const MIN_DETECT_GRAD_CORR = 0.22;

  // Calibrated 51x51 top-left quadrant (4-way symmetric) extracted from Google Flow output.
  const FLOW_ALPHA_Q51_B64 =
    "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AAAAAAAAAAAAAQYSJjxFS01MTU1LTExMTU5NTU1MTUxMTU1NAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABBhctOUVJTE1OTU1MTU1MTE1MTU5NTUxMTU1MAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQIIFitCSUxMTU1NTUxMTU1NTUxMTUxNTExMTE5NAAAAAAAAAAAAAAABAAAAAAAAAAAABA8eMj1IS01MTUxNTExMTE1OTUxMTExNTE1MTE1NAAAAAAIAAAAAAAAAAAAAAAAAAAAAECs8S0tNTk1NTU1NTE1NTE1NTU1MTE1NTU1NTU1MAAAAAAAAAAAAAAAAAAAAAQABBgwWKDtFTExNTU1NTU1NTU1OTUxMTU1NTE1NTUxNTU1NAAAAAAAAAAAAAAAAAAAAAAAIGTBBR0xNTUxNTUxNTU1NTE1NTExMTE1MTU1NTUxNTU1NAAAAAAAAAAAAAAAAAAAECBAhMz1GSUxNTExNTUxMTE1MTExNTU1MTExNTU1MTU1NTU1NAAAAAAAAAAAAAAAAAAUUJTRDTEtLTUxNTE1NTU1NTU1NTExNTkxMTU1NTUxNTU1NTU1NAAAAAQAAAAABBAUJESItOEFITUxNTU1MTU1NTU1MTE1MTU1MTU1NTU1NTE1NTU1NTU1MAAAAAgAAAAADDxsoNUJISUtMTExNTk1NTU1NTU1NTU1NTU1NTUxMTU1NTU1NTU1NTE1MAAACAwQEBggXJzI7Q0pMTU1NTExNTU1NTU1MTU1OTUxNTU1MTExNTUxMTU1NTU1NTUxMAAAHERcfKTE6REZISkxMTExNTExNTU1NTUxMTU1NTU1MTU1MTExMTU1NTU1NTU1NTE1MAgoYKDA2P0dKTE1NTE1MTExNTU1MTExMTU1MTE1NTU1MTU1NTUxMTU1NTU1NTE1MTUxNGSw4QUNFSUpLS01MTExMTExNTUxMTExNTU1NTE1NTU1NTE1NTU5NTU1NTU1NTUxNTE1NK0ZKTUxNTUxNTExMTExMTExNTUxMTU1NTUxMTE1NTU1NTU1NTE1NTE1NTU1MTExMTU1N";

  let cachedBaseMap = null;
  const resizedCache = new Map();
  const contourGradCache = new WeakMap();

  function decodeBase64Bytes(b64) {
    if (typeof Buffer !== "undefined") {
      return new Uint8Array(Buffer.from(b64, "base64"));
    }
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  function getBaseAlphaMap() {
    if (cachedBaseMap) return cachedBaseMap;
    const q = decodeBase64Bytes(FLOW_ALPHA_Q51_B64);
    const full = new Float32Array(BASE_SIZE * BASE_SIZE);
    for (let r = 0; r < QUAD_SIZE; r++) {
      for (let c = 0; c < QUAD_SIZE; c++) {
        const val = q[r * QUAD_SIZE + c] / 255.0;
        const r2 = BASE_SIZE - 1 - r;
        const c2 = BASE_SIZE - 1 - c;
        full[r * BASE_SIZE + c] = val;
        full[r * BASE_SIZE + c2] = val;
        full[r2 * BASE_SIZE + c] = val;
        full[r2 * BASE_SIZE + c2] = val;
      }
    }
    cachedBaseMap = full;
    return cachedBaseMap;
  }

  function getAlphaMap(targetSize) {
    if (targetSize === BASE_SIZE) return getBaseAlphaMap();
    const cached = resizedCache.get(targetSize);
    if (cached) return cached;

    const base = getBaseAlphaMap();
    const out = new Float32Array(targetSize * targetSize);
    if (targetSize <= 1) {
      out[0] = base[0];
      resizedCache.set(targetSize, out);
      return out;
    }

    const scale = BASE_SIZE / targetSize;
    for (let r = 0; r < targetSize; r++) {
      const sy = Math.max(0, Math.min(BASE_SIZE - 1, (r + 0.5) * scale - 0.5));
      const y0 = Math.floor(sy);
      const y1 = Math.min(BASE_SIZE - 1, y0 + 1);
      const fy = sy - y0;
      for (let c = 0; c < targetSize; c++) {
        const sx = Math.max(0, Math.min(BASE_SIZE - 1, (c + 0.5) * scale - 0.5));
        const x0 = Math.floor(sx);
        const x1 = Math.min(BASE_SIZE - 1, x0 + 1);
        const fx = sx - x0;

        const v00 = base[y0 * BASE_SIZE + x0];
        const v10 = base[y0 * BASE_SIZE + x1];
        const v01 = base[y1 * BASE_SIZE + x0];
        const v11 = base[y1 * BASE_SIZE + x1];
        const top = v00 + (v10 - v00) * fx;
        const bot = v01 + (v11 - v01) * fx;
        out[r * targetSize + c] = top + (bot - top) * fy;
      }
    }
    resizedCache.set(targetSize, out);
    return out;
  }

  function computeGradientField(gray, width, height) {
    const gx = new Float32Array(width * height);
    const gy = new Float32Array(width * height);
    const mag = new Float32Array(width * height);
    for (let r = 0; r < height; r++) {
      const rm = Math.max(0, r - 1);
      const rp = Math.min(height - 1, r + 1);
      const dyScale = (r === 0 || r === height - 1) ? 1.0 : 0.5;
      for (let c = 0; c < width; c++) {
        const cm = Math.max(0, c - 1);
        const cp = Math.min(width - 1, c + 1);
        const dxScale = (c === 0 || c === width - 1) ? 1.0 : 0.5;
        const idx = r * width + c;
        const vx = (gray[r * width + cp] - gray[r * width + cm]) * dxScale;
        const vy = (gray[rp * width + c] - gray[rm * width + c]) * dyScale;
        gx[idx] = vx;
        gy[idx] = vy;
        mag[idx] = Math.hypot(vx, vy);
      }
    }
    return { gx, gy, mag };
  }

  function getAlphaContourSamples(alphaMap, size) {
    const cached = contourGradCache.get(alphaMap);
    if (cached && cached.size === size) return cached;

    const n = size * size;
    const gx = new Float32Array(n);
    const gy = new Float32Array(n);
    const mag = new Float32Array(n);
    let maxMag = 0;
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const i = r * size + c;
        const dx = alphaMap[i + 1] - alphaMap[i];
        const dy = alphaMap[i + size] - alphaMap[i];
        gx[i] = dx;
        gy[i] = dy;
        const m = Math.hypot(dx, dy);
        mag[i] = m;
        if (m > maxMag) maxMag = m;
      }
    }

    const thresh = 0.12 * maxMag;
    const tmpRows = [];
    const tmpCols = [];
    const tmpGx = [];
    const tmpGy = [];
    let denTmpl = 0;
    if (maxMag > 1e-6) {
      for (let r = 0; r < size - 1; r++) {
        for (let c = 0; c < size - 1; c++) {
          const i = r * size + c;
          if (mag[i] < thresh) continue;
          tmpRows.push(r);
          tmpCols.push(c);
          tmpGx.push(gx[i]);
          tmpGy.push(gy[i]);
          denTmpl += gx[i] * gx[i] + gy[i] * gy[i];
        }
      }
    }

    const samples = {
      size,
      count: tmpRows.length,
      rows: Uint16Array.from(tmpRows),
      cols: Uint16Array.from(tmpCols),
      tgx: Float32Array.from(tmpGx),
      tgy: Float32Array.from(tmpGy),
      denTmpl,
    };
    contourGradCache.set(alphaMap, samples);
    return samples;
  }

  function gradientCorrelation(imageData, alphaMap, x0, y0, size) {
    const { width, height, data } = imageData;
    if (x0 < 0 || y0 < 0 || x0 + size > width || y0 + size > height) return 0;
    const samples = getAlphaContourSamples(alphaMap, size);
    if (samples.count === 0 || samples.denTmpl <= 1e-6) return 0;

    const lumAt = (px, py) => {
      const i = (py * width + px) * 4;
      return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    };

    const { count, rows, cols, tgx, tgy, denTmpl } = samples;
    let num = 0;
    let denPatch = 0;
    for (let k = 0; k < count; k++) {
      const px = x0 + cols[k];
      const py = y0 + rows[k];
      const l00 = lumAt(px, py);
      const pgx = lumAt(px + 1, py) - l00;
      const pgy = lumAt(px, py + 1) - l00;
      num += pgx * tgx[k] + pgy * tgy[k];
      denPatch += pgx * pgx + pgy * pgy;
    }
    if (denPatch <= 1e-6) return 0;
    return num / Math.sqrt(denPatch * denTmpl);
  }

  function detectWatermark(imageData) {
    const { width, height } = imageData;
    const minDim = Math.min(width, height);
    if (minDim < 128) return null;

    const flowSize = Math.max(16, Math.round(minDim / 15));
    const flowMargin = Math.round((minDim * 2) / 15);
    const primary = [];
    for (const sz of [flowSize, flowSize - 1, flowSize + 1]) {
      if (sz < 16 || sz >= minDim) continue;
      primary.push({ size: sz, margin: flowMargin, alphaGain: 1.0, source: "flow-proportional" });
    }

    let best = null;
    for (const cand of primary) {
      const alphaMap = getAlphaMap(cand.size);
      const baseX = width - cand.margin - cand.size;
      const baseY = height - cand.margin - cand.size;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const x = baseX + dx;
          const y = baseY + dy;
          if (x < 0 || y < 0 || x + cand.size > width || y + cand.size > height) continue;
          const score = gradientCorrelation(imageData, alphaMap, x, y, cand.size);
          if (!best || score > best.score) {
            best = { score, x, y, size: cand.size, alphaGain: cand.alphaGain, source: cand.source, alphaMap };
          }
        }
      }
    }
    if (best && best.score >= MIN_DETECT_GRAD_CORR) {
      return best;
    }

    // Fallback for classic Gemini fixed corner layouts if Flow proportional check didn't trigger.
    const fallbacks = [
      { size: 96, margin: 64, alphaGain: 1.65, source: "gemini-96" },
      { size: 48, margin: 32, alphaGain: 1.65, source: "gemini-48" },
      { size: 48, margin: 96, alphaGain: 1.65, source: "gemini-48-large-margin" },
    ];
    for (const cand of fallbacks) {
      const x = width - cand.margin - cand.size;
      const y = height - cand.margin - cand.size;
      if (x < 0 || y < 0) continue;
      const alphaMap = getAlphaMap(cand.size);
      const score = gradientCorrelation(imageData, alphaMap, x, y, cand.size);
      if (!best || score > best.score) {
        best = { score, x, y, size: cand.size, alphaGain: cand.alphaGain, source: cand.source, alphaMap };
      }
    }
    return best && best.score >= MIN_DETECT_GRAD_CORR ? best : null;
  }

  function repairContour(imageData, alphaMap, x0, y0, size) {
    const { width, height, data } = imageData;
    const { gx, gy, mag } = computeGradientField(alphaMap, size, size);
    let maxMag = 0;
    for (let i = 0; i < mag.length; i++) {
      if (mag[i] > maxMag) maxMag = mag[i];
    }
    if (maxMag <= 1e-6) return;

    const thresh = 0.14 * maxMag;
    const rad = Math.max(1, Math.round(size / 48));
    const step = Math.max(2.0, size * 0.035);
    const snapshot = new Uint8ClampedArray(size * size * 3);
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        const si = ((y0 + r) * width + (x0 + c)) * 4;
        const di = (r * size + c) * 3;
        snapshot[di] = data[si];
        snapshot[di + 1] = data[si + 1];
        snapshot[di + 2] = data[si + 2];
      }
    }

    const readPx = (gxCoord, gyCoord, ch) => {
      const cx = Math.max(0, Math.min(width - 1, gxCoord));
      const cy = Math.max(0, Math.min(height - 1, gyCoord));
      if (cx >= x0 && cx < x0 + size && cy >= y0 && cy < y0 + size) {
        return snapshot[((cy - y0) * size + (cx - x0)) * 3 + ch];
      }
      return data[(cy * width + cx) * 4 + ch];
    };

    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        let localMax = 0;
        let bestR = r;
        let bestC = c;
        const rMin = Math.max(0, r - rad);
        const rMax = Math.min(size - 1, r + rad);
        const cMin = Math.max(0, c - rad);
        const cMax = Math.min(size - 1, c + rad);
        for (let rr = rMin; rr <= rMax; rr++) {
          for (let cc = cMin; cc <= cMax; cc++) {
            const v = mag[rr * size + cc];
            if (v > localMax) {
              localMax = v;
              bestR = rr;
              bestC = cc;
            }
          }
        }
        if (localMax <= thresh) continue;

        const gIdx = bestR * size + bestC;
        const nx = -gx[gIdx];
        const ny = -gy[gIdx];
        const nlen = Math.hypot(nx, ny);
        if (nlen < 1e-6) continue;

        const ox = Math.round(x0 + c + (step * nx) / nlen);
        const oy = Math.round(y0 + r + (step * ny) / nlen);
        const ix = Math.round(x0 + c - (step * nx) / nlen);
        const iy = Math.round(y0 + r - (step * ny) / nlen);

        const o0 = readPx(ox, oy, 0);
        const i0 = readPx(ix, iy, 0);
        const o1 = readPx(ox, oy, 1);
        const i1 = readPx(ix, iy, 1);
        const o2 = readPx(ox, oy, 2);
        const i2 = readPx(ix, iy, 2);
        // Skip repair when a strong real background edge crosses the contour.
        const crossDiff = (Math.abs(o0 - i0) + Math.abs(o1 - i1) + Math.abs(o2 - i2)) / 3.0;
        if (crossDiff > 14.0) continue;

        const baseIdx = (r * size + c) * 3;
        const pred = [0.5 * (o0 + i0), 0.5 * (o1 + i1), 0.5 * (o2 + i2)];
        const meanDiff = (
          Math.abs(pred[0] - snapshot[baseIdx]) +
          Math.abs(pred[1] - snapshot[baseIdx + 1]) +
          Math.abs(pred[2] - snapshot[baseIdx + 2])
        ) / 3.0;
        if (meanDiff > 1.8) {
          const outIdx = ((y0 + r) * width + (x0 + c)) * 4;
          for (let ch = 0; ch < 3; ch++) {
            const blended = Math.round(0.1 * snapshot[baseIdx + ch] + 0.9 * pred[ch]);
            data[outIdx + ch] = Math.max(0, Math.min(255, blended));
          }
        }
      }
    }
  }

  function removeWatermarkFromImageData(imageData, options = {}) {
    if (!imageData || !imageData.data || !imageData.width || !imageData.height) {
      return { applied: false, reason: "invalid-image-data", imageData };
    }

    const hit = options.position
      ? {
          x: options.position.x,
          y: options.position.y,
          size: options.position.width || options.position.size,
          alphaGain: options.alphaGain || 1.0,
          score: 1.0,
          source: "explicit",
          alphaMap: getAlphaMap(options.position.width || options.position.size),
        }
      : detectWatermark(imageData);

    if (!hit) {
      return { applied: false, reason: "no-watermark-detected", imageData };
    }

    const { x, y, size, alphaGain, alphaMap } = hit;
    const { width, data } = imageData;

    for (let row = 0; row < size; row++) {
      for (let col = 0; col < size; col++) {
        const rawAlpha = alphaMap[row * size + col] * alphaGain;
        if (rawAlpha < ALPHA_THRESHOLD) continue;
        const alpha = Math.min(rawAlpha, MAX_ALPHA);
        const oneMinusAlpha = 1.0 - alpha;
        const imgIdx = ((y + row) * width + (x + col)) * 4;
        for (let c = 0; c < 3; c++) {
          const watermarked = data[imgIdx + c];
          const original = (watermarked - alpha * LOGO_VALUE) / oneMinusAlpha;
          data[imgIdx + c] = Math.max(0, Math.min(255, Math.round(original)));
        }
      }
    }

    if (options.contourRepair !== false) {
      repairContour(imageData, alphaMap, x, y, size);
    }

    return {
      applied: true,
      score: hit.score,
      source: hit.source,
      size,
      x,
      y,
      alphaGain,
      imageData,
    };
  }

  async function decodeBlobToCanvas(blob) {
    if (typeof createImageBitmap === "function" && typeof OffscreenCanvas !== "undefined") {
      const bmp = await createImageBitmap(blob);
      try {
        const canvas = new OffscreenCanvas(bmp.width, bmp.height);
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        if (!ctx) throw new Error("2d context unavailable");
        ctx.drawImage(bmp, 0, 0);
        return { canvas, ctx, width: bmp.width, height: bmp.height };
      } finally {
        bmp.close();
      }
    }
    if (typeof document !== "undefined" && typeof Image !== "undefined") {
      const url = URL.createObjectURL(blob);
      try {
        const img = await new Promise((resolve, reject) => {
          const el = new Image();
          el.onload = () => resolve(el);
          el.onerror = () => reject(new Error("Image decode failed"));
          el.src = url;
        });
        const canvas = document.createElement("canvas");
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0);
        return { canvas, ctx, width: canvas.width, height: canvas.height };
      } finally {
        URL.revokeObjectURL(url);
      }
    }
    throw new Error("Canvas runtime unavailable");
  }

  async function canvasToBlob(canvas, mime) {
    const outType = mime === "image/jpeg" || mime === "image/webp" ? mime : "image/png";
    const quality = outType === "image/png" ? undefined : 0.96;
    if (typeof canvas.convertToBlob === "function") {
      return await canvas.convertToBlob(quality !== undefined ? { type: outType, quality } : { type: outType });
    }
    return await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error("canvas.toBlob failed"))),
        outType,
        quality
      );
    });
  }

  async function removeFromBlob(blob, options = {}) {
    if (!blob || !String(blob.type || "").startsWith("image/") || blob.size === 0) {
      return { blob, applied: false, meta: { reason: "not-image" } };
    }
    const { canvas, ctx, width, height } = await decodeBlobToCanvas(blob);
    if (Math.min(width, height) < 128) {
      return { blob, applied: false, meta: { reason: "too-small", width, height } };
    }
    const imageData = ctx.getImageData(0, 0, width, height);
    const meta = removeWatermarkFromImageData(imageData, options);
    if (!meta.applied) {
      return { blob, applied: false, meta: { ...meta, width, height } };
    }
    ctx.putImageData(meta.imageData, 0, 0);
    const outBlob = await canvasToBlob(canvas, blob.type);
    return {
      blob: outBlob,
      applied: true,
      meta: { ...meta, width, height, mime: outBlob.type },
    };
  }

  return {
    BASE_SIZE,
    QUAD_SIZE,
    getBaseAlphaMap,
    getAlphaMap,
    gradientCorrelation,
    detectWatermark,
    removeWatermarkFromImageData,
    removeFromBlob,
  };
})();

if (typeof module !== "undefined" && module.exports) {
  module.exports = FlowWatermarkRevert;
} else {
  globalThis.FlowWatermarkRevert = FlowWatermarkRevert;
}

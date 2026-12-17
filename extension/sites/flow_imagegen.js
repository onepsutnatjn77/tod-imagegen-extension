/* Google Flow (https://flow.google.com/) worker for the ImageGen bridge. */
const FLOW_PACE = {
  poll: 200,
  overlayPoll: 100,
  overlaySettle: 150,
  typing: 250,
  pasteProbeMs: 1400,
  uploadTimeoutMs: 90000,
  downloadTimeoutMs: 60000,
  resultPoll: 500,
  resultStableMs: 1200,
  heartbeatMs: 25000,
};

const FlowImageGen = {
  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },

  async waitFor(check, deadline, interval = FLOW_PACE.poll) {
    while (Date.now() < deadline) {
      try {
        const value = await check();
        if (value) return value;
      } catch (error) {
        if (error && error.fatal) throw error;
      }
      await this.sleep(interval);
    }
    return null;
  },

  norm(text) {
    return String(text || "").replace(/\s+/g, " ").trim();
  },

  stripEmoji(text) {
    return this.norm(String(text || "").replace(/[^\p{L}\p{N}:._+\-\s/]/gu, " "));
  },

  visible(el) {
    if (!el || !el.getClientRects().length) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 &&
      getComputedStyle(el).visibility !== "hidden" &&
      !el.closest('[inert], [aria-hidden="true"]');
  },

  projectIdFromUrl(href = location.href) {
    try {
      const url = new URL(href);
      const match = url.pathname.match(/^\/project\/([0-9a-f-]{12,})(?:\/|$)/i);
      return match ? match[1] : null;
    } catch {
      return null;
    }
  },

  isAuthRedirect(href = location.href) {
    try {
      const url = new URL(href);
      if (url.hostname === "accounts.google.com") return true;
      return url.hostname === "flow.google.com" && /^\/(?:about|signin|login)(?:\/|$)/i.test(url.pathname);
    } catch {
      return false;
    }
  },

  editor() {
    const candidates = [...document.querySelectorAll('div.ProseMirror[role="textbox"], div[role="textbox"][contenteditable="true"], [contenteditable="true"].ProseMirror')]
      .filter((el) => this.visible(el));
    return candidates.find((el) => this.composerRoot(el)) || candidates[0] || null;
  },

  composerRoot(ed = this.editor()) {
    let cur = ed?.parentElement;
    for (let i = 0; i < 8 && cur && cur !== document.body; i++, cur = cur.parentElement) {
      if (cur.querySelector("button.generate-icon-button") ||
          (cur.querySelector("button.add-menu-trigger") && cur.querySelector("button.settings-trigger-button"))) {
        return cur;
      }
    }
    return ed?.closest("form") || ed?.parentElement || null;
  },

  generateButton() {
    const btn = [...document.querySelectorAll('button.generate-icon-button, button[type="submit"][aria-label*="tạo" i], button[type="submit"][aria-label*="generate" i], button[type="submit"][aria-label*="create" i]')]
      .find((el) => this.visible(el));
    if (!btn) return null;
    const disabled = btn.disabled ||
      btn.getAttribute("aria-disabled") === "true" ||
      btn.classList.contains("mat-mdc-button-disabled");
    return disabled ? null : btn;
  },

  settingsButton() {
    return [...document.querySelectorAll("button.settings-trigger-button")]
      .find((el) => this.visible(el)) || null;
  },

  overlayContainer() {
    return document.querySelector(".cdk-overlay-container");
  },

  async closeOverlays() {
    for (let i = 0; i < 4; i++) {
      const ov = this.overlayContainer();
      const hasOpen = ov && [...ov.children].some((child) =>
        child.classList.contains("cdk-overlay-backdrop") ||
        child.querySelector('[role="menu"], [role="listbox"], [role="dialog"], mat-button-toggle, .mat-mdc-menu-panel'));
      if (!hasOpen) return;
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
      const backdrop = ov.querySelector(".cdk-overlay-backdrop");
      if (backdrop) backdrop.click();
      await this.sleep(100);
    }
  },

  findOverlayControl(regex, selector = 'button, [role="radio"], [role="menuitem"], [role="option"], [role="tab"]') {
    const ov = this.overlayContainer();
    if (!ov) return null;
    return [...ov.querySelectorAll(selector)].find((el) => {
      if (!this.visible(el)) return false;
      const label = this.norm(el.getAttribute("aria-label") || "");
      const text = this.norm(el.innerText || el.textContent || "");
      const stripped = this.stripEmoji(text);
      return regex.test(text) || regex.test(stripped) || (label && regex.test(label));
    }) || null;
  },

  isRadioChecked(el) {
    if (!el) return false;
    if (el.getAttribute("aria-checked") === "true") return true;
    const toggle = el.closest("mat-button-toggle");
    return Boolean(toggle && toggle.classList.contains("mat-button-toggle-checked"));
  },

  async ensureSettings(job, deadline) {
    // New Flow UI docks the Flow Agent sidebar on load and collapses settings-trigger-button to 0x0 until closed.
    if (!this.settingsButton()) {
      const closePanel = [...document.querySelectorAll("button")].find((el) =>
        this.visible(el) &&
        (/right_panel_close/i.test(el.innerText || "") || /^(?:đóng|close)$/i.test(this.norm(el.getAttribute("aria-label") || "")))
      );
      if (closePanel) {
        closePanel.click();
        await this.sleep(500);
      }
    }

    // Ensure Flow Agent toggle is OFF so generation outputs standard image tiles directly.
    const agentSwitch = [...document.querySelectorAll('button.switch[aria-label*="Tác nhân Flow" i], button.switch[aria-label*="Flow Agent" i]')]
      .find((el) => this.visible(el));
    if (agentSwitch && agentSwitch.getAttribute("aria-pressed") === "true") {
      agentSwitch.click();
      await this.sleep(500);
    }

    const trigger = await this.waitFor(() => this.settingsButton(), Math.min(deadline, Date.now() + 20000));
    if (!trigger) throw new Error("Google Flow: không thấy nút Cài đặt (settings-trigger-button)");

    await this.closeOverlays();
    trigger.click();

    const imageToggle = await this.waitFor(
      () => this.findOverlayControl(/\b(Hình ảnh|Images?)\b/i, 'button[role="radio"], mat-button-toggle button'),
      Math.min(deadline, Date.now() + 6000),
      FLOW_PACE.overlayPoll
    );
    if (!imageToggle) {
      await this.closeOverlays();
      throw new Error("Google Flow: không thấy tùy chọn chế độ Hình ảnh trong Cài đặt");
    }
    if (!this.isRadioChecked(imageToggle)) {
      imageToggle.click();
      if (!await this.waitFor(() => this.isRadioChecked(this.findOverlayControl(/\b(Hình ảnh|Images?)\b/i, 'button[role="radio"], mat-button-toggle button')), Math.min(deadline, Date.now() + 5000), FLOW_PACE.overlayPoll)) {
        await this.closeOverlays();
        throw new Error("Google Flow: không chuyển được sang chế độ Hình ảnh");
      }
      await this.sleep(FLOW_PACE.overlaySettle);
    }

    const x1Toggle = await this.waitFor(
      () => this.findOverlayControl(/^x1$/i, 'button[role="radio"], mat-button-toggle button'),
      Math.min(deadline, Date.now() + 5000),
      FLOW_PACE.overlayPoll
    );
    if (!x1Toggle) {
      await this.closeOverlays();
      throw new Error("Google Flow: không thấy tùy chọn số lượng x1 trong Cài đặt");
    }
    if (!this.isRadioChecked(x1Toggle)) {
      x1Toggle.click();
      if (!await this.waitFor(() => this.isRadioChecked(this.findOverlayControl(/^x1$/i, 'button[role="radio"], mat-button-toggle button')), Math.min(deadline, Date.now() + 5000), FLOW_PACE.overlayPoll)) {
        await this.closeOverlays();
        throw new Error("Google Flow: không chọn được số lượng x1");
      }
      await this.sleep(FLOW_PACE.overlaySettle);
    }

    const wantModel = this.norm(job.model || "");
    if (wantModel && !/^(default|auto)$/i.test(wantModel)) {
      const modelBtn = this.findOverlayControl(/Chọn nhóm mô hình|model/i, "button") ||
        this.overlayContainer()?.querySelector('button[aria-label*="mô hình" i], button[aria-label*="model" i]');
      if (!modelBtn) {
        await this.closeOverlays();
        throw new Error("Google Flow: không thấy nút chọn mô hình");
      }
      const cleanWant = this.stripEmoji(wantModel).toLowerCase();
      const currentModel = this.stripEmoji((modelBtn.innerText || modelBtn.textContent || "").replace(/arrow_drop_down/gi, "")).toLowerCase();
      if (currentModel !== cleanWant) {
        modelBtn.click();
        const menuSelectors = '.cdk-overlay-container [role="menu"] [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-panel [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-panel button, .cdk-overlay-container [role="listbox"] [role="option"]';
        const match = await this.waitFor(() => {
          const candidates = [...document.querySelectorAll(menuSelectors)]
            .filter((el) => this.visible(el) && !el.closest("mat-button-toggle") && el !== modelBtn);
          return candidates.find((el) => {
            const text = this.stripEmoji(el.innerText || el.textContent || "").toLowerCase();
            return text === cleanWant || text.includes(cleanWant);
          }) || null;
        }, Math.min(deadline, Date.now() + 4000), FLOW_PACE.overlayPoll);
        if (!match) {
          const candidates = [...document.querySelectorAll(menuSelectors)]
            .filter((el) => this.visible(el) && !el.closest("mat-button-toggle") && el !== modelBtn);
          const available = candidates
            .map((el) => this.stripEmoji(el.innerText || el.textContent || ""))
            .filter(Boolean)
            .slice(0, 12);
          await this.closeOverlays();
          throw new Error(`Google Flow: không thấy model '${wantModel}' (${available.join(", ")})`);
        }
        match.click();
        await this.sleep(FLOW_PACE.overlaySettle);
      }
    }

    const wantRatio = this.norm(job.aspect_ratio || job.meta?.aspect_ratio || "");
    if (wantRatio) {
      const ratioBtn = this.overlayContainer()?.querySelector("button.aspect-ratio-menu-trigger");
      if (ratioBtn) {
        const currentLabel = this.norm(ratioBtn.getAttribute("aria-label") || ratioBtn.innerText || "");
        if (!currentLabel.includes(wantRatio)) {
          ratioBtn.click();
          const escaped = wantRatio.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const ratioMenuSelectors = '.cdk-overlay-container [role="menu"] [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-panel [role="menuitem"], .cdk-overlay-container .mat-mdc-menu-panel button, .cdk-overlay-container [role="listbox"] [role="option"]';
          const opt = await this.waitFor(() => {
            const ratioCandidates = [...document.querySelectorAll(ratioMenuSelectors)]
              .filter((el) => this.visible(el) && el !== ratioBtn && !el.closest("mat-button-toggle"));
            return ratioCandidates.find((el) => new RegExp(`^${escaped}(?:\\s|$)`).test(this.norm(el.innerText || el.textContent || ""))) || null;
          }, Math.min(deadline, Date.now() + 4000), FLOW_PACE.overlayPoll);
          if (!opt) {
            await this.closeOverlays();
            throw new Error(`Google Flow: không hỗ trợ tỷ lệ khung hình '${wantRatio}'`);
          }
          opt.click();
          await this.sleep(FLOW_PACE.overlaySettle);
        }
      }
    }

    await this.closeOverlays();
    const summary = this.norm(this.settingsButton()?.innerText || this.settingsButton()?.textContent || "");
    if (/\bx[234]\b/i.test(summary)) {
      throw new Error(`Google Flow: cài đặt số lượng ảnh vẫn là (${summary}), chưa về x1`);
    }
  },

  b64ToBytes(base64) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  },

  async sha256Hex12(bytes) {
    if (typeof crypto !== "undefined" && crypto?.subtle?.digest) {
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      return [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < bytes.length; i++) {
      h1 = Math.imul(h1 ^ bytes[i], 0x01000193);
      h2 = Math.imul(h2 ^ (bytes[i] + i), 0x85ebca6b);
    }
    return (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(4, "0").slice(0, 4);
  },

  mimeToExt(mime = "image/png", name = "") {
    const m = String(mime || "").toLowerCase();
    if (m.includes("webp")) return "webp";
    if (m.includes("jpeg") || m.includes("jpg")) return "jpg";
    if (m.includes("png")) return "png";
    const ext = String(name || "").split(".").pop()?.toLowerCase();
    return ["png", "jpg", "jpeg", "webp"].includes(ext) ? (ext === "jpeg" ? "jpg" : ext) : "png";
  },

  b64ToFile(img, index) {
    const bytes = this.b64ToBytes(img.base64);
    return new File([bytes], img.name || `ref${index + 1}.png`, { type: img.mime || "image/png" });
  },

  composerAttachmentCount() {
    const root = this.composerRoot();
    if (!root) return 0;
    const previews = [...root.querySelectorAll("img")].filter((img) => {
      if (img.closest("button.settings-trigger-button")) return false;
      if (img.closest('[aria-busy="true"]')) return false;
      const src = img.currentSrc || img.src || "";
      const rect = img.getBoundingClientRect();
      return /^(blob:|data:image\/|https:\/\/flow\.google\.com\/asb\/)/i.test(src) &&
        Math.max(rect.width, rect.height, img.naturalWidth || 0) >= 20;
    });
    const removeButtons = [...root.querySelectorAll("button[aria-label]")].filter((btn) =>
      this.visible(btn) && /^(remove|delete|clear|xóa|xoá|gỡ|bỏ)\b/i.test(this.norm(btn.getAttribute("aria-label"))));
    return Math.max(previews.length, removeButtons.length);
  },

  findFileInput() {
    const ov = this.overlayContainer();
    const inOv = ov ? [...ov.querySelectorAll('input[type="file"]')].filter((inp) => /image|png|jpg/i.test(inp.accept || "")) : [];
    if (inOv.length) return inOv.at(-1);
    const all = [...document.querySelectorAll('input[type="file"]')].filter((inp) => /image|png|jpg/i.test(inp.accept || ""));
    return all.length ? all.at(-1) : null;
  },

  setSearchInput(input, value) {
    if (!input) return;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
    if (setter) setter.call(input, value);
    else input.value = value;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  },

  asbPath(src = "") {
    const s = String(src || "").trim();
    if (!s) return "";
    try {
      const u = new URL(s, location?.origin || "https://flow.google.com");
      return u.pathname.replace(/=[^/]+$/, "");
    } catch {
      return s.split("?")[0].replace(/=[^/]+$/, "");
    }
  },

  refMapKey() {
    const pid = this.projectIdFromUrl?.() || "global";
    return `todflow_refmap_${pid}`;
  },

  loadRefMap() {
    try {
      const raw = typeof localStorage !== "undefined" ? localStorage.getItem(this.refMapKey()) : null;
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  },

  saveRefMap(map) {
    try {
      if (typeof localStorage === "undefined") return;
      const entries = Object.entries(map || {});
      const trimmed = entries.length > 200 ? Object.fromEntries(entries.slice(-200)) : map;
      localStorage.setItem(this.refMapKey(), JSON.stringify(trimmed));
    } catch {
      // ignore storage quota / sandbox errors
    }
  },

  findMatchingAssetInOverlay(tag, src = "") {
    const ov = this.overlayContainer();
    if (!ov) return null;
    const items = [...ov.querySelectorAll("button.asset-item")].filter((el) => this.visible(el));
    const ready = (item) => {
      if (item.querySelector('mat-spinner, [role="progressbar"], [class*="loading"], [class*="uploading"]')) return false;
      const title = this.norm(item.querySelector(".asset-text, .asset-title")?.textContent || item.innerText || "");
      return !/^(Đang tải lên|Uploading)\b/i.test(title);
    };
    if (src) {
      const targetPath = this.asbPath(src);
      const bySrc = items.find((item) => {
        if (!ready(item)) return false;
        const s = item.querySelector("img")?.currentSrc || item.querySelector("img")?.src || "";
        return s === src || (targetPath && this.asbPath(s) === targetPath);
      });
      if (bySrc) return bySrc;
    }
    const lowerTag = String(tag || "").toLowerCase();
    if (lowerTag) {
      return items.find((item) => {
        if (!ready(item)) return false;
        const title = this.norm(item.querySelector(".asset-text, .asset-title")?.textContent || item.innerText || "").toLowerCase();
        return title.includes(lowerTag);
      }) || null;
    }
    return null;
  },

  async openAddMenuAndSearch(deadline, query = "") {
    const ov = this.overlayContainer();
    const hasDrawerEls = (root) => Boolean(
      root && (
        root.querySelector("button.asset-item, input.search-input, button.sidebar-upload-btn") ||
        root.querySelectorAll?.("button.asset-item").length ||
        root.querySelectorAll?.("input.search-input").length ||
        root.querySelectorAll?.("button.sidebar-upload-btn").length
      )
    );
    const drawerOpen = hasDrawerEls(ov);
    if (!drawerOpen) {
      const addBtn = [...document.querySelectorAll("button.add-menu-trigger")].find((el) => this.visible(el));
      if (!addBtn) return null;
      addBtn.click();
      await this.waitFor(() => {
        const curOv = this.overlayContainer();
        if (!curOv) return null;
        return (hasDrawerEls(curOv) || curOv.children?.length > 0) ? curOv : null;
      }, Math.min(deadline, Date.now() + 4000), 100);
    }
    const curOv = this.overlayContainer();
    if (!curOv) return null;
    if (!query) {
      await this.waitFor(() => {
        const ovNow = this.overlayContainer();
        if (!ovNow) return null;
        return [...ovNow.querySelectorAll("button.asset-item img")].some((img) => Boolean(img.currentSrc || img.src)) ? ovNow : null;
      }, Math.min(deadline, Date.now() + 2000), 120);
    }
    const search = curOv.querySelector("input.search-input");
    if (search && search.value !== query) {
      this.setSearchInput(search, query);
      await this.sleep(query ? 450 : 250);
    }
    return curOv;
  },

  async attachImages(images, deadline, send = null, jobId = null) {
    if (!images?.length) return 0;

    // Build deterministic content-addressed tags (todref_<sha256_12>) so uploaded refs can be reused across runs.
    const rawRecords = [];
    const seenTags = new Set();
    for (let idx = 0; idx < images.length; idx++) {
      const im = images[idx];
      const bytes = this.b64ToBytes(im.base64);
      const hash12 = await this.sha256Hex12(bytes);
      const tag = `todref_${hash12}`;
      if (seenTags.has(tag)) continue;
      seenTags.add(tag);
      const ext = this.mimeToExt(im.mime, im.name);
      const fileName = `${tag}.${ext}`;
      rawRecords.push({
        idx,
        tag,
        fileName,
        mime: im.mime || "image/png",
        bytes,
        file: new File([bytes], fileName, { type: im.mime || "image/png" }),
        src: "",
        reused: false,
      });
    }

    const before = this.composerAttachmentCount();
    await this.closeOverlays();

    // 1) Probe Flow's project library via the + drawer (& search-input) to reuse already-uploaded refs.
    const curOv = await this.openAddMenuAndSearch(deadline, "");
    if (!curOv) throw new Error("Google Flow: không thấy nút thêm ảnh tham chiếu (add-menu-trigger)");

    const hasSearch = Boolean(curOv.querySelector("input.search-input"));
    const refMap = this.loadRefMap();
    const missing = [];
    for (const rec of rawRecords) {
      const savedPath = refMap[rec.tag] || "";
      let match = this.findMatchingAssetInOverlay(rec.tag, savedPath);
      if (!match && hasSearch) {
        await this.openAddMenuAndSearch(deadline, rec.tag);
        match = await this.waitFor(() => this.findMatchingAssetInOverlay(rec.tag, savedPath), Math.min(deadline, Date.now() + 900), 150);
      }
      if (match) {
        rec.reused = true;
        rec.src = match.querySelector("img")?.currentSrc || match.querySelector("img")?.src || savedPath;
        rec.path = this.asbPath(rec.src) || savedPath;
      } else {
        missing.push(rec);
      }
    }
    if (hasSearch) await this.openAddMenuAndSearch(deadline, "");

    // 2) Upload ONLY references not yet present in this Flow project library.
    if (missing.length > 0) {
      let fileInput = await this.waitFor(() => this.findFileInput(), Math.min(deadline, Date.now() + 500), 100);
      if (!fileInput && typeof send === "function" && jobId) {
        const uploadBtnReady = await this.waitFor(() => {
          const ov = this.overlayContainer();
          return ov && [...ov.querySelectorAll("button.sidebar-upload-btn, button")].find((el) =>
            this.visible(el) && (el.classList.contains("sidebar-upload-btn") || /Tải nội dung nghe nhìn lên|Upload media/i.test(this.norm(el.innerText || el.textContent || ""))));
        }, Math.min(deadline, Date.now() + 4000), 100);
        if (uploadBtnReady) {
          const openRes = await send("imagegen-flow-open-upload", { job_id: jobId });
          if (openRes && openRes.ok === false) {
            await this.closeOverlays();
            throw new Error("Google Flow: không kích hoạt được nút tải ảnh tham chiếu (" + (openRes.error || "upload") + ")");
          }
        }
        fileInput = await this.waitFor(() => this.findFileInput(), Math.min(deadline, Date.now() + 6000), 150);
      }
      if (!fileInput) {
        await this.closeOverlays();
        throw new Error("Google Flow: không thấy input[type=file] để tải ảnh tham chiếu");
      }

      const assetItemsBefore = new Set(this.overlayContainer()?.querySelectorAll("button.asset-item") || []);
      const assetSrcsBefore = new Set(
        [...(this.overlayContainer()?.querySelectorAll("button.asset-item img") || [])]
          .map((img) => img.currentSrc || img.src)
          .filter(Boolean)
      );

      if (!fileInput.multiple && missing.length > 1) {
        for (const rec of missing) {
          const dtOne = new DataTransfer();
          dtOne.items.add(rec.file);
          fileInput.files = dtOne.files;
          fileInput.dispatchEvent(new Event("change", { bubbles: true }));
          await this.sleep(500);
        }
      } else {
        const dtAll = new DataTransfer();
        missing.forEach((rec) => dtAll.items.add(rec.file));
        fileInput.files = dtAll.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      }

      const uploadedOk = await this.waitFor(() => {
        if (this.composerAttachmentCount() >= before + rawRecords.length) return { mode: "composer" };
        const byTag = missing.every((rec) => Boolean(this.findMatchingAssetInOverlay(rec.tag)));
        if (byTag) return { mode: "tags" };
        const ov = this.overlayContainer();
        if (!ov) return null;
        const items = [...ov.querySelectorAll("button.asset-item")].filter((el) => this.visible(el));
        const newItems = items.filter((item) => {
          if (item.querySelector('mat-spinner, [role="progressbar"], [class*="loading"], [class*="uploading"]')) return false;
          const title = this.norm(item.querySelector(".asset-text, .asset-title")?.textContent || item.innerText || "");
          if (/^(Đang tải lên|Uploading)\b/i.test(title)) return false;
          const img = item.querySelector("img");
          if (img) {
            if (img.complete === false) return false;
            const src = img.currentSrc || img.src;
            return Boolean(src && !assetSrcsBefore.has(src));
          }
          return !assetItemsBefore.has(item);
        });
        if (newItems.length >= missing.length) return { mode: "newItems", items: newItems.slice(0, missing.length) };
        return null;
      }, Math.min(deadline, Date.now() + FLOW_PACE.uploadTimeoutMs), 250);

      if (!uploadedOk) {
        await this.closeOverlays();
        throw new Error("Google Flow: hết thời gian xác nhận tải ảnh tham chiếu");
      }

      if (uploadedOk.mode === "tags") {
        for (const rec of missing) {
          const m = this.findMatchingAssetInOverlay(rec.tag);
          rec.el = m || null;
          rec.src = m?.querySelector("img")?.currentSrc || m?.querySelector("img")?.src || "";
          rec.path = this.asbPath(rec.src);
          if (rec.path) refMap[rec.tag] = rec.path;
        }
      } else if (uploadedOk.mode === "newItems") {
        missing.forEach((rec, i) => {
          const m = uploadedOk.items[i];
          rec.el = m || null;
          rec.src = m?.querySelector("img")?.currentSrc || m?.querySelector("img")?.src || "";
          rec.path = this.asbPath(rec.src);
          if (rec.path) refMap[rec.tag] = rec.path;
        });
      }
      this.saveRefMap(refMap);
    }

    // 3) Attach all needed assets (reused + newly uploaded) one by one into the prompt composer.
    if (this.composerAttachmentCount() < before + rawRecords.length) {
      for (const rec of rawRecords) {
        let el = this.findMatchingAssetInOverlay(rec.tag, rec.src) ||
          (rec.el && rec.el.isConnected !== false && this.visible(rec.el) ? rec.el : null);
        if (!el) {
          const reopened = await this.openAddMenuAndSearch(deadline, "");
          el = this.findMatchingAssetInOverlay(rec.tag, rec.src);
          if (!el && reopened?.querySelector("input.search-input")) {
            await this.openAddMenuAndSearch(deadline, rec.tag);
            el = await this.waitFor(() => this.findMatchingAssetInOverlay(rec.tag, rec.src), Math.min(deadline, Date.now() + 2500), 150);
          }
        }
        if (!el) continue;
        const countBeforeItem = this.composerAttachmentCount();
        el.click();
        const autoAttached = await this.waitFor(() => this.composerAttachmentCount() > countBeforeItem, Math.min(deadline, Date.now() + 1200), 120);
        if (!autoAttached) {
          const addToPrompt = await this.waitFor(() => {
            const btn = this.findOverlayControl(/Thêm vào câu lệnh|Add to prompt/i, "button");
            return btn && !btn.disabled ? btn : null;
          }, Math.min(deadline, Date.now() + 3000), 120);
          if (addToPrompt) {
            addToPrompt.click();
            await this.waitFor(() => this.composerAttachmentCount() > countBeforeItem, Math.min(deadline, Date.now() + 4000), 120);
          }
        }
      }
    }
    await this.closeOverlays();

    if (!await this.waitFor(() => this.composerAttachmentCount() >= before + rawRecords.length, Math.min(deadline, Date.now() + 12000), 150)) {
      throw new Error(`Google Flow: không xác nhận được đủ ${rawRecords.length} ảnh tham chiếu trong ô câu lệnh`);
    }
    this._lastAttachStats = {
      attached: rawRecords.length,
      reused: rawRecords.filter((r) => r.reused).length,
      uploaded: missing.length,
      paths: rawRecords.map((r) => r.path || this.asbPath(r.src)).filter(Boolean),
    };
    return rawRecords.length;
  },

  async setPrompt(prompt) {
    const want = this.norm(prompt);
    if (!want) throw new Error("Google Flow: prompt rỗng");
    const ed = this.editor();
    if (!ed) throw new Error("Google Flow: không thấy ô nhập câu lệnh");
    ed.focus();
    await this.sleep(150);

    const readText = () => this.norm(ed.innerText || ed.textContent || "");
    if (readText()) {
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
      await this.sleep(150);
    }

    document.execCommand("insertText", false, String(prompt));
    await this.sleep(FLOW_PACE.typing);

    if (readText() !== want) {
      const dt = new DataTransfer();
      dt.setData("text/plain", String(prompt));
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      await this.sleep(FLOW_PACE.typing);
    }
    if (readText() !== want) {
      ed.textContent = String(prompt);
      ed.dispatchEvent(new InputEvent("input", { bubbles: true, data: String(prompt), inputType: "insertText" }));
      await this.sleep(FLOW_PACE.typing);
    }
    if (readText() !== want) {
      throw new Error("Google Flow: không nhập đủ prompt vào ô ProseMirror");
    }
  },

  normalizeImageKey(src) {
    try {
      const url = new URL(src, location.origin);
      if (url.pathname.startsWith("/asb/")) {
        return url.origin + url.pathname.split("=")[0];
      }
      return url.href;
    } catch {
      return String(src || "");
    }
  },

  gridImages() {
    const found = new Map();
    const imgs = document.querySelectorAll("flow-grid-tile-container flow-image-tile img, flow-tile-container flow-image-tile img");
    for (const img of imgs) {
      if (img.closest("flow-collection-tile, flow-add-menu-asset-item, .preview")) continue;
      const src = img.currentSrc || img.src || "";
      if (!src) continue;
      const key = this.normalizeImageKey(src);
      const width = img.naturalWidth || 0;
      const height = img.naturalHeight || 0;
      const ready = img.complete && Math.min(width, height) >= 256;
      const prev = found.get(key);
      if (!prev || width * height > prev.width * prev.height) {
        found.set(key, { key, src, width, height, ready, el: img });
      }
    }
    return [...found.values()];
  },

  pageProblem() {
    const selectors = '[role="alert"], .mat-mdc-snack-bar-container, .mdc-snackbar__label, [class*="error-banner"], [class*="error-message"]';
    for (const node of document.querySelectorAll(selectors)) {
      if (!this.visible(node)) continue;
      const text = this.norm(node.innerText || node.textContent || "");
      if (!text) continue;
      if (/(quota|credit|limit|rate|too many|hết lượt|hạn mức|không thể tạo|không đủ|violate|policy|blocked|từ chối|sign in|đăng nhập)/i.test(text)) {
        return text.slice(0, 260);
      }
    }
    return null;
  },

  isGeneratingBusy(beforeSrcs) {
    const tiles = [...document.querySelectorAll("flow-grid-tile-container")];
    for (const tile of tiles) {
      if (tile.querySelector("flow-collection-tile") && !tile.querySelector("flow-image-tile")) continue;
      const hasBusy = tile.querySelector('[role="progressbar"], mat-spinner, mat-progress-bar, [aria-busy="true"], [class*="loading"], [class*="generating"], [class*="shimmer"]');
      if (!hasBusy) continue;
      const imgs = [...tile.querySelectorAll("flow-image-tile img")];
      const isOld = imgs.length > 0 && imgs.every((img) => beforeSrcs.has(this.normalizeImageKey(img.currentSrc || img.src || "")));
      if (!isOld) return true;
    }
    return false;
  },

  async cleanDownloadedBlob(blob) {
    if (typeof FlowWatermarkRevert === "undefined" || !blob) {
      return { blob, applied: false, meta: null };
    }
    try {
      return await FlowWatermarkRevert.removeFromBlob(blob);
    } catch {
      return { blob, applied: false, meta: null };
    }
  },

  async blobFromBase64(base64, mime = "image/png") {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  },

  async blobToBase64(blob) {
    return await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  },

  async download(jobId, image, send) {
    const url = new URL(image.src, location.origin);
    if (!["https:", "blob:", "data:"].includes(url.protocol)) {
      throw new Error("Google Flow: URL ảnh kết quả không hợp lệ");
    }
    let blob = null;
    if (url.origin === location.origin || url.protocol === "blob:" || url.protocol === "data:") {
      const response = await fetch(url.href, {
        credentials: url.origin === location.origin ? "include" : "omit",
        signal: AbortSignal.timeout(FLOW_PACE.downloadTimeoutMs),
      }).catch(() => null);
      if (response?.ok) {
        const candidate = await response.blob().catch(() => null);
        if (candidate?.type.startsWith("image/") && candidate.size > 0) blob = candidate;
      }
    }
    if (!blob) {
      if (url.protocol !== "https:") throw new Error("Google Flow: không đọc được dữ liệu ảnh kết quả");
      const fetched = await send("imagegen-fetch-image", { job_id: jobId, url: url.href });
      if (!fetched?.ok) throw new Error("Google Flow: không tải được ảnh kết quả (" + (fetched?.error || "extension") + ")");
      blob = await this.blobFromBase64(fetched.base64, fetched.mime || "image/png");
    }
    if (blob.size > 30 * 1024 * 1024) throw new Error("Google Flow: ảnh kết quả vượt giới hạn 30MB");
    const cleaned = await this.cleanDownloadedBlob(blob);
    const finalBlob = cleaned.blob || blob;
    const base64 = await this.blobToBase64(finalBlob);
    return {
      base64,
      mime: finalBlob.type || blob.type,
      width: image.width,
      height: image.height,
      watermark_removed: Boolean(cleaned.applied),
    };
  },

  snapshot() {
    try {
      const btn = this.settingsButton();
      const gen = document.querySelector("button.generate-icon-button");
      return {
        url: location.href,
        ready: document.readyState,
        visibility: document.visibilityState,
        editor: Boolean(this.editor()),
        settings: btn ? this.norm(btn.innerText || btn.textContent || "") : null,
        generateEnabled: Boolean(this.generateButton()),
        generateFound: Boolean(gen),
        tiles: document.querySelectorAll("flow-grid-tile-container").length,
        gridImages: this.gridImages().length,
        attachments: this.composerAttachmentCount(),
      };
    } catch (error) {
      return { error: String(error) };
    }
  },

  traceReport(send, level, message, detail) {
    try {
      void send("imagegen-trace", { trace: { level, message, detail } }).catch(() => null);
    } catch {
      /* tracing must never break the job */
    }
  },

  async run(job, send) {
    const started = Date.now();
    const deadline = started + Math.max(60, Math.min(job.timeout_s || 300, 560)) * 1000;
    const report = (stage, details) => send("imagegen-progress", { job_id: job.job_id, data: { stage, ...details } });
    const trace = (level, message, detail) => this.traceReport(send, level, message, detail);

    if (job.collect_only) {
      throw new Error("Google Flow: không hỗ trợ collect_only trên dự án dùng chung");
    }

    await report("loading");
    const readyEditor = await this.waitFor(() => {
      if (this.isAuthRedirect()) {
        const err = new Error("Google Flow: chưa đăng nhập tài khoản Google trong Chrome");
        err.fatal = true;
        throw err;
      }
      return this.projectIdFromUrl() && this.editor();
    }, Math.min(deadline, Date.now() + 45000));

    if (!readyEditor) {
      trace("error", "flow workspace not ready", { snapshot: this.snapshot() });
      throw new Error("Google Flow: không mở được dự án hoặc không thấy ô nhập câu lệnh (kiểm tra đăng nhập Google)");
    }

    await report("selecting_image_mode");
    await this.ensureSettings(job, deadline);
    trace("info", "flow settings ready", { settings: this.norm(this.settingsButton()?.innerText || ""), model: job.model || null });

    const refs = job.images || [];
    let uploadMs = 0;
    if (refs.length) {
      const uploadStarted = Date.now();
      await report("uploading");
      const uploadHeartbeat = setInterval(() => {
        void report("uploading");
      }, FLOW_PACE.heartbeatMs);
      try {
        await this.attachImages(refs, deadline, send, job.job_id);
      } finally {
        clearInterval(uploadHeartbeat);
      }
      uploadMs = Date.now() - uploadStarted;
      trace("info", "flow references attached", {
        refs: refs.length,
        upload_ms: uploadMs,
        ...(this._lastAttachStats || {}),
      });
    }

    await this.setPrompt(job.prompt);
    const submit = await this.waitFor(() => this.generateButton(), Math.min(deadline, Date.now() + 20000), 150);
    if (!submit) {
      trace("error", "generate button disabled", { snapshot: this.snapshot() });
      throw new Error("Google Flow: nút Bắt đầu tạo chưa bật sau khi nhập prompt");
    }

    if (this._lastAttachStats?.uploaded > 0) {
      await this.sleep(800);
    }
    const beforeSrcs = new Set(this.gridImages().map((img) => img.key));
    const attachedPaths = new Set(this._lastAttachStats?.paths || []);
    const sending = await report("sending");
    if (!sending?.ok || sending.body?.status !== "running" || !submit.isConnected) {
      throw new Error("Google Flow: chưa xác nhận được job trước khi gửi");
    }
    if (refs.length && this.composerAttachmentCount() < refs.length) {
      throw new Error("Google Flow: thiếu ảnh tham chiếu trước khi gửi");
    }

    submit.scrollIntoView?.({ block: "center", inline: "center" });
    const submitRect = submit.getBoundingClientRect?.();
    let clicked = false;
    if (submitRect && submitRect.width > 0 && submitRect.height > 0 && typeof send === "function") {
      const clickRes = await send("imagegen-trusted-click", {
        job_id: job.job_id,
        x: submitRect.left + submitRect.width / 2,
        y: submitRect.top + submitRect.height / 2,
      });
      if (clickRes && clickRes.ok === false) {
        throw new Error("Google Flow: không gửi được click tin cậy (" + (clickRes.error || "unknown") + ")");
      }
      clicked = Boolean(clickRes?.ok);
    }
    if (!clicked) {
      submit.click();
    }
    trace("info", "flow generation submitted", { beforeImages: beforeSrcs.size, refs: refs.length });

    const convMeta = { conversation_url: location.href };
    await report("generating", convMeta);

    let previousKey = "";
    let stableSince = 0;
    const busyTiles = new Set();
    const busyRects = [];
    const heartbeat = setInterval(() => {
      void report("generating", convMeta);
    }, FLOW_PACE.heartbeatMs);

    try {
      const resultImages = await this.waitFor(() => {
        if (!this.projectIdFromUrl()) {
          const err = new Error("Google Flow: trang đã rời khỏi dự án");
          err.fatal = true;
          throw err;
        }
        for (const tile of document.querySelectorAll("flow-grid-tile-container")) {
          if (tile.querySelector("flow-collection-tile") && !tile.querySelector("flow-image-tile")) continue;
          if (tile.querySelector('[role="progressbar"], mat-spinner, mat-progress-bar, [aria-busy="true"], [class*="loading"], [class*="generating"], [class*="shimmer"]')) {
            if (!busyTiles.has(tile)) {
              busyTiles.add(tile);
              const r = tile.getBoundingClientRect?.();
              if (r && (r.width > 0 || r.height > 0)) busyRects.push({ top: r.top, left: r.left });
            }
          }
        }
        const problem = this.pageProblem();
        let fresh = this.gridImages().filter((img) => img.ready && !beforeSrcs.has(img.key) && !attachedPaths.has(this.asbPath(img.src)));
        if (fresh.length > 1 && busyTiles.size > 0) {
          const fromBusy = fresh.filter((img) => busyTiles.has(img.el?.closest?.("flow-grid-tile-container")));
          if (fromBusy.length === 1) {
            fresh = fromBusy;
          } else if (busyRects.length > 0) {
            const scored = fresh.map((img) => {
              const r = img.el?.getBoundingClientRect?.();
              const dist = r
                ? Math.min(...busyRects.map((b) => Math.hypot(r.top - b.top, r.left - b.left)))
                : Number.MAX_SAFE_INTEGER;
              return { img, dist };
            }).sort((a, b) => a.dist - b.dist);
            if (scored.length > 0 && scored[0].dist < 160) {
              fresh = [scored[0].img];
            }
          }
        }
        if (fresh.length > 1 && !/\bx[234]\b/i.test(this.norm(this.settingsButton()?.innerText || ""))) {
          fresh = [fresh[0]];
        }
        const busy = this.isGeneratingBusy(beforeSrcs);
        if (problem && !fresh.length && !busy) {
          const err = new Error("Google Flow: " + problem);
          err.fatal = true;
          throw err;
        }
        if (busy || !fresh.length) {
          previousKey = "";
          return null;
        }
        const key = fresh.map((img) => img.src).sort().join("|");
        if (key !== previousKey) {
          previousKey = key;
          stableSince = Date.now();
        }
        return Date.now() - stableSince >= FLOW_PACE.resultStableMs ? fresh : null;
      }, deadline, FLOW_PACE.resultPoll);

      if (!resultImages) {
        trace("error", "flow generation timeout", { snapshot: this.snapshot() });
        throw new Error("Google Flow: hết thời gian chờ ảnh kết quả");
      }
      if (resultImages.length !== 1) {
        trace("error", "flow returned unexpected image count", { count: resultImages.length, urls: resultImages.map((i) => i.src) });
        throw new Error(`Google Flow: cần đúng một ảnh kết quả (nhận được ${resultImages.length})`);
      }

      const genMs = Date.now() - started;
      const downloadStarted = Date.now();
      await report("downloading", convMeta);
      const downloadHeartbeat = setInterval(() => {
        void report("downloading", convMeta);
      }, FLOW_PACE.heartbeatMs);
      let downloaded;
      try {
        downloaded = await this.download(job.job_id, resultImages[0], send);
      } finally {
        clearInterval(downloadHeartbeat);
      }
      const downloadMs = Date.now() - downloadStarted;
      trace("info", "flow image downloaded", {
        width: downloaded.width,
        height: downloaded.height,
        watermark_removed: Boolean(downloaded.watermark_removed),
        upload_ms: uploadMs,
        generate_ms: genMs,
        download_ms: downloadMs,
        elapsed_ms: Date.now() - started,
      });
      return {
        ...convMeta,
        conv_fresh: false,
        images: [downloaded],
        ref_expected: refs.length,
        ref_uploaded: refs.length,
        elapsed_ms: Date.now() - started,
      };
    } finally {
      clearInterval(heartbeat);
    }
  },

  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send("imagegen-hello");
    if (task?.mode !== "run" || task.job?.provider !== "flow") return;
    let data;
    try {
      data = await this.run(task.job, send);
    } catch (error) {
      this.traceReport(send, "error", "flow job failed", { error: String(error.message || error), snapshot: this.snapshot() });
      data = { error: String(error.message || error) };
    }
    await send("imagegen-result", { job_id: task.job.job_id, data });
  },
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = FlowImageGen;
} else {
  const reportTrace = (level, message, detail) => {
    try {
      void chrome.runtime.sendMessage({ type: "imagegen-trace", trace: { level, message, detail } }).catch(() => null);
    } catch {
      /* ignore */
    }
  };
  window.addEventListener("error", (event) => {
    reportTrace("error", "flow content script error", { message: event.message, source: event.filename, line: event.lineno });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    reportTrace("error", "flow content script rejection", { reason: String(reason && (reason.message || reason)) });
  });
  void FlowImageGen.init();
}

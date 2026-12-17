/* Gemini web worker for the ImageGen bridge. */
// Nhịp thao tác UI (ms). Gemini phản hồi chậm hơn ChatGPT: bấm/paste quá nhanh thì giao diện
// không kịp nhận (menu chưa bung, chip chế độ chưa gắn, nút gửi chưa bật) nên job hỏng oan.
// Tăng/giảm các số này để chỉnh tốc độ thao tác; chỉ cần reload extension.
const GEMINI_PACE = {
  poll: 400,      // nhịp hỏi lại DOM khi chờ điều kiện
  menu: 700,      // chờ menu "Upload & tools" bung xong trước khi bấm "Create image"
  mode: 1000,     // chờ chip chế độ tạo ảnh gắn vào ô prompt
  focus: 400,     // chờ ô prompt nhận focus trước khi paste ảnh
  image: 1000,    // giãn cách giữa hai ảnh tham chiếu
  typing: 800,    // chờ sau khi nhập prompt (React bật lại nút gửi)
  send: 700,      // ổn định giao diện trước khi bấm gửi
  afterSend: 1000, // chờ trang chuyển sang hội thoại mới
  resultPoll: 1000, // nhịp kiểm tra ảnh kết quả
  resultStable: 3000, // ảnh phải đứng yên bao lâu mới coi là xong
};

const GeminiImageGen = {
  editor() {
    return document.querySelector('rich-textarea [contenteditable="true"][role="textbox"]');
  },

  button(root, label) {
    return [...root.querySelectorAll('button, [role^="menuitem"]')].find((element) =>
      element.getClientRects().length &&
      label.test((element.getAttribute("aria-label") || element.textContent).trim()));
  },

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  },

  async waitFor(check, deadline, interval = GEMINI_PACE.poll) {
    while (Date.now() < deadline) {
      const result = check();
      if (result) return result;
      await this.sleep(interval);
    }
    return null;
  },

  conversationId() {
    return location.pathname.match(/^\/(?:u\/\d+\/)?(?:app|image)\/([a-z0-9_-]+)\/?$/i)?.[1] || null;
  },

  isNewChatPath(pathname = location.pathname) {
    return /^\/(?:u\/\d+\/)?(?:app|image)\/?$/.test(pathname);
  },

  async selectImageMode() {
    const selected = () => this.imageModeSelected();
    const menuLabel = /^Upload & tools$|^Tải lên và công cụ$|^Tools$|^Công cụ$/i;
    const itemLabel = /^(Create images?|Tạo (hình )?ảnh)$/i;
    if (selected()) return;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (selected()) {
        await this.sleep(GEMINI_PACE.mode);
        return;
      }
      // Editor có thể hiện trước khi toolbar bấm được: chờ chính nút công cụ, không chỉ ô prompt.
      const menu = await this.waitFor(() => this.button(document, menuLabel), Date.now() + 15000);
      if (!menu) throw new Error("Gemini: không thấy menu Upload & tools");
      if (menu.getAttribute("aria-expanded") !== "true") {
        menu.click();
        await this.sleep(GEMINI_PACE.menu);
        await this.waitFor(() => {
          const current = this.button(document, menuLabel);
          return current && current.getAttribute("aria-expanded") === "true";
        }, Date.now() + 4000);
      }
      const item = await this.waitFor(() => this.button(document, itemLabel), Date.now() + 8000);
      if (!item) throw new Error("Gemini: không thấy mục Create image");
      // Menu có thể vừa render lại sau cú click mở: luôn lấy lại node mới trước khi bấm, tránh
      // bấm vào node đã bị React thay thế (cú bấm rơi vào khoảng không, chế độ không bao giờ bật).
      await this.sleep(GEMINI_PACE.menu);
      const fresh = this.button(document, itemLabel) || item;
      fresh.click();
      if (await this.waitFor(selected, Date.now() + 12000)) {
        // Chip chế độ tạo ảnh cần gắn xong vào ô prompt trước khi paste/nhập.
        await this.sleep(GEMINI_PACE.mode);
        return;
      }
      // Chưa ăn: đóng menu (nếu còn mở) rồi thử lại từ đầu.
      const open = this.button(document, menuLabel);
      if (open && open.getAttribute("aria-expanded") === "true") {
        open.click();
        await this.sleep(GEMINI_PACE.menu);
      }
    }
    throw new Error("Gemini: chưa xác nhận được chế độ tạo ảnh");
  },

  imageModeSelected() {
    // Gemini's Images composer now labels the selected chip "close Images".
    // The old "Deselect Images" label remains on earlier UI variants.
    return this.button(document, /^(?:close Images|Deselect Images|Bỏ chọn (?:Hình ảnh|Ảnh)|Đóng Hình ảnh)$/i);
  },

  attachmentCount(composer) {
    const removeButtons = [...composer.querySelectorAll("button[aria-label]")].filter((button) =>
      /^(remove|delete|xóa|xoá|gỡ)\b/i.test(button.getAttribute("aria-label")));
    const previews = [...composer.querySelectorAll("img")].filter((image) =>
      /^(blob:|data:image\/)/i.test(image.currentSrc || image.src));
    return Math.max(removeButtons.length, previews.length);
  },

  async attachImages(images, deadline) {
    for (const [index, image] of images.entries()) {
      const editor = this.editor();
      const composer = editor?.closest(".input-area, fieldset");
      if (!composer) throw new Error("Gemini: không thấy vùng đính kèm ảnh");
      const before = this.attachmentCount(composer);
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
      data.items.add(new File([bytes], image.name || `ref${index + 1}.png`, { type: image.mime || "image/png" }));
      editor.focus();
      // Chờ ô prompt nhận focus thật sự; paste ngay sau focus() thường bị nuốt.
      await this.sleep(GEMINI_PACE.focus);
      editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      if (!await this.waitFor(() => this.attachmentCount(composer) > before, Math.min(deadline, Date.now() + 15000))) {
        throw new Error(`Gemini: không xác nhận được ảnh tham chiếu ${index + 1}/${images.length}`);
      }
      if (index < images.length - 1) await this.sleep(GEMINI_PACE.image);
    }
  },

  setPrompt(editor, prompt) {
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    const selection = window.getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
    document.execCommand("insertText", false, prompt);
    const normalize = (text) => text.replace(/\s+/g, " ").trim();
    if (normalize(editor.innerText) !== normalize(prompt)) {
      throw new Error("Gemini: không nhập đủ prompt");
    }
  },

  generatedImages(response) {
    const found = new Map();
    for (const image of GeminiAdapter.findImages(response, null)) {
      if (!image.complete || Math.min(image.naturalWidth, image.naturalHeight) < 256) continue;
      const src = image.currentSrc || image.src;
      const url = new URL(src);
      const rendered = image.closest("generated-image, image-generation-result, .generated-image, [data-test-id='generated-image']");
      const googleImage = url.protocol === "https:" &&
        (url.hostname.endsWith(".googleusercontent.com") || url.hostname === "lh3.google.com");
      // Generated-image URLs can appear directly in message-content without a dedicated wrapper.
      if ((googleImage && /^\/(?:gg|rd-gg)(?:[-/]|$)/i.test(url.pathname)) ||
          (rendered && (googleImage || url.protocol === "blob:" || url.protocol === "data:"))) {
        const key = googleImage ? url.origin + url.pathname.split("=")[0] : src;
        const existing = found.get(key);
        if (!existing || image.naturalWidth * image.naturalHeight > existing.width * existing.height) {
          found.set(key, { src, width: image.naturalWidth, height: image.naturalHeight });
        }
      }
    }
    return [...found.values()];
  },

  async blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  },

  base64ToBlob(base64, mime = "image/png") {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  },

  async stripWatermarkFromBlob(blob, trace) {
    const revert = typeof GeminiWatermarkRevert !== "undefined" ? GeminiWatermarkRevert : globalThis.GeminiWatermarkRevert;
    if (!revert || typeof revert.removeFromBlob !== "function") return { blob, reverted: false };
    try {
      const res = await revert.removeFromBlob(blob);
      if (res?.applied && res.blob) {
        trace?.("info", "gemini watermark reverted", {
          source: res.source, size: res.size, x: res.x, y: res.y,
          alphaGain: res.alphaGain, score: res.score,
        });
        return { blob: res.blob, reverted: true };
      }
      return { blob, reverted: false };
    } catch (error) {
      trace?.("warn", "gemini watermark revert failed", { error: String(error?.message || error) });
      return { blob, reverted: false };
    }
  },

  async extractRenderedImageBlob(src) {
    const imgEl = [...document.querySelectorAll("model-response img, img")].find((el) =>
      (el.currentSrc || el.src) === src && el.complete && Math.min(el.naturalWidth, el.naturalHeight) >= 256);
    if (!imgEl) return null;
    const canvas = document.createElement("canvas");
    canvas.width = imgEl.naturalWidth;
    canvas.height = imgEl.naturalHeight;
    canvas.getContext("2d", { willReadFrequently: true }).drawImage(imgEl, 0, 0);
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/png"));
  },

  async download(jobId, image, send, trace) {
    let blob = null;
    if (new URL(image.src).protocol === "https:") {
      const response = await send("imagegen-fetch-gemini-image", { job_id: jobId, url: image.src });
      if (!response?.ok) throw new Error("Gemini: không tải được ảnh (" + (response?.error || "extension") + ")");
      blob = this.base64ToBlob(response.base64, response.mime || "image/png");
    } else {
      try {
        const response = await fetch(image.src, { signal: AbortSignal.timeout(25000) });
        if (response.ok) {
          const fetched = await response.blob();
          if (fetched.type.startsWith("image/")) blob = fetched;
        }
      } catch {
        // Gemini revokes blob: URLs right after decoding the <img>; extract from rendered canvas instead.
      }
      if (!blob && typeof document !== "undefined") {
        blob = await this.extractRenderedImageBlob(image.src);
      }
    }
    if (!blob || !blob.type.startsWith("image/") || blob.size > 30 * 1024 * 1024) {
      throw new Error("Gemini: ảnh kết quả không hợp lệ");
    }
    const { blob: cleanBlob } = await this.stripWatermarkFromBlob(blob, trace);
    const base64 = await this.blobToBase64(cleanBlob);
    return { base64, mime: cleanBlob.type || blob.type, width: image.width, height: image.height };
  },

  /** Best-effort DOM snapshot used when a step fails, so the bridge log explains the state. */
  snapshot() {
    const label = (node) => (node.getAttribute("aria-label") || node.textContent || "").trim();
    const visible = (node) => node.getClientRects().length > 0;
    try {
      return {
        url: location.href,
        ready: document.readyState,
        visibility: document.visibilityState,
        hasFocus: document.hasFocus(),
        active: document.activeElement ? document.activeElement.tagName : null,
        editor: Boolean(this.editor()),
        menu: Boolean(this.button(document, /^Upload & tools$|^Tải lên và công cụ$/i)),
        imageMode: Boolean(this.imageModeSelected()),
        streaming: (typeof GeminiAdapter !== "undefined" && GeminiAdapter.isStreaming) ? GeminiAdapter.isStreaming() : null,
        dialogs: document.querySelectorAll("mat-dialog-container, [role='dialog']").length,
        sendButtons: [...document.querySelectorAll("button")].filter(visible).map(label)
          .filter((text) => /^(Send|Gửi|Stop)/i.test(text)).slice(0, 8),
        buttons: [...document.querySelectorAll("button")].filter(visible).map(label).filter(Boolean).slice(0, 30),
        images: document.querySelectorAll("img").length,
        composerText: (document.querySelector("rich-textarea")?.innerText || "").slice(0, 200),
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

  /**
   * Page-side half of the fallback used when the background could not put the shield up AND the tab
   * is hidden. Chromium freezes `document.timeline` (and the frames of Gemini's <spinner> stubs, and
   * CSS animations) for hidden tabs, so the busy indicator can stick; this nudges the spinner from a
   * timer while the tab is hidden. It never touches the network or the conversation, and it stays
   * inert while the tab is visible (i.e. always, when the shield is up).
   */
  installVisibilityHelpers() {
    if (window.top !== window) return null;
    if (this.visibilityHelpers) return this.visibilityHelpers;
    let timer = null;
    const tick = () => {
      // <spinner> stubs stop at their last frame while the timeline is frozen; dropping our marker
      // field makes Gemini's own testable check advance them by one step on the next host callback.
      for (const stub of document.getElementsByTagName("spinner")) {
        try { delete stub.animationName; } catch { /* ignore */ }
      }
      // Our own spinner classes (if any) use CSS animations, which also pause while hidden.
      for (const el of document.querySelectorAll("[class*='spin'], [class*='loading']")) {
        el.style.animationPlayState = "running";
      }
    };
    const handle = {
      active: false,
      start() {
        if (this.active) return;
        this.active = true;
        timer = setInterval(tick, 250);
        tick();
      },
      stop() {
        if (!this.active) return;
        this.active = false;
        clearInterval(timer);
        timer = null;
      },
    };
    this.visibilityHelpers = handle;
    return handle;
  },

  async run(job, send) {
    const started = Date.now();
    const deadline = started + Math.max(30, Math.min(job.timeout_s || 300, 565)) * 1000;
    const report = (stage, details) => send("imagegen-progress", { job_id: job.job_id, data: { stage, ...details } });
    const trace = (level, message, detail) => this.traceReport(send, level, message, detail);
    // `imagegen-hello` tells us whether the background managed to put the visibility shield up.
    const hello = await send("imagegen-hello");
    const shield = hello?.shield || "unknown";
    const helpers = shield === "on" ? null : this.installVisibilityHelpers();
    let lastFocusRequest = 0;
    const syncHelpers = () => {
      if (!helpers) return;
      if (document.visibilityState === "hidden") helpers.start(); else helpers.stop();
    };
    const ensureVisible = async (reason) => {
      if (document.visibilityState === "visible") return true;
      syncHelpers();
      if (Date.now() - lastFocusRequest < 4000) return false;
      lastFocusRequest = Date.now();
      trace("warn", "job tab hidden", { reason, shield, snapshot: this.snapshot() });
      return false;
    };
    trace("info", "job start", { image_task: job.image_task, refs: (job.images || []).length, timeout_s: job.timeout_s, collect_only: Boolean(job.collect_only), shield });
    document.addEventListener("visibilitychange", syncHelpers);
    try {
    await report("loading");
    const editor = await this.waitFor(() => this.editor(), Math.min(deadline, Date.now() + 45000));
    const inNewChat = () => this.isNewChatPath() &&
      !document.querySelector("user-query, model-response");
    trace(editor ? "info" : "error", "editor ready", {
      found: Boolean(editor), ms: Date.now() - started,
      snapshot: editor ? undefined : this.snapshot(),
    });
    if (!editor) throw new Error("Gemini: không thấy ô prompt. Kiểm tra đăng nhập Google trong Chrome.");
    if (!inNewChat() || job.collect_only) {
      trace("error", "job is not in a fresh chat", { inNewChat: inNewChat(), collect_only: Boolean(job.collect_only), snapshot: this.snapshot() });
      throw new Error("Gemini: job cần mở trong chat mới");
    }

    await report("selecting_image_mode");
    const modeStarted = Date.now();
    try {
      await this.selectImageMode();
      trace("info", "image mode selected", { ms: Date.now() - modeStarted });
    } catch (error) {
      trace("error", "selectImageMode failed", { ms: Date.now() - modeStarted, error: String(error.message || error), snapshot: this.snapshot() });
      throw error;
    }
    const refs = job.images || [];
    if (refs.length) {
      await report("uploading");
      try {
        await this.attachImages(refs, deadline);
        trace("info", "references attached", { refs: refs.length });
      } catch (error) {
        trace("error", "attachImages failed", { refs: refs.length, error: String(error.message || error), snapshot: this.snapshot() });
        throw error;
      }
    }
    const promptEditor = this.editor();
    if (!promptEditor) {
      trace("error", "prompt editor disappeared before typing", { snapshot: this.snapshot() });
      throw new Error("Gemini: ô prompt đã đóng");
    }
    const composer = promptEditor.closest(".input-area, fieldset") || document;
    this.setPrompt(promptEditor, job.prompt);
    trace("info", "prompt typed", { chars: String(job.prompt || "").length, refs: refs.length });
    // Nhập xong cần một nhịp để React cập nhật nút gửi trước khi hỏi trạng thái.
    await this.sleep(GEMINI_PACE.typing);
    const submit = await this.waitFor(() => {
      const button = this.button(composer, /^(Send( message)?|Submit|Gửi( tin nhắn)?)$/i);
      return button && !button.disabled && button.getAttribute("aria-disabled") !== "true" && button;
    }, Math.min(deadline, Date.now() + 25000));
    // Chờ giao diện đứng yên rồi mới kiểm tra lại điều kiện gửi và bấm.
    await this.sleep(GEMINI_PACE.send);
    trace(submit ? "info" : "error", "send button", {
      found: Boolean(submit),
      disabled: submit ? submit.disabled : null,
      connected: submit ? submit.isConnected : null,
      imageMode: Boolean(this.imageModeSelected()),
      inNewChat: inNewChat(),
      snapshot: submit ? undefined : this.snapshot(),
    });
    if (!submit || !inNewChat() || !this.imageModeSelected() || !submit.isConnected || submit.disabled) {
      throw new Error("Gemini: chưa thể gửi prompt trong chế độ tạo ảnh của chat mới");
    }
    const sending = await report("sending");
    if (!sending?.ok || sending.body?.status !== "running" || !inNewChat() || !submit.isConnected || submit.disabled) {
      trace("error", "job is not confirmed before send", { sending: sending || null, snapshot: this.snapshot() });
      throw new Error("Gemini: chưa xác nhận được job trước khi gửi");
    }
    if (refs.length && this.attachmentCount(composer) < refs.length) {
      trace("error", "missing reference attachments", { expected: refs.length, actual: this.attachmentCount(composer) });
      throw new Error("Gemini: thiếu ảnh tham chiếu trong ô gửi");
    }
    if (!(await ensureVisible("before send"))) {
      throw new Error("Gemini: tab job bị ẩn trước khi gửi prompt");
    }
    submit.click();
    trace("info", "clicked send", { composerText: (this.editor()?.innerText || "").slice(0, 120) });
    await this.sleep(1500);
    trace("info", "post-click state", { snapshot: this.snapshot() });

    // Gemini sometimes takes 1-2 minutes to create the conversation (server queue) and its first
    // click can be swallowed by an overlay. Wait with heartbeats (so the bridge knows the tab is
    // alive) and retry Enter/click only while the composer still holds the prompt.
    const composerHasPrompt = () => (this.editor()?.innerText || "").trim().length > 20;
    const pressEnter = () => {
      const editor = this.editor();
      if (!editor) return;
      editor.focus?.();
      for (const type of ["keydown", "keypress", "keyup"]) {
        editor.dispatchEvent(new KeyboardEvent(type, {
          key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true,
        }));
      }
    };
    const clickReal = (el) => {
      el.focus?.();
      for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
      }
    };
    let submitRetries = 0;
    let focusRecovered = false;
    let lastBeat = Date.now();
    let lastSnap = Date.now();
    const waitConversation = async (budgetMs) => {
      const until = Math.min(deadline, Date.now() + budgetMs);
      while (Date.now() < until) {
        if (this.conversationId()) return true;
        await this.sleep(700);
        if (document.visibilityState !== "visible") {
          const restored = await ensureVisible("waiting for conversation");
          if (restored) focusRecovered = true;
        }
        const now = Date.now();
        if (now - lastBeat > 10000) {
          lastBeat = now;
          trace("info", "waiting for Gemini conversation", {
            elapsed_s: Math.round((now - started) / 1000),
            composerText: (this.editor()?.innerText || "").slice(0, 80),
          });
        }
        if (now - lastSnap > 30000) {
          lastSnap = now;
          trace("warn", "conversation still not open", { elapsed_s: Math.round((now - started) / 1000), snapshot: this.snapshot() });
        }
        // Only retry the submit while the prompt is still in the composer (i.e. Gemini did not take it).
        if (submitRetries < 2 && (submitRetries === 0 || focusRecovered) &&
            now - started > 14000 && document.visibilityState === "visible" && composerHasPrompt()) {
          submitRetries += 1;
          focusRecovered = false;
          trace("warn", "prompt still in composer after send, retrying submit", { snapshot: this.snapshot() });
          const button = this.button(composer, /^(Send( message)?|Submit|Gửi( tin nhắn)?)$/i);
          if (button && !button.disabled) clickReal(button);
          else pressEnter();
        }
      }
      return Boolean(this.conversationId());
    };
    const conversationOpened = await waitConversation(120000);
    if (!conversationOpened) {
      trace("error", "conversation did not open after send", { snapshot: this.snapshot() });
      throw new Error("Gemini: gửi prompt nhưng không mở được hội thoại sau 2 phút (tab có thể bị hộp thoại/giới hạn chặn — xem bridge log)");
    }
    trace("info", "conversation opened after send", { ms: Date.now() - started });

    let conversation = null;
    let previous = null;
    let stableSince = 0;
    let lastProbe = Date.now();
    let probes = 0;
    // Heartbeat while waiting for the image: the bridge uses `updated_at` to tell a slow Gemini
    // response apart from a frozen/closed tab, and fails the job in minutes instead of 10.
    const heartbeat = setInterval(() => {
      if (conversation) void report("generating", conversation);
    }, 30000);
    try {
      const result = await this.waitFor(() => {
        if (document.visibilityState !== "visible") {
          void ensureVisible("waiting for image").catch(() => {});
        }
        const id = this.conversationId();
        if (!id) return null;
        if (conversation && conversation.conversation_id !== id) throw new Error("Gemini: hội thoại đã thay đổi");
        if (!conversation) {
          conversation = { conversation_id: id, conversation_url: location.origin + location.pathname, conv_fresh: true };
          trace("info", "conversation opened", { conversation_url: conversation.conversation_url, ms: Date.now() - started });
          void report("generating", conversation);
        }
        const response = GeminiAdapter.getLatestAssistantMessage();
        const images = response ? this.generatedImages(response.element) : [];
        const busy = GeminiAdapter.isStreaming() || this.button(document, /^Stop (generating|generation)$/i);
        if (!busy && response && !images.length &&
            /(?:image (generation |creation )?(?:limit|quota)|can(?:not|'t|’t) (?:generate|create|edit) (?:that|this|images?)|hạn mức tạo ảnh)/i.test(response.text)) {
          trace("error", "Gemini answered with a quota/limit message", { text: response.text.slice(0, 400), snapshot: this.snapshot() });
          throw new Error("Gemini: " + response.text.slice(0, 240));
        }
        if (busy || !images.length) {
          // Periodic snapshot so a silent page (spinner, dialog, error banner) is visible in the log.
          if (probes < 8 && Date.now() - lastProbe > 20000) {
            probes += 1;
            lastProbe = Date.now();
            trace("info", "waiting for image", {
              elapsed_s: Math.round((Date.now() - started) / 1000),
              streaming: Boolean(busy),
              response_text: response ? String(response.text || "").slice(0, 300) : null,
              snapshot: this.snapshot(),
            });
          }
          previous = null;
          return null;
        }
        const key = JSON.stringify(images);
        if (key !== previous) {
          previous = key;
          stableSince = Date.now();
          trace("info", "image detected", { count: images.length, sizes: images.map((image) => `${image.width}x${image.height}`) });
        }
        return Date.now() - stableSince >= GEMINI_PACE.resultStable ? images : null;
      }, deadline, GEMINI_PACE.resultPoll);
      if (!result) {
        trace("error", "timed out waiting for the image", { elapsed_ms: Date.now() - started, snapshot: this.snapshot() });
        throw new Error("Gemini: hết thời gian chờ ảnh kết quả");
      }
      if (result.length !== 1) {
        trace("error", "expected exactly one image", { count: result.length, sizes: result.map((image) => `${image.width}x${image.height}`) });
        throw new Error("Gemini: cần đúng một ảnh kết quả");
      }

      await report("downloading", conversation);
      const downloaded = await this.download(job.job_id, result[0], send, trace);
      trace("info", "image downloaded", { bytes: downloaded.base64 ? downloaded.base64.length : null, width: downloaded.width, height: downloaded.height, ms: Date.now() - started });
      return { ...conversation, images: [downloaded],
        ref_expected: refs.length, ref_uploaded: refs.length, elapsed_ms: Date.now() - started };
    } finally {
      clearInterval(heartbeat);
    }
    } finally {
      document.removeEventListener("visibilitychange", syncHelpers);
      helpers?.stop();
    }
  },

  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send("imagegen-hello");
    if (task?.mode !== "run" || task.job?.provider !== "gemini") return;
    let data;
    try {
      data = task.job.image_task === "chat" ? await this.runText(task.job, send) : await this.run(task.job, send);
    } catch (error) {
      this.traceReport(send, "error", "job failed", { error: String(error.message || error), snapshot: this.snapshot() });
      data = { error: String(error.message || error) };
    }
    await send("imagegen-result", { job_id: task.job.job_id, data });
  },

  runText(job, send) {
    return WebChat.run(job, send, {
      name: "Gemini",
      editor: () => this.editor(),
      isNewChat: () => this.isNewChatPath() &&
        !document.querySelector("user-query, model-response"),
      prepare: () => this.imageModeSelected()?.click(),
      imageMode: () => this.imageModeSelected(),
      attachImages: (images, deadline) => this.attachImages(images, deadline),
      typePrompt: (prompt) => this.setPrompt(this.editor(), prompt),
      sendButton: () => {
        const composer = this.editor()?.closest(".input-area, fieldset") || document;
        const button = this.button(composer, /^(Send( message)?|Submit|Gửi( tin nhắn)?)$/i);
        return button && !button.disabled && button.getAttribute("aria-disabled") !== "true" && button;
      },
      conversationId: () => this.conversationId(),
      isStreaming: () => GeminiAdapter.isStreaming() || this.button(document, /^Stop (generating|generation)$/i),
      readText: () => GeminiAdapter.getLatestAssistantMessage()?.text || "",
    });
  },
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = GeminiImageGen;
} else {
  // Uncaught content-script failures would otherwise leave the job silent until the bridge stalls.
  const reportTrace = (level, message, detail) => {
    try {
      void chrome.runtime.sendMessage({ type: "imagegen-trace", trace: { level, message, detail } }).catch(() => null);
    } catch {
      /* ignore */
    }
  };
  window.addEventListener("error", (event) => {
    reportTrace("error", "content script error", { message: event.message, source: event.filename, line: event.lineno });
  });
  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    reportTrace("error", "content script rejection", {
      reason: String(reason && (reason.message || reason)),
      stack: reason && reason.stack ? String(reason.stack).slice(0, 600) : undefined,
    });
  });
  void GeminiImageGen.init();
}

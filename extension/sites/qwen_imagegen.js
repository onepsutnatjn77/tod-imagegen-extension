/* Qwen Chat worker for the ImageGen bridge. */
const QwenImageGen = {
  async waitFor(check, deadline, interval = 300) {
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    return null;
  },

  imageModeSelected(composer) {
    const mode = composer.querySelector(".mode-select-current-mode");
    return /^(Create Image|Tạo (hình )?ảnh|图像生成|生成图片)$/i.test(mode?.textContent.trim() || "");
  },

  async selectImageMode(composer) {
    if (this.imageModeSelected(composer)) return;
    const trigger = composer.querySelector(".mode-select-open");
    if (!trigger) throw new Error("Qwen: không thấy nút chọn chế độ");
    trigger.click();
    const option = await this.waitFor(() => [...document.querySelectorAll('[role="menuitem"]')]
      .find((item) => item.getClientRects().length &&
        /^(Create Image|Tạo (hình )?ảnh|图像生成|生成图片)$/i.test(item.querySelector(".mode-select-dropdown-item-name")?.textContent.trim() || "")),
    Date.now() + 5000);
    if (!option || option.getAttribute("aria-disabled") === "true") throw new Error("Qwen: không chọn được Create Image");
    option.click();
    if (!await this.waitFor(() => this.imageModeSelected(composer), Date.now() + 5000)) {
      throw new Error("Qwen: chưa xác nhận được chế độ Create Image");
    }
  },

  attachmentsReady(composer, count) {
    const area = composer.querySelector(".message-input-column-file");
    if (area?.querySelector(".vision-item-error-icon-wrapper")) throw new Error("Qwen: tải ảnh tham chiếu thất bại");
    return !count || (area && !area.querySelector(".vision-item-loading-icon") &&
      area.querySelectorAll("img.vision-item-image").length === count);
  },

  attachImages(composer, images) {
    const input = composer.querySelector('input#filesUpload[type="file"]');
    if (!input || input.disabled || (!input.multiple && images.length > 1)) {
      throw new Error("Qwen: ô đính kèm không nhận đủ ảnh tham chiếu");
    }
    const transfer = new DataTransfer();
    images.forEach((image, index) => {
      const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
      transfer.items.add(new File([bytes], image.name || `ref${index + 1}.png`, { type: image.mime || "image/png" }));
    });
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  },

  setPrompt(editor, prompt) {
    editor.focus();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    set.call(editor, prompt);
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  },

  generatedImages() {
    const images = new Map();
    const selector = ".chat-response-media-render .qwen-image img, .response-message-content.t2i .qwen-markdown-image img";
    for (const element of document.querySelectorAll(selector)) {
      if (!element.complete || !element.getClientRects().length || Math.min(element.naturalWidth, element.naturalHeight) < 256) continue;
      const src = element.currentSrc || element.src;
      if (src) images.set(src, { src, width: element.naturalWidth, height: element.naturalHeight });
    }
    return [...images.values()];
  },

  async download(jobId, image, send) {
    const url = new URL(image.src);
    if (!["https:", "blob:", "data:"].includes(url.protocol)) throw new Error("Qwen: URL ảnh không hợp lệ");
    const response = await fetch(url, {
      credentials: url.origin === location.origin ? "same-origin" : "omit",
      signal: AbortSignal.timeout(15000),
    }).catch(() => null);
    const blob = response?.ok ? await response.blob() : null;
    if (!blob?.type.startsWith("image/")) {
      if (url.protocol !== "https:" || url.origin === location.origin) throw new Error("Qwen: không đọc được ảnh kết quả");
      const result = await send("imagegen-fetch-image", { job_id: jobId, url: url.href });
      if (!result?.ok) throw new Error("Qwen: không tải được ảnh kết quả từ CDN");
      return { base64: result.base64, mime: result.mime, width: image.width, height: image.height };
    }
    if (blob.size > 30 * 1024 * 1024) throw new Error("Qwen: ảnh kết quả vượt giới hạn dung lượng");
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { base64, mime: blob.type, width: image.width, height: image.height };
  },

  async run(job, send) {
    const started = Date.now();
    const deadline = started + Math.max(30, Math.min(job.timeout_s || 300, 550)) * 1000;
    const report = (stage, details) => send("imagegen-progress", { job_id: job.job_id, data: { stage, ...details } });
    const freshChat = () => location.pathname === "/" && !document.querySelector(".user-message-content, .response-message-content");
    await report("loading");
    const editor = await this.waitFor(() => document.querySelector("textarea.message-input-textarea"), Math.min(deadline, Date.now() + 45000));
    const composer = editor?.closest(".message-input");
    if (!composer || !freshChat() || job.collect_only) {
      throw new Error("Qwen: cần mở chat mới và đăng nhập trong Chrome");
    }
    if (editor.value.trim() || composer.querySelector(".message-input-column-file .file-card-list")) {
      throw new Error("Qwen: chat mới đã có bản nháp");
    }

    await report("selecting_image_mode");
    await this.selectImageMode(composer);
    const refs = job.images || [];
    if (refs.length) {
      await report("uploading");
      this.attachImages(composer, refs);
      if (!await this.waitFor(() => this.attachmentsReady(composer, refs.length), Math.min(deadline, Date.now() + 45000))) {
        throw new Error("Qwen: không xác nhận được đủ ảnh tham chiếu");
      }
    }

    const promptEditor = composer.querySelector("textarea.message-input-textarea");
    if (!promptEditor) throw new Error("Qwen: ô prompt đã đóng");
    this.setPrompt(promptEditor, job.prompt);
    const submit = await this.waitFor(() => {
      const button = composer.querySelector("button.send-button");
      return button && !button.disabled && button.getAttribute("aria-disabled") !== "true" && button;
    }, Math.min(deadline, Date.now() + 15000));
    if (!submit || promptEditor.value !== job.prompt || !this.imageModeSelected(composer)) {
      throw new Error("Qwen: chưa thể gửi prompt ở chế độ Create Image");
    }
    const sending = await report("sending");
    if (sending?.body?.status !== "running" || !freshChat() || !submit.isConnected || submit.disabled ||
        !this.attachmentsReady(composer, refs.length)) {
      throw new Error("Qwen: chưa xác nhận được job trước khi gửi");
    }
    submit.click();

    const chatPath = await this.waitFor(() => {
      const problem = document.querySelector('[role="alert"]')?.textContent.trim();
      if (problem && /sign in|log in|credit|quota|limit|upload/i.test(problem)) throw new Error("Qwen: " + problem.slice(0, 220));
      return /^\/c\/[a-z0-9_-]+\/?$/i.test(location.pathname) && location.pathname;
    }, Math.min(deadline, Date.now() + 45000));
    if (!chatPath) throw new Error("Qwen: chưa mở được hội thoại sau khi gửi. Kiểm tra đăng nhập và hạn mức.");
    const conversation = { conversation_id: chatPath.split("/")[2], conversation_url: location.origin + chatPath, conv_fresh: true };
    await report("generating", conversation);

    let previous = "";
    let stableSince = 0;
    const images = await this.waitFor(() => {
      if (location.pathname !== chatPath) throw new Error("Qwen: hội thoại đã thay đổi");
      const busy = document.querySelector("button.stop-button, .chat-response-media-render.generating, .qwen-image-generating");
      if (busy) { previous = ""; return null; }
      const mediaError = document.querySelector(".chat-response-media-render .qwen-markdown-image-error-text");
      if (mediaError?.textContent.trim()) throw new Error("Qwen: " + mediaError.textContent.trim().slice(0, 220));
      const results = this.generatedImages();
      if (!results.length) { previous = ""; return null; }
      const key = JSON.stringify(results);
      if (key !== previous) {
        previous = key;
        stableSince = Date.now();
      }
      return Date.now() - stableSince >= 2500 ? results : null;
    }, deadline, 750);
    if (!images) throw new Error("Qwen: hết thời gian chờ ảnh kết quả");
    if (images.length !== 1) throw new Error("Qwen: cần đúng một ảnh kết quả");
    await report("downloading", conversation);
    return { ...conversation, images: [await this.download(job.job_id, images[0], send)],
      ref_expected: refs.length, ref_uploaded: refs.length, elapsed_ms: Date.now() - started };
  },

  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send("imagegen-hello");
    if (task?.mode !== "run" || task.job?.provider !== "qwen") return;
    let data;
    try {
      data = await this.run(task.job, send);
    } catch (error) {
      data = { error: String(error.message || error) };
    }
    await send("imagegen-result", { job_id: task.job.job_id, data });
  },
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = QwenImageGen;
} else {
  void QwenImageGen.init();
}

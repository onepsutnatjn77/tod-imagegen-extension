/* PhotoRoom's public Background Remover returns its transparent preview as a PNG. */
const PhotoRoomImageGen = {
  async waitFor(check, deadline) {
    while (Date.now() < deadline) {
      const result = check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return null;
  },

  upload(input, image) {
    const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], image.name, { type: image.mime }));
    input.files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  },

  preview() {
    const original = document.querySelector('main img[alt="Original image"]');
    const transparent = document.querySelector('main button[aria-pressed].bg-damier-medium');
    if (transparent?.getAttribute("aria-pressed") === "false") {
      transparent.click();
      return null;
    }
    const image = document.querySelector('main img[alt="Image with background removed"]');
    if (!original || !image?.complete || !image.naturalWidth || !image.naturalHeight) return null;
    const src = image.currentSrc || image.src;
    return src && src !== (original.currentSrc || original.src) ? image : null;
  },

  async readPng(image) {
    const url = new URL(image.currentSrc || image.src);
    const localBlob = url.protocol === "blob:" && url.origin === location.origin;
    if (!localBlob && !url.href.startsWith("data:image/png;base64,")) {
      throw new Error("PhotoRoom: không tìm thấy bản xem trước PNG");
    }
    const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
    const blob = await response.blob();
    if (!response.ok || blob.type !== "image/png" || blob.size > 30 * 1024 * 1024) {
      throw new Error("PhotoRoom: bản xem trước PNG không hợp lệ");
    }
    const header = new Uint8Array(await blob.slice(0, 26).arrayBuffer());
    if (header.length !== 26 || ![4, 6].includes(header[25])) {
      throw new Error("PhotoRoom: ảnh kết quả thiếu kênh trong suốt");
    }
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { base64, mime: blob.type, width: image.naturalWidth, height: image.naturalHeight };
  },

  async run(job, send) {
    const [source] = job.images || [];
    if (job.image_task !== "remove_background" || job.images?.length !== 1 || job.collect_only) {
      throw new Error("PhotoRoom: cần đúng một ảnh để xóa nền");
    }
    if (!["image/jpeg", "image/png", "image/webp"].includes(source.mime)) {
      throw new Error("PhotoRoom: ảnh nguồn phải là JPEG, PNG hoặc WebP");
    }
    const report = (stage) => send("imagegen-progress", { job_id: job.job_id, data: { stage } });
    await report("loading");
    const existingPreview = () => document.querySelector('main img[alt="Original image"], main img[alt="Image with background removed"]');
    const input = await this.waitFor(() => document.querySelector('main input[type="file"][accept*="image/png"]'), Date.now() + 25000);
    if (!input || input.disabled || existingPreview()) throw new Error("PhotoRoom: chưa sẵn sàng nhận ảnh mới");

    const sending = await report("sending");
    if (sending?.body?.status !== "running" || !input.isConnected || input.disabled || existingPreview()) {
      throw new Error("PhotoRoom: chưa xác nhận được job trước khi tải ảnh");
    }
    this.upload(input, source);
    await report("generating");
    const image = await this.waitFor(() => this.preview(), Date.now() + 90000);
    if (!image) throw new Error("PhotoRoom: hết thời gian chờ ảnh đã xóa nền");
    await report("downloading");
    return { images: [await this.readPng(image)], ref_expected: 1, ref_uploaded: 1 };
  },

  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send("imagegen-hello");
    if (task?.mode !== "run" || task.job?.provider !== "photoroom") return;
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
  module.exports = PhotoRoomImageGen;
} else {
  void PhotoRoomImageGen.init();
}

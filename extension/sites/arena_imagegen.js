/* Arena Direct automation. Each job owns a new, background-only tab. */
const ArenaDirect = {
  editor: () => document.querySelector('textarea[name="message"]'),
  form: () => ArenaDirect.editor()?.closest('form'),
  newChat: (kind) => location.pathname === `/${kind}/direct` &&
    ArenaDirect.form()?.querySelector('[role="combobox"]')?.textContent.trim() === 'Direct',
  conversationId: () => location.pathname.match(/^\/c\/([0-9a-f-]{36})\/?$/i)?.[1] || null,
  streaming: () => [...document.querySelectorAll('button')].some((button) =>
    /stop (generating|generation|response)/i.test(button.getAttribute('aria-label') || '')),
  button: () => {
    const button = ArenaDirect.form()?.querySelector('button[aria-label="Send message"]');
    return button && !button.disabled && button.getAttribute('aria-disabled') !== 'true' ? button : null;
  },
  checkModel(job, kind) {
    if (!this.newChat(kind)) throw new Error('Arena: cần một hội thoại Direct mới');
    const expected = String(job.model || 'max').trim().toLowerCase();
    const buttons = [...this.form().querySelectorAll('button')];
    if (!buttons.some((button) => button.textContent.trim().toLowerCase() === expected)) {
      throw new Error(`Arena: không chọn được model ${job.model || 'max'}. Kiểm tra tên và quyền truy cập model.`);
    }
  },
  async attachImages(images, deadline) {
    const form = this.form();
    const add = form?.querySelector('button[aria-label="Add files"]');
    if (!add || add.disabled || add.getAttribute('aria-disabled') === 'true') {
      throw new Error('Arena: model hiện tại không hỗ trợ ảnh tham chiếu');
    }
    const input = form.querySelector('input[type="file"]');
    if (!input) throw new Error('Arena: không thấy ô tải ảnh tham chiếu');
    const count = () => form.querySelectorAll('img[src^="blob:"], img[src^="data:image/"], button[aria-label^="Remove"]').length;
    for (const [index, image] of images.entries()) {
      const before = count();
      const data = new DataTransfer();
      const bytes = Uint8Array.from(atob(image.base64), (char) => char.charCodeAt(0));
      data.items.add(new File([bytes], image.name || `ref${index + 1}.png`, { type: image.mime || 'image/png' }));
      // Use Arena's own file-input handler; synthetic paste is not reliably handled.
      input.files = data.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
      if (!await WebChat.waitFor(() => count() > before, Math.min(deadline, Date.now() + 15000))) {
        throw new Error(`Arena: không xác nhận được ảnh tham chiếu ${index + 1}/${images.length}`);
      }
    }
  },
  typePrompt(prompt) {
    const editor = this.editor();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(editor, prompt);
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    if (editor.value.trim() !== String(prompt).trim()) throw new Error('Arena: không nhập đủ prompt');
  },
  responseText() {
    const area = document.querySelector('[id="chat-area"], [data-testid="chat-area"]') || document;
    const replies = [...area.querySelectorAll('.prose')].filter((node) => !node.closest('.bg-surface-raised'));
    return replies.at(-1)?.innerText || '';
  },
  images() {
    const area = document.querySelector('[id="chat-area"], [data-testid="chat-area"]') || document;
    return [...area.querySelectorAll('img')].filter((image) => {
      let host = '';
      try { host = new URL(image.currentSrc || image.src).hostname; } catch { return false; }
      return host === 'messages-prod.27c852f3500f38c1e7786e2c9ff9e48f.r2.cloudflarestorage.com' &&
        image.complete && Math.min(image.naturalWidth, image.naturalHeight) >= 256 &&
        !image.closest('form, .bg-surface-raised, .self-end') &&
        !image.closest('.flex-row')?.classList.contains('justify-end') &&
        (image.className.includes('h-[50vh]') || !!image.closest('[class*="justify-center"]'));
    });
  },
  async runText(job, send) {
    return WebChat.run(job, send, {
      name: 'Arena', editor: this.editor, isNewChat: () => this.newChat('text'),
      prepare: () => this.checkModel(job, 'text'), imageMode: () => false,
      replaceComposer: true, composerText: () => this.editor()?.value.trim() || '',
      attachImages: (images, deadline) => this.attachImages(images, deadline),
      typePrompt: (prompt) => this.typePrompt(prompt), sendButton: this.button,
      conversationId: this.conversationId, isStreaming: this.streaming, readText: () => this.responseText(),
    });
  },
  async runImage(job, send) {
    const deadline = Date.now() + Math.max(60, Math.min(job.timeout_s || 300, 550)) * 1000;
    const report = (stage, details = {}) => send('imagegen-progress', { job_id: job.job_id, data: { stage, ...details } });
    await report('loading');
    if (!await WebChat.waitFor(this.editor, Math.min(deadline, Date.now() + 45000))) throw new Error('Arena: không thấy ô chat');
    this.checkModel(job, 'image');
    if (job.images?.length) { await report('uploading'); await this.attachImages(job.images, deadline); }
    this.typePrompt(job.prompt);
    const button = await WebChat.waitFor(this.button, Math.min(deadline, Date.now() + 30000));
    const sending = await report('sending');
    if (!button || !button.isConnected || button.disabled || sending?.body?.status !== 'running') throw new Error('Arena: chưa xác nhận được job trước khi gửi');
    this.checkModel(job, 'image');
    button.click();
    const id = await WebChat.waitFor(this.conversationId, Math.min(deadline, Date.now() + 60000));
    if (!id) throw new Error('Arena: không mở được hội thoại sau khi gửi');
    const conversation = { conversation_id: id, conversation_url: location.origin + location.pathname, conv_fresh: true };
    await report('generating', conversation);
    let previous = '', stableSince = 0;
    const image = await WebChat.waitFor(() => {
      if (this.conversationId() !== id) throw new Error('Arena: hội thoại đã thay đổi');
      const images = this.images();
      if (images.length !== 1 || this.streaming()) { previous = ''; return null; }
      const current = images[0].currentSrc || images[0].src;
      if (current !== previous) { previous = current; stableSince = Date.now(); }
      return Date.now() - stableSince >= 3000 ? images[0] : null;
    }, deadline, 700);
    if (!image) throw new Error('Arena: hết thời gian chờ đúng một ảnh kết quả');
    await report('downloading', conversation);
    const fetched = await send('imagegen-fetch-image', { job_id: job.job_id, url: image.currentSrc || image.src });
    if (!fetched?.ok) throw new Error('Arena: không tải được ảnh kết quả (' + (fetched?.error || 'extension') + ')');
    return { ...conversation, images: [{ base64: fetched.base64, mime: fetched.mime, width: image.naturalWidth, height: image.naturalHeight }],
      ref_expected: job.images?.length || 0, ref_uploaded: job.images?.length || 0 };
  },
  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send('imagegen-hello');
    if (task?.mode !== 'run' || task.job?.provider !== 'arena') return;
    let data;
    try { data = task.job.image_task === 'chat' ? await this.runText(task.job, send) : await this.runImage(task.job, send); }
    catch (error) { data = { error: String(error.message || error) }; }
    await send('imagegen-result', { job_id: task.job.job_id, data });
  },
};

if (typeof module !== 'undefined' && module.exports) module.exports = ArenaDirect;
else void ArenaDirect.init();

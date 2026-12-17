/* Process one Gemini image in a job-owned tab. */
const GeminiWatermark = {
  async waitFor(check, deadline) {
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return null;
  },
  async run(job, send) {
    if (job.image_task !== 'edit' || job.images?.length !== 1 || job.collect_only) throw new Error('Gemini watermark: exactly one image is required');
    const source = job.images[0];
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(source.mime)) throw new Error('Gemini watermark: unsupported image format');
    const report = (stage) => send('imagegen-progress', { job_id: job.job_id, data: { stage } });
    await report('loading');
    const input = await this.waitFor(() => document.querySelector('#gemini-watermark-input'), Date.now() + 30000);
    if (!input || document.querySelector('#tool img[data-preview-role="main"]')) throw new Error('Gemini watermark: page is not ready');
    const status = await report('sending');
    if (status?.body?.status !== 'running' || !input.isConnected) throw new Error('Gemini watermark: job is no longer running');
    const bytes = Uint8Array.from(atob(source.base64), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], source.name || 'gemini.png', { type: source.mime }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await report('generating');
    const image = await this.waitFor(() => {
      const preview = document.querySelector('#tool img[data-preview-role="main"][alt$=" processed"]');
      const download = [...document.querySelectorAll('#tool button')].find((button) => button.textContent.trim() === 'Free download');
      return preview?.complete && preview.naturalWidth && download && !download.disabled ? preview : null;
    }, Date.now() + 120000);
    if (!image) throw new Error('Gemini watermark: processed image did not appear');
    const url = new URL(image.currentSrc || image.src);
    if (url.protocol !== 'blob:' || url.origin !== location.origin) throw new Error('Gemini watermark: unexpected result URL');
    await report('downloading');
    const response = await fetch(url.href);
    const blob = await response.blob();
    if (!response.ok || blob.type !== 'image/png' || !blob.size || blob.size > 30 * 1024 * 1024) throw new Error('Gemini watermark: invalid PNG');
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1]);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
    return { images: [{ base64, mime: 'image/png', width: image.naturalWidth, height: image.naturalHeight }], ref_expected: 1, ref_uploaded: 1 };
  },
  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send('imagegen-hello');
    if (task?.mode !== 'run' || task.job?.provider !== 'gemini-watermark') return;
    let data;
    try { data = await this.run(task.job, send); } catch (error) { data = { error: String(error.message || error) }; }
    await send('imagegen-result', { job_id: task.job.job_id, data });
  },
};
if (typeof module !== 'undefined' && module.exports) module.exports = GeminiWatermark;
else void GeminiWatermark.init();

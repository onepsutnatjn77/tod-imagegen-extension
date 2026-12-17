/* fal's signed-in tool returns a full-size transparent PNG. */
const FalBackground = {
  async waitFor(check, deadline) {
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return null;
  },
  async run(job, send) {
    if (job.image_task !== 'remove_background' || job.images?.length !== 1) throw new Error('fal: one input image is required');
    const source = job.images[0];
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(source.mime)) throw new Error('fal: unsupported image format');
    const report = (stage) => send('imagegen-progress', { job_id: job.job_id, data: { stage } });
    await report('loading');
    const input = await this.waitFor(() => document.querySelector('input[type="file"][accept*="image/png"]'), Date.now() + 30000);
    if (!input || input.files?.length) throw new Error('fal: upload control is not ready');
    const status = await report('sending');
    if (status?.body?.status !== 'running' || !input.isConnected) throw new Error('fal: job is no longer running');
    const bytes = Uint8Array.from(atob(source.base64), (char) => char.charCodeAt(0));
    const transfer = new DataTransfer();
    transfer.items.add(new File([bytes], source.name || 'image.png', { type: source.mime }));
    input.files = transfer.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await report('generating');
    const image = await this.waitFor(() => {
      const button = [...document.querySelectorAll('main button')].find((b) => b.textContent.trim() === 'Download' && !b.disabled);
      if (!button) return null;
      const image = [...document.querySelectorAll('main img[alt="Background removed"]')].find((img) => {
        try { return /^(?:[a-z0-9-]+\.)?fal\.media$/.test(new URL(img.currentSrc || img.src).hostname) && img.complete && img.naturalWidth > 0; }
        catch { return false; }
      });
      return image || null;
    }, Date.now() + 120000);
    if (!image) throw new Error('fal: no full-size result; check sign-in, free runs and hCaptcha in Chrome');
    await report('downloading');
    const result = await send('imagegen-fetch-image', { job_id: job.job_id, url: image.currentSrc || image.src });
    if (!result?.ok || result.mime !== 'image/png') throw new Error('fal: cannot retrieve transparent PNG');
    return { images: [{ base64: result.base64, mime: result.mime, width: image.naturalWidth, height: image.naturalHeight }], ref_expected: 1, ref_uploaded: 1 };
  },
  async init() {
    if (window.top !== window || !chrome.runtime?.id) return;
    const send = (type, data) => chrome.runtime.sendMessage({ type, ...data }).catch(() => null);
    const task = await send('imagegen-hello');
    if (task?.mode !== 'run' || task.job?.provider !== 'fal-background') return;
    let data;
    try { data = await this.run(task.job, send); } catch (error) { data = { error: String(error.message || error) }; }
    await send('imagegen-result', { job_id: task.job.job_id, data });
  },
};
if (typeof module !== 'undefined' && module.exports) module.exports = FalBackground;
else void FalBackground.init();

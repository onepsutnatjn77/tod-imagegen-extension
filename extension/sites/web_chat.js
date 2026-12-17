/* Shared flow for one text response in a fresh browser chat. */
const WebChat = {
  async waitFor(check, deadline, interval = 400) {
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, interval));
    }
    return null;
  },

  async run(job, send, site) {
    const report = (stage, details) => send("imagegen-progress", {
      job_id: job.job_id,
      data: { stage, ...details },
    });
    const error = (message) => new Error(site.name + ": " + message);
    const deadline = Date.now() + Math.max(60, Math.min(job.timeout_s || 300, 550)) * 1000;
    await report("loading");
    if (!await this.waitFor(site.editor, Math.min(deadline, Date.now() + 45000))) {
      throw error("không thấy ô chat. Kiểm tra phiên đăng nhập trong Chrome.");
    }
    if (!site.isNewChat() || job.collect_only) throw error("cần mở một hội thoại mới");
    await site.prepare();
    const composerText = () => site.composerText ? site.composerText() : (site.editor()?.innerText || "").trim();
    const ready = site.replaceComposer ? site.editor() : await this.waitFor(() => site.editor() && !composerText(),
      Math.min(deadline, Date.now() + 10000));
    if (!ready) {
      const editor = site.editor();
      await send("imagegen-trace", { trace: { level: "error", message: "text composer not ready", detail: {
        editorId: editor?.id || null,
        editorTag: editor?.tagName || null,
        editorClass: String(editor?.className || "").slice(0, 160),
        editorRole: editor?.getAttribute('role') || null,
        hasForm: !!editor?.closest('form'),
        formHasSend: !!editor?.closest('form')?.querySelector('[data-testid="send-button"], #composer-submit-button'),
        textLength: composerText().length,
        promptLength: String(job.prompt || "").trim().length,
        matchesPrompt: composerText() === String(job.prompt || "").trim(),
        placeholderLength: String(editor?.getAttribute('data-placeholder') || editor?.getAttribute('aria-placeholder') || "").length,
        imageMode: !!site.imageMode(),
      } } }).catch(() => {});
      throw error("ô chat có bản nháp hoặc chưa sẵn sàng");
    }
    if (site.replaceComposer && composerText()) {
      await send("imagegen-trace", { trace: { level: "info", message: "replacing text in automation tab", detail: {
        textLength: composerText().length,
      } } }).catch(() => {});
    }

    if (job.images?.length) {
      await report("uploading");
      await site.attachImages(job.images, deadline);
    }
    await site.typePrompt(job.prompt);
    const submit = await this.waitFor(site.sendButton, Math.min(deadline, Date.now() + 30000));
    if (!submit || !site.isNewChat() || site.imageMode()) throw error("chưa thể gửi yêu cầu văn bản");
    const sending = await report("sending");
    if (sending?.body?.status !== "running" || !submit.isConnected || submit.disabled ||
        !site.isNewChat() || site.imageMode()) {
      throw error("chưa xác nhận được job trước khi gửi");
    }
    submit.click();

    const id = await this.waitFor(site.conversationId, Math.min(deadline, Date.now() + 60000));
    if (!id) throw error("không mở được hội thoại sau khi gửi. Kiểm tra đăng nhập và hạn mức.");
    const conversation = { conversation_id: id, conversation_url: location.origin + location.pathname, conv_fresh: true };
    await report("generating", conversation);

    let previous = "";
    let stableSince = 0;
    const text = await this.waitFor(() => {
      if (site.conversationId() !== id) throw error("hội thoại đã thay đổi");
      const reply = site.readText().trim();
      if (!reply || site.isStreaming()) {
        previous = "";
        return null;
      }
      if (reply !== previous) {
        previous = reply;
        stableSince = Date.now();
      }
      return Date.now() - stableSince >= 3000 ? reply : null;
    }, deadline, 700);
    if (!text) throw error("hết thời gian chờ câu trả lời");
    return { ...conversation, text };
  },
};

if (typeof module !== "undefined" && module.exports) module.exports = WebChat;

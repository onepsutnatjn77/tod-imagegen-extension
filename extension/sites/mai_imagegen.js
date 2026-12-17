/**
 * TodBotAgent – MAI Playground ImageGen worker (content script, v1.5.1)
 * Site: https://playground.microsoft.ai/chat?model=mai-image-2-6
 *
 * Cùng giao thức với chatgpt_imagegen.js (imagegen-hello / progress / result).
 * - Mỗi job mở tab mới tại URL model -> chat mới.
 * - Ảnh tham chiếu: input[type=file] (accept .jpg,.jpeg,.png,.webp) sau nút "Attach image".
 * - Prompt: textarea "What do you want to create?" + nút "Send message".
 * - Chat của job: tìm qua tRPC conversations.list (chat mới sau khi gửi) + đối chiếu tin nhắn đầu = prompt.
 * - Xong: tRPC conversations.getMessages có primaryArtifact (image) -> tải bản gốc /api/artifacts/<mediaUrl>.
 * - model (tuỳ chọn, theo job): chọn trong dropdown "Model:" (vd MAI-Image-2.6 | MAI-Image-2.6-Flash).
 * - Xoá: tRPC conversations.delete {id} – CHỈ chat của job, sau khi đối chiếu id/prompt/số tin nhắn/thời điểm tạo.
 * - Site yêu cầu đăng nhập Microsoft để tạo ảnh ("Please sign in to generate this image").
 */
const MaiImageGen = {
  POLL_MS: 3000,
  STABLE_POLLS: 2,
  MIN_SIDE: 256,

  /** Lỗi/yêu cầu đăng nhập hiển thị trên trang. */
  pageProblem(text) {
    const t = String(text || "");
    if (/please sign in to generate|sign in to (continue|generate)/i.test(t)) return "MAI Playground yêu cầu đăng nhập tài khoản Microsoft";
    if (/(rate limit|too many requests|quá nhiều yêu cầu|try again later|daily limit|limit reached)/i.test(t)) return "MAI Playground báo giới hạn tốc độ/hạn mức";
    if (/(content (was )?blocked|violates|can't generate|cannot generate|unable to generate)/i.test(t)) return "MAI Playground từ chối tạo ảnh";
    return null;
  },

  /** Lọc ảnh kết quả: mới (không có trước khi gửi), đủ lớn, không phải ảnh ví dụ/avatar. */
  pickResultImages(imgs, beforeSrcs) {
    const before = new Set(beforeSrcs || []);
    const seen = new Set();
    return (imgs || []).filter((i) => {
      if (!i || !i.src || before.has(i.src) || seen.has(i.src)) return false;
      if (i.example || i.inComposer) return false;
      if (!(i.complete && Math.min(i.w || 0, i.h || 0) >= this.MIN_SIDE)) return false;
      seen.add(i.src);
      return true;
    });
  },

  /** state {key, stable} -> {done, error, images, state} */
  assess(imgs, busy, problem, state) {
    state = state || { key: "", stable: 0 };
    const key = imgs.map((i) => i.src).join("|");
    state = { key, stable: key && key === state.key && !busy ? state.stable + 1 : 0 };
    if (problem && !imgs.length) return { done: true, error: problem, images: [], state };
    if (imgs.length && state.stable >= this.STABLE_POLLS) return { done: true, error: null, images: imgs, state };
    return { done: false, error: null, images: imgs, state };
  },

  chatIdFromUrl(href) {
    try {
      const u = new URL(href);
      const m = u.pathname.match(/\/chat\/([A-Za-z0-9_-]{6,100})/);
      if (m) return m[1];
      const q = u.searchParams.get("id") || u.searchParams.get("chatId") || u.searchParams.get("conversationId");
      return q && /^[A-Za-z0-9_-]{6,100}$/.test(q) ? q : null;
    } catch { return null; }
  },

  // ---------------- browser-only ----------------
  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); },
  async waitFor(fn, timeoutMs, stepMs = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { const v = await fn(); if (v) return v; } catch { /* thử lại */ }
      await this.sleep(stepMs);
    }
    return null;
  },
  textarea() { return document.querySelector("textarea"); },
  sendButton() { return document.querySelector('button[aria-label="Send message"], button[type="submit"]'); },
  fileInput() { return document.querySelector('input[type="file"]'); },

  domImages() {
    const ta = this.textarea();
    const form = ta && (ta.closest("form") || ta.parentElement && ta.parentElement.parentElement);
    return [...document.querySelectorAll("img")].map((im) => ({
      el: im, src: im.currentSrc || im.src, w: im.naturalWidth, h: im.naturalHeight, complete: im.complete,
      example: !!im.closest('button[aria-label^="Use image example"]'),
      inComposer: !!(form && form.contains(im)),
    }));
  },
  busy() {
    if (document.querySelector('[aria-busy="true"], [role="progressbar"], button[aria-label*="Stop"]')) return true;
    return /(Generating|Creating|Loading image|Đang tạo)/i.test((document.body.innerText || "").slice(-1500));
  },

  b64ToFile(img, i) {
    const bin = atob(img.base64);
    const u8 = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) u8[k] = bin.charCodeAt(k);
    return new File([u8], img.name || `ref${i + 1}.png`, { type: img.mime || "image/png" });
  },

  async attachImages(images) {
    if (!images || !images.length) return 0;
    const inp = this.fileInput();
    if (!inp) throw new Error("MAI: không thấy ô đính kèm ảnh (site không hỗ trợ ảnh tham chiếu?)");
    const before = this.domImages().filter((i) => i.inComposer).length;
    const dt = new DataTransfer();
    images.forEach((im, i) => dt.items.add(this.b64ToFile(im, i)));
    inp.files = dt.files;
    inp.dispatchEvent(new Event("change", { bubbles: true }));
    inp.dispatchEvent(new Event("input", { bubbles: true }));
    const ok = await this.waitFor(() => this.domImages().filter((i) => i.inComposer).length > before, 20000, 700);
    if (!ok) throw new Error("MAI: không đính kèm được ảnh tham chiếu");
    return this.domImages().filter((i) => i.inComposer).length - before;
  },

  setPrompt(text) {
    const ta = this.textarea();
    const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    ta.focus();
    set.call(ta, text);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    if (!ta.value.trim()) throw new Error("MAI: không nhập được prompt");
  },

  async blobToB64(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(",")[1]);
      fr.onerror = () => rej(new Error("FileReader lỗi"));
      fr.readAsDataURL(blob);
    });
  },

  // ---------------- tRPC (cùng origin, cookie đăng nhập của trang) ----------------
  UUID_RE: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  async trpcQuery(proc, input) {
    const q = input === undefined ? "" : "&input=" + encodeURIComponent(JSON.stringify({ 0: input }));
    const r = await fetch("/api/trpc/" + proc + "?batch=1" + q, { credentials: "include" });
    const j = await r.json().catch(() => null);
    const it = Array.isArray(j) ? j[0] : null;
    if (it && it.error) return { ok: false, status: r.status, error: it.error, code: ((it.error.json || it.error).data || {}).code };
    return { ok: r.ok && !!it, status: r.status, data: it && it.result ? it.result.data : null };
  },
  async trpcMutate(proc, input) {
    const r = await fetch("/api/trpc/" + proc + "?batch=1", {
      method: "POST", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ 0: input }) });
    const j = await r.json().catch(() => null);
    const it = Array.isArray(j) ? j[0] : null;
    if (it && it.error) return { ok: false, status: r.status, error: it.error };
    return { ok: r.ok, status: r.status, data: it && it.result ? it.result.data : null };
  },
  async listConversations() {
    const r = await this.trpcQuery("conversations.list");
    return r.ok && r.data && Array.isArray(r.data.items) ? r.data.items : null;
  },
  async getMessages(cid) {
    const r = await this.trpcQuery("conversations.getMessages", { conversationId: cid });
    return r.ok && Array.isArray(r.data) ? r.data : (r.status === 404 || /NOT_FOUND/.test(JSON.stringify(r.error || "")) ? "not_found" : null);
  },

  /** Kết quả từ danh sách message (pure). -> {done, error, artifact, refs} */
  assessMessages(msgs) {
    if (!Array.isArray(msgs)) return { done: false };
    const users = msgs.filter((m) => m.senderType === "user");
    const models = msgs.filter((m) => m.senderType === "model");
    const refs = users[0] ? (users[0].attachments || []).length : null;
    const art = models.map((m) => m.primaryArtifact).find((a) => a && a.type === "image" && a.mediaUrl);
    if (art) return { done: true, error: null, artifact: art, refs };
    const failed = models.find((m) => m.isGenerated && m.text && !/^\s*$/.test(m.text) && !m.isThinkingInProgress);
    if (failed) return { done: true, error: "MAI: " + String(failed.text).slice(0, 200), refs };
    return { done: false, refs };
  },

  normText(t) { return String(t || "").replace(/\s+/g, " ").trim(); },

  /** Đối chiếu chat thuộc job trước khi xoá (pure). conv: {id, createdAt}, msgs: list message. */
  verifyOwnership(conv, msgs, expect) {
    if (!expect || !this.UUID_RE.test(String(expect.conversation_id || ""))) return { ok: false, reason: "conversation_id không hợp lệ/thiếu" };
    if (!conv || String(conv.id) !== String(expect.conversation_id)) return { ok: false, reason: "id hội thoại không khớp" };
    if (!Array.isArray(msgs)) return { ok: false, reason: "không đọc được tin nhắn" };
    const users = msgs.filter((m) => m.senderType === "user").sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    if (!users.length) return { ok: false, reason: "hội thoại không có tin nhắn user" };
    if (users.length > 3) return { ok: false, reason: "hội thoại có nhiều tin nhắn user – không phải chat của job" };
    const want = this.normText(expect.prompt).slice(0, 200);
    if (!want || !this.normText(users[0].text).startsWith(want)) return { ok: false, reason: "tin nhắn đầu không phải prompt của job" };
    let after = expect.created_after;
    if (typeof after === "string" && !/^\d+(\.\d+)?$/.test(after)) after = Date.parse(after) / 1000;
    const ct = Date.parse(conv.createdAt || users[0].createdAt) / 1000;
    if (after && !(ct >= Number(after) - 120)) return { ok: false, reason: "hội thoại tạo trước khi job chạy" };
    return { ok: true, reason: null };
  },

  async deleteConversation(cid, expect) {
    if (!cid || !this.UUID_RE.test(String(cid))) throw new Error("từ chối xoá: thiếu/sai conversation_id");
    if (!expect || String(expect.conversation_id) !== String(cid)) throw new Error("từ chối xoá: thiếu thông tin đối chiếu job");
    const g = await this.trpcQuery("conversations.get", { id: cid });
    if (!g.ok && /NOT_FOUND/.test(JSON.stringify(g.error || ""))) return true; // đã xoá
    if (!g.ok && (g.status === 429 || g.status >= 500)) throw new Error("tạm lỗi đọc chat MAI HTTP " + g.status + " – sẽ thử lại");
    if (!g.ok || !g.data) throw new Error("từ chối xoá: không đọc được chat MAI HTTP " + g.status);
    const msgs = await this.getMessages(cid);
    const v = this.verifyOwnership(g.data, msgs, expect);
    if (!v.ok) throw new Error("từ chối xoá: " + v.reason);
    const d = await this.trpcMutate("conversations.delete", { id: cid });
    if (!d.ok) throw new Error("xoá chat MAI lỗi HTTP " + d.status);
    return true;
  },

  /** Chọn model theo tên hiển thị (vd "MAI-Image-2.6-Flash") hoặc id (vd "mai-image-2-6-flash"). */
  modelLabel(want) {
    const w = String(want || "").trim();
    if (!w) return null;
    if (/^mai-image-/i.test(w) && !/\./.test(w)) {
      const m = w.toLowerCase().match(/^mai-image-(\d+)-(\d+)(-.+)?$/);
      if (m) return "MAI-Image-" + m[1] + "." + m[2] + (m[3] ? m[3].replace(/-([a-z])/g, (_x, c) => "-" + c.toUpperCase()) : "");
    }
    return w;
  },
  async selectModel(want) {
    const label = this.modelLabel(want);
    if (!label) return null;
    const btn = document.querySelector('button[aria-label^="Model:"]');
    if (!btn) throw new Error("MAI: không thấy nút chọn model");
    if (this.normText(btn.innerText).toLowerCase() === label.toLowerCase()) return label;
    btn.click();
    const opts = await this.waitFor(() => { const o = [...document.querySelectorAll('[role="option"]')]; return o.length ? o : null; }, 5000, 300);
    const names = (opts || []).map((o) => this.normText(o.innerText));
    const hit = (opts || []).find((o) => this.normText(o.innerText).toLowerCase() === label.toLowerCase());
    if (!hit) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      throw new Error("MAI: không có model '" + label + "' (có: " + names.join(", ") + ")");
    }
    hit.click();
    await this.sleep(800);
    if (this.normText(btn.innerText).toLowerCase() !== label.toLowerCase()) throw new Error("MAI: chọn model '" + label + "' không thành công");
    return label;
  },

  async findOwnConversation(prompt, preIds, t0) {
    const fromUrl = this.chatIdFromUrl(location.href);
    const items = (await this.listConversations()) || [];
    const cands = items.filter((c) => !preIds.has(c.id) && Date.parse(c.createdAt) >= t0 - 60000);
    if (fromUrl && !cands.some((c) => c.id === fromUrl) && !preIds.has(fromUrl)) cands.unshift({ id: fromUrl });
    const want = this.normText(prompt).slice(0, 200);
    for (const c of cands) {
      const msgs = await this.getMessages(c.id);
      if (!Array.isArray(msgs)) continue;
      const u = msgs.filter((m) => m.senderType === "user")[0];
      if (u && this.normText(u.text).startsWith(want)) return c.id;
    }
    return null;
  },

  async fetchArtifact(art) {
    const url = "/api/artifacts/" + art.mediaUrl.split("/").map(encodeURIComponent).join("/").replace(/%40/g, "@");
    const r = await fetch(url, { credentials: "include" });
    if (!r.ok) throw new Error("MAI: tải ảnh gốc HTTP " + r.status);
    const blob = await r.blob();
    let w = null, h = null;
    try { const bm = await createImageBitmap(blob); w = bm.width; h = bm.height; bm.close && bm.close(); } catch { /* không đọc được kích thước */ }
    return { base64: await this.blobToB64(blob), mime: blob.type || art.mimeType || "image/png", width: w, height: h,
      file_id: art.id, file_name: art.mediaUrl.split("/").pop(), source: "artifact" };
  },

  async run(job, report) {
    const t0 = Date.now();
    const timeoutMs = Math.max(60, Math.min(job.timeout_s || 300, 900)) * 1000;
    report("progress", { stage: "loading" });
    if (!(await this.waitFor(() => this.textarea(), 60000, 500))) {
      const p = this.pageProblem(document.body.innerText);
      throw new Error(p || "MAI: không thấy ô nhập prompt");
    }
    await this.sleep(1500);
    if (this.chatIdFromUrl(location.href)) throw new Error("MAI: tab không ở chat mới – huỷ để không ghi vào chat khác");
    const pre = await this.listConversations();
    if (!pre) throw new Error(this.pageProblem(document.body.innerText) || "MAI: không đọc được danh sách chat (chưa đăng nhập?)");
    const preIds = new Set(pre.map((c) => c.id));
    const model = job.model ? await this.selectModel(job.model) : null;
    let attached = 0;
    if (job.images && job.images.length) { report("progress", { stage: "uploading" }); attached = await this.attachImages(job.images); }
    this.setPrompt(job.prompt);
    const btn = await this.waitFor(() => { const b = this.sendButton(); return b && !b.disabled ? b : null; }, 60000, 700);
    if (!btn) throw new Error("MAI: nút Send không bật");
    report("progress", { stage: "sending" });
    btn.click();
    let cid = null, res = null;
    const mk = (msg) => { const e = new Error(msg); e.conversation_id = cid; e.conversation_url = cid ? location.href : null; return e; };
    while (Date.now() - t0 < timeoutMs) {
      await this.sleep(this.POLL_MS + Math.floor(Math.random() * 1000));
      if (!cid) {
        cid = await this.findOwnConversation(job.prompt, preIds, t0);
        if (cid) { this._cid = cid; report("progress", { stage: "generating", conversation_id: cid, conversation_url: location.href, conv_fresh: true }); }
        else {
          const p = this.pageProblem((document.body.innerText || "").slice(-3000));
          if (p && Date.now() - t0 > 15000) throw mk(p);
          continue;
        }
      }
      const msgs = await this.getMessages(cid);
      res = this.assessMessages(msgs);
      if (res.done) break;
    }
    if (!res || !res.done) throw mk(`MAI: quá ${Math.round(timeoutMs / 1000)}s chưa có ảnh`);
    if (res.error) throw mk(res.error);
    report("progress", { stage: "downloading" });
    const images = [await this.fetchArtifact(res.artifact)];
    return { conversation_id: cid, conversation_url: location.href, conv_fresh: true, images, model,
      elapsed_ms: Date.now() - t0, ref_expected: (job.images || []).length, ref_uploaded: res.refs != null ? res.refs : attached };
  },

  init() {
    if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.id || window.top !== window) return;
    const send = (type, data) => chrome.runtime.sendMessage(Object.assign({ type }, data)).catch(() => null);
    chrome.runtime.onMessage.addListener((msg, _s, reply) => {
      if (msg && msg.type === "imagegen-delete") {
        this.deleteConversation(msg.conversation_id, msg.expect).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: String(e.message || e) }));
        return true;
      }
    });
    send("imagegen-hello", {}).then(async (resp) => {
      if (!resp || !resp.mode) return;
      if (resp.mode === "delete") {
        let ok = true, err = null;
        try { await this.deleteConversation(resp.conversation_id, resp.expect); } catch (e) { ok = false; err = String(e.message || e); }
        send("imagegen-deleted", { job_id: resp.job_id, ok, error: err });
        return;
      }
      if (resp.mode !== "run" || !resp.job) return;
      const job = resp.job;
      const report = (kind, data) => send("imagegen-progress", { job_id: job.job_id, data });
      try {
        await send("imagegen-result", { job_id: job.job_id, data: await this.run(job, report) });
      } catch (e) {
        await send("imagegen-result", { job_id: job.job_id, data: {
          error: String((e && e.message) || e), conversation_id: (e && e.conversation_id) || this._cid || null,
          conversation_url: (e && e.conversation_url) || null } });
      }
    });
  },
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = MaiImageGen;
} else {
  MaiImageGen.init();
}

/**
 * TodBotAgent – ChatGPT ImageGen worker (content script, v1.4.0)
 *
 * Tab do background mở cho 1 job: tạo hội thoại MỚI, dán ảnh tham chiếu + prompt, gửi,
 * chờ ảnh tạo xong (qua API hội thoại mà chính giao diện ChatGPT dùng), tải ẢNH GỐC
 * (files/download -> download_url), gửi về background -> bridge.
 * Studio giữ hội thoại và chỉ đóng đúng tab của job sau khi xử lý kết quả.
 */
const ChatGPTImageGen = {
  POLL_MS: 5000,
  POLL_JITTER_MS: 2000,
  FIRST_POLL_MS: 20000, // ảnh mất >=40s: chưa cần poll ngay sau khi gửi
  BACKOFF_KEY: "todbot_ig_backoff_until", // localStorage chung mọi tab chatgpt.com -> cùng lùi khi bị 429
  STABLE_POLLS: 2,
  API_POLL_MS: 30000, // gọi GET hội thoại tối đa 1 lần/30s/tab (tránh 429)

  /** Lấy tất cả ảnh tạo sinh (tool message, image_asset_pointer) trong JSON hội thoại. */
  extractImageParts(conv) {
    const out = [];
    if (!conv || !conv.mapping) return out;
    const nodes = Object.values(conv.mapping).filter((n) => n && n.message);
    nodes.sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0));
    for (const n of nodes) {
      const m = n.message;
      if (!m.author || m.author.role === "user") continue;
      const parts = (m.content && m.content.parts) || [];
      for (const p of parts) {
        if (!p || typeof p !== "object" || p.content_type !== "image_asset_pointer") continue;
        const ptr = String(p.asset_pointer || "");
        const fileId = ptr.replace(/^[a-z-]+:\/\//, "");
        if (!fileId) continue;
        const meta = p.metadata || {};
        out.push({
          file_id: fileId,
          width: p.width || null,
          height: p.height || null,
          status: m.status || null,
          title: (m.metadata && m.metadata.image_gen_title) || null,
          gen_id: (meta.generation && meta.generation.gen_id) || null,
          placeholder: !!meta.is_no_auth_placeholder,
        });
      }
    }
    // bỏ trùng file_id
    const seen = new Set();
    return out.filter((x) => (seen.has(x.file_id) ? false : (seen.add(x.file_id), true)));
  },

  /** Text trả lời cuối của assistant (dùng để báo lỗi khi ChatGPT không tạo ảnh). */
  lastAssistantText(conv) {
    if (!conv || !conv.mapping) return { text: "", endTurn: false, status: null };
    const nodes = Object.values(conv.mapping).filter((n) => n && n.message && n.message.author &&
      n.message.author.role === "assistant" && n.message.content && n.message.content.content_type === "text");
    nodes.sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0));
    const last = nodes[nodes.length - 1];
    if (!last) return { text: "", endTurn: false, status: null };
    const m = last.message;
    const text = (m.content.parts || []).filter((x) => typeof x === "string").join("\n").trim();
    return { text, endTurn: m.end_turn === true, status: m.status || null };
  },

  /** Dấu hiệu đang bận trên giao diện (nút Stop, "Creating image 42%"...). */
  busyFromDom(doc) {
    doc = doc || document;
    const stopButtons = doc.querySelectorAll('[data-testid="stop-button"], button[aria-label="Stop streaming"], button[aria-label*="Stop"], button[aria-label^="Dừng"]');
    if ([...stopButtons].some((button) => this.visible(button))) return true;
    const main = doc.querySelector("main") || doc.body;
    const tail = ((main && main.innerText) || "").slice(-600);
    return /(Creating image|Generating image|Sketching|Adding details|Making it|Đang tạo (ảnh|hình))/i.test(tail) ||
      /\n\s*\d{1,2}%\s*\n/.test(tail);
  },

  /**
   * Quyết định trạng thái sau mỗi lần poll.
   * state: {lastKey, stable}; trả về {done, error, state, images}
   */
  assess(conv, busy, state) {
    state = state || { lastKey: "", stable: 0 };
    const imgs = this.extractImageParts(conv).filter((i) => !i.placeholder &&
      (i.status === null || i.status === "finished_successfully"));
    const txt = this.lastAssistantText(conv);
    const key = imgs.map((i) => i.file_id).join(",") + "|" + txt.text.length;
    state = { lastKey: key, stable: key === state.lastKey && !busy ? state.stable + 1 : 0 };
    if (imgs.length > 0 && state.stable >= this.STABLE_POLLS) {
      return { done: true, error: null, state, images: imgs.slice(-1) };
    }
    if (imgs.length === 0 && txt.endTurn && txt.text && !busy && state.stable >= this.STABLE_POLLS + 1) {
      return { done: true, error: "ChatGPT không tạo ảnh, trả lời: " + txt.text.slice(0, 400), state, images: [] };
    }
    return { done: false, error: null, state, images: imgs };
  },

  CONV_ID_RE: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,

  normText(t) { return String(t || "").replace(/\s+/g, " ").trim(); },

  /** Các tin nhắn của user trong hội thoại: text + số ảnh đính kèm. */
  userMessages(conv) {
    if (!conv || !conv.mapping) return [];
    const nodes = Object.values(conv.mapping).filter((n) => n && n.message && n.message.author && n.message.author.role === "user");
    nodes.sort((a, b) => (a.message.create_time || 0) - (b.message.create_time || 0));
    return nodes.map((n) => {
      const m = n.message;
      const parts = (m.content && m.content.parts) || [];
      const text = parts.filter((x) => typeof x === "string").join("\n");
      const ptrs = parts.filter((x) => x && typeof x === "object" && x.content_type === "image_asset_pointer").length;
      const att = ((m.metadata && m.metadata.attachments) || []).length;
      return { text, images: Math.max(ptrs, att), create_time: m.create_time || null };
    });
  },

  /**
   * Bảo vệ xoá: chỉ xoá khi hội thoại chắc chắn do chính job tạo ra.
   * expect = {conversation_id, prompt, created_after (epoch s)}
   */
  verifyOwnership(conv, expect) {
    if (!expect || !expect.conversation_id || !this.CONV_ID_RE.test(String(expect.conversation_id))) return { ok: false, reason: "conversation_id không hợp lệ/thiếu" };
    if (!conv) return { ok: false, reason: "không đọc được hội thoại" };
    const cid = conv.conversation_id || conv.id;
    if (cid && String(cid) !== String(expect.conversation_id)) return { ok: false, reason: "id hội thoại không khớp" };
    const want = this.normText(expect.prompt).slice(0, 200);
    if (!want) return { ok: false, reason: "thiếu prompt để đối chiếu" };
    const users = this.userMessages(conv);
    if (!users.length) return { ok: false, reason: "hội thoại không có tin nhắn user" };
    if (users.length > 3) return { ok: false, reason: "hội thoại có nhiều tin nhắn user – không phải chat của job" };
    if (!this.normText(users[0].text).startsWith(want)) return { ok: false, reason: "tin nhắn đầu không phải prompt của job" };
    const ct = Number(conv.create_time || users[0].create_time || 0);
    let after = expect.created_after;
    if (typeof after === "string" && !/^\d+(\.\d+)?$/.test(after)) after = Date.parse(after) / 1000;
    if (after && !(ct >= Number(after) - 120)) return { ok: false, reason: "hội thoại tạo trước khi job chạy" };
    return { ok: true, reason: null };
  },

  // ---------------- browser-only phần dưới ----------------
  sleep(ms) { return new Promise((r) => setTimeout(r, ms)); },

  async waitFor(fn, timeoutMs, stepMs = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try { const v = await fn(); if (v) return v; } catch { /* thử lại */ }
      await this.sleep(stepMs);
    }
    return null;
  },

  async token() {
    if (this._tok && Date.now() - this._tokAt < 5 * 60 * 1000) return this._tok;
    const r = await fetch("/api/auth/session", { credentials: "include" });
    const j = await r.json();
    if (!j || !j.accessToken) throw new Error("ChatGPT chưa đăng nhập");
    this._tok = j.accessToken; this._tokAt = Date.now();
    return this._tok;
  },

  async api(path, opts = {}) {
    const tok = await this.token();
    const headers = Object.assign({ Authorization: "Bearer " + tok }, opts.headers || {});
    return fetch(path, Object.assign({ credentials: "include" }, opts, { headers }));
  },

  /** file_id của ảnh do ChatGPT tạo, lấy từ src <img> (dùng khi API hội thoại bị 429). */
  fileIdFromSrc(src) {
    const m = String(src || "").match(/\/backend-api\/(?:estuary\/content|files\/download)[^#]*?[?&/]id=(file[_-][A-Za-z0-9_-]+)/) ||
      String(src || "").match(/\/backend-api\/files\/(file[_-][A-Za-z0-9_-]+)\/download/);
    return m ? m[1] : null;
  },

  /** Dự phòng khi API hội thoại bị giới hạn: đọc ảnh kết quả + số ảnh tham chiếu từ DOM của chính tab job. */
  domSnapshot(doc) {
    doc = doc || document;
    const out = { images: [], userImages: 0 };
    const seen = new Set();
    const userSeen = new Set();
    for (const im of doc.querySelectorAll("img")) {
      const src = im.currentSrc || im.src;
      const inUser = !!im.closest('[data-message-author-role="user"]') || /^User attachment$/i.test(im.alt || '');
      if (inUser) { if ((im.naturalWidth || 0) >= 32 && !userSeen.has(src)) {out.userImages++;userSeen.add(src);} continue; }
      const generated = /^Generated image\s*\d*$/i.test(im.alt || '');
      const fid = this.fileIdFromSrc(src) || (generated && src.startsWith('blob:https://chatgpt.com/') ? 'dom:'+src : null);
      if (!fid || seen.has(fid) || !im.complete || Math.min(im.naturalWidth || 0, im.naturalHeight || 0) < 256) continue;
      seen.add(fid);
      out.images.push({ file_id: fid, src: im.currentSrc || im.src, width: im.naturalWidth, height: im.naturalHeight, title: im.alt || null, from_dom: true });
    }
    out.images = out.images.slice(-1);
    return out;
  },

  /** Thời gian chờ khi bị 429/5xx: theo Retry-After (giây), tối thiểu 15s, cộng jitter. */
  backoffMs(status, retryAfter, attempt = 0) {
    const ra = Number(retryAfter);
    const base = Number.isFinite(ra) && ra > 0 ? ra * 1000 : 0;
    const min = status === 429 ? 15000 : 8000;
    return Math.min(120000, Math.max(base, min * Math.pow(1.5, attempt))) + Math.floor(Math.random() * 3000);
  },

  sharedBackoffLeft() {
    try { return Math.max(0, Number(localStorage.getItem(this.BACKOFF_KEY) || 0) - Date.now()); } catch { return 0; }
  },
  setSharedBackoff(ms) {
    try {
      const until = Date.now() + ms;
      if (until > Number(localStorage.getItem(this.BACKOFF_KEY) || 0)) localStorage.setItem(this.BACKOFF_KEY, String(until));
    } catch { /* bỏ qua */ }
  },

  /** GET có tôn trọng 429 (lùi chung giữa các tab). Trả {ok,status,json}. */
  async apiGetJson(path, attempt = 0) {
    const wait = this.sharedBackoffLeft();
    if (wait) await this.sleep(wait);
    const r = await this.api(path);
    if (r.status === 429 || r.status >= 500) {
      this.setSharedBackoff(this.backoffMs(r.status, r.headers.get("retry-after"), attempt));
      return { ok: false, status: r.status, json: null };
    }
    return { ok: r.ok, status: r.status, json: r.ok ? await r.json() : null };
  },

  visible(el) {
    if(!el||!el.getClientRects().length)return false;
    const rect=el.getBoundingClientRect();
    return rect.width>0&&rect.height>0&&getComputedStyle(el).visibility!=='hidden'&&!el.closest('[inert],[aria-hidden="true"]');
  },

  editor() {
    const prompt = document.querySelector('#prompt-textarea[contenteditable="true"]');
    if (this.visible(prompt)) return prompt;
    const editors=[...document.querySelectorAll('div.ProseMirror[contenteditable="true"], div[role="textbox"][contenteditable="true"]')].filter(e=>this.visible(e));
    const sendSelector='[data-testid="send-button"], #composer-submit-button, button[aria-label="Send"], button[aria-label="Send prompt"], button[aria-label="Gửi"]';
    return editors.find(e=>e.closest('form')?.querySelector(sendSelector))||
      editors.find(e=>e.closest('main') && (e===document.activeElement||e.contains(document.activeElement)))||
      editors.find(e=>e.closest('main'))||editors.at(-1)||null;
  },

  composerText() {
    const editor = this.editor();
    if (!editor) return "";
    const copy = editor.cloneNode(true);
    copy.querySelectorAll('[contenteditable="false"], [data-system-hint-type]').forEach((node) => node.remove());
    const text = (copy.textContent || "").trim();
    const placeholders = [editor.getAttribute('data-placeholder'), editor.getAttribute('aria-placeholder'),
      editor.querySelector('[data-placeholder]')?.getAttribute('data-placeholder')];
    return placeholders.some((placeholder) => placeholder?.trim() === text) ? "" : text;
  },

  async ensureTextMode() {
    await this.ensureChatMode();
    await this.sleep(1200);
    await this.waitFor(() => this.editor(), 15000, 250);
    if (!this.imageModeSelected()) return;
    const hint = this.editor()?.querySelector('[data-system-hint-type="picture_v2"]');
    const root = hint?.parentElement || this.editor();
    const close = [...(root?.querySelectorAll('button, [role="button"]') || [])].find((button) =>
      /^(?:close|remove|dismiss|x[oó]a|gỡ|đóng|bỏ)/i.test((button.getAttribute('aria-label') || button.getAttribute('title') || "").trim()));
    if (!close) throw new Error('ChatGPT đang bật Tạo ảnh nhưng không thấy nút tắt chế độ này');
    close.click();
    if (!await this.waitFor(() => !this.imageModeSelected(), 5000, 250)) {
      throw new Error('ChatGPT không tắt được chế độ Tạo ảnh để trả lời văn bản');
    }
  },

  sendButton() {
    return [...document.querySelectorAll('[data-testid="send-button"], #composer-submit-button, button[aria-label="Send"], button[aria-label="Send prompt"], button[aria-label="Gửi"]')].filter(b=>this.visible(b)).at(-1)||null;
  },

  imageModeSelected() { return !!this.editor()?.querySelector('[data-system-hint-type="picture_v2"]'); },

  async ensureImageMode({allowPromptFallback=false}={}) {
    if(this.imageModeSelected())return {strategy:'tool'};
    const buttons=()=>[...document.querySelectorAll('button,[role="menuitem"]')].filter(b=>this.visible(b));
    for(let attempt=0;attempt<2;attempt++){
      const tools=buttons().find(b=>/^(?:Add files and more|Thêm tệp và các công cụ khác|Thêm tệp và hơn thế nữa|Công cụ)$/i.test((b.getAttribute('aria-label')||b.innerText||'').trim()));
      if(tools){
        if(tools.getAttribute('aria-expanded')!=='true')tools.click();
        const create=await this.waitFor(()=>buttons().find(b=>/^(?:Create image|Create an image|Tạo ảnh|Tạo hình ảnh)(?:\s|$)/i.test((b.innerText||b.getAttribute('aria-label')||'').trim())),5000,250);
        if(create){
          if(create.disabled||create.getAttribute('aria-disabled')==='true')throw new Error('Công cụ Tạo ảnh bị vô hiệu hóa; cần kiểm tra tài khoản ChatGPT');
          create.click();
          if(await this.waitFor(()=>this.imageModeSelected(),5000,250))return {strategy:'tool'};
        }
      }
      document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',code:'Escape',bubbles:true}));
      await this.sleep(350);
    }
    if(allowPromptFallback)return {strategy:'explicit_request'};
    throw new Error('ChatGPT chưa có công cụ Tạo ảnh trong menu; chưa gửi yêu cầu');
  },

  async ensureChatMode() {
    const bs = [...document.querySelectorAll("button")];
    const chat = bs.find((b) => /^chat$/i.test((b.innerText || "").trim()) &&
      bs.some((w) => w.parentElement === b.parentElement && /^work$/i.test((w.innerText || "").trim())));
    if (!chat) return;
    const on = chat.getAttribute("aria-pressed") === "true" || chat.getAttribute("aria-selected") === "true" || chat.getAttribute("data-state") === "active";
    if (!on) { chat.click(); await this.sleep(1200); }
  },

  b64ToFile(img, i) {
    const bin = atob(img.base64);
    const u8 = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) u8[k] = bin.charCodeAt(k);
    return new File([u8], img.name || `ref${i + 1}.png`, { type: img.mime || "image/png" });
  },

  composerPreviewCount() {
    const form = (this.editor() && this.editor().closest("form")) || document;
    return [...form.querySelectorAll("img")].filter((i) => /^(blob:|data:image|https:)/.test(i.src || "") && !(i.closest("button") && (i.width || 0) < 30)).length;
  },

  async attachImages(images) {
    if (!images || !images.length) return;
    const ed = await this.waitFor(() => this.editor(), 15000, 250);
    if (!ed) throw new Error("Không tìm thấy ô nhập ChatGPT để đính kèm ảnh");
    const base = this.composerPreviewCount();
    const files = images.map((im, i) => this.b64ToFile(im, i));
    // 1) dán (paste) – cách giao diện xử lý Ctrl+V ảnh
    const dt = new DataTransfer();
    files.forEach((f) => dt.items.add(f));
    ed.focus();
    ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    let ok = await this.waitFor(() => this.composerPreviewCount() >= base + files.length, 20000, 700);
    if (!ok) {
      // 2) dự phòng: input[type=file]
      const inp = [...document.querySelectorAll('input[type="file"]')].find((x) => x.multiple && /image/.test(x.accept || "")) ||
        document.querySelector('input[type="file"]');
      if (inp) {
        const dt2 = new DataTransfer();
        const alreadyAttached=Math.max(0,this.composerPreviewCount()-base);
        files.slice(alreadyAttached).forEach((f) => dt2.items.add(f));
        inp.files = dt2.files;
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        ok = await this.waitFor(() => this.composerPreviewCount() >= base + files.length, 20000, 700);
      }
    }
    if (!ok) throw new Error("Không đính kèm được ảnh tham chiếu vào ChatGPT");
  },

  async typePrompt(text) {
    const want = String(text || "").trim();
    if (!want) throw new Error("Prompt rỗng");
    const ed = await this.waitFor(() => this.editor(), 15000, 250);
    if (!ed) throw new Error("Không tìm thấy ô nhập ChatGPT để nhập prompt");
    ed.focus();
    if (document.activeElement !== ed && !ed.contains(document.activeElement)) {
      throw new Error('Không focus được ô soạn ChatGPT; chưa thay nội dung cũ');
    }
    const imageMode=this.imageModeSelected();
    if(imageMode){
      // Select All would delete ChatGPT's non-editable Create image tool pill.
      const range=document.createRange();range.selectNodeContents(ed);range.collapse(false);
      const selection=window.getSelection();selection.removeAllRanges();selection.addRange(range);
    }else{
      document.execCommand("selectAll", false, null);
      document.execCommand("delete", false, null);
    }
    document.execCommand("insertText", false, text);
    await this.sleep(400);
    const wantNorm = this.normText(want);
    const wantCompact = wantNorm.replace(/\s+/g, "");
    const matchesPrompt = (val) => {
      const actual = this.normText(val);
      if (imageMode) return actual.includes(wantNorm) || actual.replace(/\s+/g, "").includes(wantCompact);
      return actual === wantNorm || (actual.replace(/\s+/g, "") === wantCompact && Math.abs(actual.length - wantNorm.length) <= 40);
    };
    if (!matchesPrompt(ed.innerText)) {
      if (!imageMode) {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
      ed.dispatchEvent(new ClipboardEvent("paste", { clipboardData: (() => { const d = new DataTransfer(); d.setData("text/plain", text); return d; })(), bubbles: true, cancelable: true }));
      await this.sleep(400);
    }
    const actual = this.normText(this.editor()?.innerText);
    if (!matchesPrompt(actual)) {
      throw new Error("Nội dung ô soạn không khớp prompt; chưa gửi yêu cầu");
    }
    if(imageMode&&!this.imageModeSelected())throw new Error('Chế độ Tạo ảnh bị mất khi nhập prompt; chưa gửi yêu cầu');
  },

  convIdFromUrl() {
    const m = location.pathname.match(/\/c\/([0-9a-f-]{20,})/i);
    return m ? m[1] : null;
  },

  async blobToB64(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(",")[1]);
      fr.onerror = () => rej(new Error("FileReader lỗi"));
      fr.readAsDataURL(blob);
    });
  },

  async downloadOriginal(cid, img) {
    const r = await this.api(`/backend-api/files/download/${encodeURIComponent(img.file_id)}?conversation_id=${encodeURIComponent(cid)}&inline=false`);
    if (!r.ok) throw new Error("files/download HTTP " + r.status);
    const j = await r.json();
    if (!j.download_url) throw new Error("không có download_url");
    const ir = await fetch(j.download_url, { credentials: "include" });
    if (!ir.ok) throw new Error("tải ảnh HTTP " + ir.status);
    const blob = await ir.blob();
    return { base64: await this.blobToB64(blob), mime: blob.type || j.mime_type || "image/png", width: img.width, height: img.height, title: img.title, file_id: img.file_id, file_name: j.file_name || null };
  },

  async run(job, report) {
    if(job.collect_only)return this.collectExisting(job,report);
    const t0 = Date.now();
    const timeoutMs = Math.max(60, Math.min(job.timeout_s || 300, 900)) * 1000;
    report("progress", { stage: "loading" });
    const ed = await this.waitFor(() => this.editor(), 60000, 500);
    if (!ed) throw new Error("Không thấy ô nhập chat (ChatGPT chưa tải xong hoặc chưa đăng nhập)");
    await this.sleep(1500);
    await this.ensureChatMode();
    try { this.editor().focus(); } catch { /* bỏ qua */ }
    this._cid = null;
    const preCid = this.convIdFromUrl();
    if (preCid) throw new Error("Tab không ở trang chat mới (đang ở hội thoại cũ) – huỷ để không ghi vào chat khác");
    report('progress',{stage:'selecting_image_mode'});
    const explicitRequest=/^(?:Create exactly ONE finished image now using image generation|Edit the attached source image now using image generation)/.test(job.prompt||'')&&String(job.prompt).includes('[VISUAL DESIGN BRIEF]');
    const imageMode=job.image_mode_strategy==='explicit_request'&&explicitRequest?{strategy:'explicit_request'}:await this.ensureImageMode({allowPromptFallback:explicitRequest});
    report('progress',{stage:'selecting_image_mode',image_mode_strategy:imageMode.strategy});
    if (job.images && job.images.length) {
      report("progress", { stage: "uploading" });
      await this.attachImages(job.images);
    }
    await this.typePrompt(job.prompt);
    report("progress", { stage: "sending" });
    const btn = await this.waitFor(() => { const b = this.sendButton(); return b && !b.disabled ? b : null; }, 120000, 700);
    if (!btn) throw new Error("Nút Gửi không bật (ảnh tham chiếu chưa tải lên xong?)");
    const sending = await report("progress", { stage: "sending" });
    if (sending?.body?.status !== "running" || !btn.isConnected || btn.disabled) {
      throw new Error("Job đã dừng hoặc không thể xác nhận trạng thái trước khi gửi");
    }
    btn.click();
    const cid = await this.waitFor(() => { const c = this.convIdFromUrl(); return c && c !== preCid && this.CONV_ID_RE.test(c) ? c : null; }, 60000, 500);
    if (!cid) throw new Error("ChatGPT không tạo hội thoại mới (có thể bị giới hạn)");
    this._cid = cid;
    const url = location.origin + "/c/" + cid;
    report("progress", { stage: "generating", conversation_id: cid, conversation_url: url, conv_fresh: true });
    let st = null, res = null, lastConv = null, limited = 0, domSt = { key: "", stable: 0 }, domRefs = null, lastApiAt = 0;
    await this.sleep(this.FIRST_POLL_MS);
    while (Date.now() - t0 < timeoutMs) {
      let conv = null;
      // Đang trong thời gian backoff chung (429): không gọi API, chỉ đọc DOM để không làm giới hạn kéo dài thêm.
      // Ưu tiên DOM (không tốn request). API hội thoại chỉ gọi thưa (API_POLL_MS) hoặc khi DOM đã thấy ảnh ổn định,
      // và không gọi khi đang trong backoff chung (429) để giới hạn không kéo dài thêm.
      const domPeek = this.domSnapshot(document);
      const domKey = domPeek.images.map(i=>i.file_id).join('|');
      domSt = {key:domKey,stable:domKey&&domKey===domSt.key&&!this.busyFromDom(document)?domSt.stable+1:0};
      if(domPeek.images.length&&domSt.stable>=this.STABLE_POLLS){res={done:true,error:null,images:domPeek.images};domRefs=domPeek.userImages;lastConv=null;break;}
      const domReady = domPeek.images.length > 0 && domSt.stable >= this.STABLE_POLLS - 1;
      const apiDue = Date.now() - lastApiAt >= this.API_POLL_MS || domReady;
      if (!apiDue || (limited && this.sharedBackoffLeft() > 0)) { /* bỏ qua API lượt này */ } else try {
        lastApiAt = Date.now();
        const r = await this.apiGetJson("/backend-api/conversation/" + cid, limited);
        if (r.ok) { conv = r.json; limited = 0; } else if (r.status === 429) limited++;
      } catch { /* mạng chập chờn: poll lại */ }
      if (!conv) {
        // DOM stability was already checked above, once for this poll.
        await this.sleep(this.POLL_MS);
        continue;
      }
      lastConv = conv;
      res = this.assess(conv, this.busyFromDom(document), st);
      st = res.state;
      if (res.done) break;
      await this.sleep(this.POLL_MS);
    }
    if (!res || !res.done) {
      const e = new Error(`Quá ${Math.round(timeoutMs / 1000)}s chưa tạo xong ảnh`);
      e.conversation_id = cid; e.conversation_url = url; throw e;
    }
    if (res.error) { const e = new Error(res.error); e.conversation_id = cid; e.conversation_url = url; throw e; }
    report("progress", { stage: "downloading" });
    const images = [];
    for (const im of res.images) {
      if(im.from_dom&&im.src?.startsWith('blob:')){
        const r=await fetch(im.src);if(!r.ok)throw new Error('Không tải được ảnh kết quả từ trang');
        const blob=await r.blob();images.push({base64:await this.blobToB64(blob),mime:blob.type||'image/png',width:im.width,height:im.height,via:'visible-dom'});continue;
      }
      try { images.push(await this.downloadOriginal(cid, im)); }
      catch (e) {
        if (!im.src) throw e;
        // files/download bị giới hạn: tải thẳng ảnh gốc mà trang đang hiển thị (estuary content = bản gốc).
        const r = await fetch(im.src, { credentials: "include" });
        if (!r.ok) throw new Error(String(e.message || e) + "; tải ảnh từ trang HTTP " + r.status);
        const blob = await r.blob();
        images.push({ base64: await this.blobToB64(blob), mime: blob.type || "image/png", width: im.width, height: im.height, title: im.title, file_id: im.file_id, file_name: null, via: "dom" });
      }
    }
    const u = lastConv ? this.userMessages(lastConv)[0] : (domRefs != null ? { images: domRefs } : null);
    return { conversation_id: cid, conversation_url: url, conv_fresh: true, images, elapsed_ms: Date.now() - t0,
      ref_expected: (job.images || []).length, ref_uploaded: u ? u.images : null };
  },

  async collectExisting(job,report){
    const cid=this.convIdFromUrl();
    if(cid!==job.conversation_id||!this.CONV_ID_RE.test(cid||''))throw new Error('Từ chối thu kết quả: sai hội thoại');
    this._cid=cid;
    const expected=(job.images||[]).length;
    const snapshot=await this.waitFor(()=>{
      const d=this.domSnapshot(document);
      const text=this.normText(document.body.innerText);
      return d.images.length===1&&d.userImages===expected&&!this.busyFromDom(document)&&text.includes(this.normText(job.prompt).slice(0,200))?d:null;
    },60000,1000);
    if(!snapshot)throw new Error('Chưa xác nhận được ảnh kết quả, ảnh tham chiếu và prompt trong hội thoại cũ');
    report('progress',{stage:'downloading',conversation_id:cid,conv_fresh:true});
    const im=snapshot.images[0];const response=await fetch(im.src,{credentials:'include'});
    if(!response.ok)throw new Error('Không tải được ảnh kết quả đã có');
    const blob=await response.blob();
    return {conversation_id:cid,conversation_url:location.href,conv_fresh:true,ref_uploaded:snapshot.userImages,images:[{base64:await this.blobToB64(blob),mime:blob.type||'image/png',width:im.width,height:im.height,via:'collect-existing'}]};
  },

  async deleteConversation(cid, expect) {
    if (!cid || !this.CONV_ID_RE.test(String(cid))) throw new Error("từ chối xoá: thiếu/sai conversation_id");
    if (!expect || String(expect.conversation_id) !== String(cid)) throw new Error("từ chối xoá: thiếu thông tin đối chiếu job");
    let g = null;
    for (let a = 0; a < 4; a++) {
      g = await this.apiGetJson("/backend-api/conversation/" + encodeURIComponent(cid), a);
      if (g.status !== 429 && g.status < 500) break;
    }
    if (g.status === 404) return true; // đã xoá trước đó
    // Lỗi tạm (429/5xx): KHÔNG xoá, báo lỗi thường để bridge thử lại sau (không phải "từ chối").
    if (g.status === 429 || g.status >= 500) throw new Error("tạm lỗi đọc hội thoại HTTP " + g.status + " – sẽ thử lại");
    if (!g.ok) throw new Error("từ chối xoá: không đọc được hội thoại HTTP " + g.status);
    const v = this.verifyOwnership(g.json, expect);
    if (!v.ok) throw new Error("từ chối xoá: " + v.reason);
    const r = await this.api("/backend-api/conversation/" + encodeURIComponent(cid), {
      method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ is_visible: false }),
    });
    if (!r.ok) throw new Error("PATCH HTTP " + r.status);
    return true;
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
      window.__todbotImageGenTab = true;
      if (resp.mode === "delete") {
        let ok = true, err = null;
        try { await this.waitFor(() => this.editor(), 30000, 500); await this.deleteConversation(resp.conversation_id, resp.expect); } catch (e) { ok = false; err = String(e.message || e); }
        send("imagegen-deleted", { job_id: resp.job_id, ok, error: err });
        return;
      }
      if (resp.mode !== "run" || !resp.job) return;
      const job = resp.job;
      const report = (kind, data) => send("imagegen-progress", { job_id: job.job_id, data });
      try {
        const out = job.image_task === "chat" ? await this.runText(job, send) : await this.run(job, report);
        await send("imagegen-result", { job_id: job.job_id, data: out });
      } catch (e) {
        await send("imagegen-result", { job_id: job.job_id, data: {
          error: String((e && e.message) || e), conversation_id: (e && e.conversation_id) || this._cid || null,
          conversation_url: (e && e.conversation_url) || (this._cid ? location.origin + "/c/" + this._cid : null) } });
      }
    });
  },

  chatText() {
    const current = [...document.querySelectorAll('[data-markdown-text-style="assistant-message"]')].at(-1);
    if (current) {
      const turn = current.closest('[data-talvt-turn-state]');
      if (turn && turn.getAttribute('data-talvt-turn-state') !== 'complete') return "";
      const blocks = turn ? [...turn.querySelectorAll('[data-markdown-text-style="assistant-message"]')] : [current];
      return blocks.map((block) => block.innerText.trim()).filter(Boolean).join("\n\n");
    }
    const response = [...document.querySelectorAll('[data-message-author-role="assistant"]')].at(-1);
    return response?.querySelector('.markdown, [class*="MarkdownRoot"]')?.innerText || "";
  },

  runText(job, send) {
    return WebChat.run(job, send, {
      name: "ChatGPT",
      editor: () => this.editor(),
      isNewChat: () => location.pathname === "/" &&
        !document.querySelector('[data-message-author-role], [data-talvt-turn-state]'),
      prepare: () => this.ensureTextMode(),
      replaceComposer: true,
      composerText: () => this.composerText(),
      imageMode: () => this.imageModeSelected(),
      attachImages: (images) => this.attachImages(images),
      typePrompt: (prompt) => this.typePrompt(prompt),
      sendButton: () => {
        const button = this.sendButton();
        return button && !button.disabled && button.getAttribute("aria-disabled") !== "true" && button;
      },
      conversationId: () => {
        const id = this.convIdFromUrl();
        return this.CONV_ID_RE.test(id || "") ? id : null;
      },
      isStreaming: () => !!document.querySelector('[data-testid="stop-button"], button[aria-label^="Stop"], button[aria-label^="Dừng"], .result-streaming'),
      readText: () => this.chatText(),
    });
  },
};

if (typeof module !== "undefined" && module.exports) {
  module.exports = ChatGPTImageGen;
} else {
  ChatGPTImageGen.init();
}

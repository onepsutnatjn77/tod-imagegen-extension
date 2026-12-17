/* Opt-in Dev Mode controller: lets the local bridge/MCP inspect and control browser tabs ONLY when enabled by the user. */
const DEV_BASE = "http://127.0.0.1:5683/api/dev";
const DEV_MODE_KEY = "devModeEnabled";

let devLoopRunning = false;
let devClaimAbort = null;

async function devIsEnabled() {
  try {
    const o = await chrome.storage.local.get(DEV_MODE_KEY);
    return o[DEV_MODE_KEY] === true;
  } catch {
    return false;
  }
}

async function devSetEnabled(enabled) {
  const on = Boolean(enabled);
  await chrome.storage.local.set({ [DEV_MODE_KEY]: on });
  if (!on && devClaimAbort) {
    try { devClaimAbort.abort(); } catch { /* ignore */ }
    devClaimAbort = null;
  }
  if (on) void devLoop();
  return { ok: true, devEnabled: on };
}

async function devPost(path, data, signal) {
  const r = await fetch(DEV_BASE + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Bridge-Token": STUDIO_BRIDGE_TOKEN },
    body: JSON.stringify(data || {}),
    signal: signal || AbortSignal.timeout(25000),
  });
  if (!r.ok) throw new Error("dev_bridge_http_" + r.status);
  return r.json().catch(() => ({}));
}

async function devResolveTab(params = {}) {
  if (params.tabId != null) {
    return await chrome.tabs.get(Number(params.tabId));
  }
  const all = await chrome.tabs.query({});
  if (params.urlIncludes) {
    const needle = String(params.urlIncludes).toLowerCase();
    const matches = all.filter((t) => String(t.url || "").toLowerCase().includes(needle));
    const preferred = matches.find((t) => t.active) || matches[0];
    if (!preferred) throw new Error("Không tìm thấy tab khớp URL: " + params.urlIncludes);
    return preferred;
  }
  const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!active) throw new Error("Không có tab đang hoạt động");
  return active;
}

async function devWithDebugger(tabId, fn) {
  let wasAttached = false;
  try {
    const targets = await chrome.debugger.getTargets();
    wasAttached = targets.some((t) => t.attached && t.tabId === tabId);
  } catch {
    wasAttached = false;
  }
  if (!wasAttached) {
    await chrome.debugger.attach({ tabId }, "1.3");
  }
  try {
    return await fn();
  } finally {
    if (!wasAttached) {
      await chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
}

async function devExecScript(tabId, func, args = [], world = "ISOLATED") {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world,
    func,
    args,
  });
  const first = results && results[0];
  if (!first) throw new Error("executeScript không trả kết quả");
  if (first.result && first.result.__devError) {
    throw new Error(first.result.__devError);
  }
  return first.result;
}

async function devExecute(action, params = {}) {
  if (!(await devIsEnabled())) {
    throw new Error("dev_mode_disabled");
  }

  if (action === "list_tabs") {
    const tabs = await chrome.tabs.query(params.currentWindow ? { currentWindow: true } : {});
    return {
      tabs: tabs.map((t) => ({
        id: t.id,
        windowId: t.windowId,
        active: Boolean(t.active),
        index: t.index,
        title: t.title || "",
        url: t.url || "",
        status: t.status || "",
        discarded: Boolean(t.discarded),
      })),
    };
  }

  if (action === "open_tab") {
    let tab;
    if (params.tabId != null) {
      const id = Number(params.tabId);
      if (params.url) tab = await chrome.tabs.update(id, { url: params.url, active: params.active !== false });
      else tab = await chrome.tabs.update(id, { active: params.active !== false });
      if (params.reload) await chrome.tabs.reload(id);
    } else {
      if (!params.url) throw new Error("Thiếu url hoặc tabId");
      tab = await chrome.tabs.create({ url: params.url, active: params.active !== false });
    }
    if (params.waitForLoad) {
      const deadline = Date.now() + Math.min(Number(params.timeoutMs || 15000), 30000);
      while (Date.now() < deadline) {
        tab = await chrome.tabs.get(tab.id);
        if (tab.status === "complete") break;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return { id: tab.id, windowId: tab.windowId, url: tab.url || "", title: tab.title || "", status: tab.status || "" };
  }

  if (action === "close_tab") {
    const tab = await devResolveTab(params);
    await chrome.tabs.remove(tab.id);
    return { closed: tab.id };
  }

  const tab = await devResolveTab(params);
  const tabId = tab.id;

  if (action === "read_dom") {
    return await devExecScript(tabId, (opts) => {
      const vis = (el) => {
        if (!el || !el.getClientRects().length) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      };
      const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
      const snap = (el) => {
        const r = el.getBoundingClientRect();
        return {
          tag: el.tagName.toLowerCase(),
          id: el.id || null,
          role: el.getAttribute("role"),
          type: el.getAttribute("type"),
          ariaLabel: el.getAttribute("aria-label"),
          placeholder: el.getAttribute("placeholder") || el.getAttribute("data-placeholder"),
          cls: String(el.className || "").slice(0, 120),
          text: norm(el.innerText || el.textContent || "").slice(0, 120),
          disabled: Boolean(el.disabled || el.getAttribute("aria-disabled") === "true"),
          checked: el.getAttribute("aria-checked"),
          expanded: el.getAttribute("aria-expanded"),
          pressed: el.getAttribute("aria-pressed"),
          rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
        };
      };
      const limit = Math.max(1, Math.min(Number(opts.limit || 40), 120));
      const matches = opts.selector
        ? [...document.querySelectorAll(opts.selector)].slice(0, limit).map((el) => ({
            ...snap(el),
            visible: vis(el),
            value: typeof el.value === "string" ? el.value.slice(0, 300) : undefined,
            src: el.currentSrc || el.src || undefined,
            href: el.href || undefined,
          }))
        : undefined;
      return {
        tabId: undefined,
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        visibilityState: document.visibilityState,
        hasFocus: document.hasFocus(),
        editors: [...document.querySelectorAll('textarea, input[type="text"], input[type="search"], [contenteditable="true"], [role="textbox"]')]
          .filter(vis).slice(0, 20).map(snap),
        fileInputs: [...document.querySelectorAll('input[type="file"]')].slice(0, 20).map((el) => ({
          accept: el.accept, multiple: el.multiple, id: el.id || null, cls: String(el.className || "").slice(0, 100),
        })),
        buttons: [...document.querySelectorAll('button, [role="button"], [role="radio"], [role="menuitem"], [role="option"], [role="tab"]')]
          .filter(vis).slice(0, limit).map(snap),
        images: [...document.querySelectorAll("img")]
          .filter((el) => el.naturalWidth >= (opts.minImageSize || 128))
          .slice(0, 30)
          .map((el) => ({
            src: (el.currentSrc || el.src || "").slice(0, 220),
            w: el.naturalWidth,
            h: el.naturalHeight,
            alt: el.alt || null,
            complete: el.complete,
            parentTag: el.parentElement?.tagName.toLowerCase() || null,
            parentCls: String(el.parentElement?.className || "").slice(0, 100),
          })),
        alerts: [...document.querySelectorAll('[role="alert"], .mat-mdc-snack-bar-container, .mdc-snackbar__label')]
          .filter(vis).slice(0, 10).map((el) => norm(el.innerText || el.textContent).slice(0, 300)),
        textPreview: opts.includeText ? norm(document.body?.innerText || "").slice(0, 2000) : undefined,
        matches,
      };
    }, [params]);
  }

  if (action === "get_html") {
    return await devExecScript(tabId, (opts) => {
      const el = document.querySelector(opts.selector || "body");
      if (!el) return { __devError: "Không thấy selector: " + (opts.selector || "body") };
      const html = opts.outer ? el.outerHTML : el.innerHTML;
      const maxChars = Math.max(200, Math.min(Number(opts.maxChars || 12000), 50000));
      return {
        url: location.href,
        totalLength: html.length,
        truncated: html.length > maxChars,
        html: html.slice(0, maxChars),
      };
    }, [params]);
  }

  if (action === "click") {
    return await devExecScript(tabId, (opts) => {
      const vis = (el) => {
        if (!el || !el.getClientRects().length) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden";
      };
      const norm = (s) => String(s || "").replace(/\s+/g, " ").trim();
      let targets = [];
      if (opts.selector) {
        targets = [...document.querySelectorAll(opts.selector)];
        if (opts.visibleOnly !== false) targets = targets.filter(vis);
      } else if (opts.text || opts.ariaLabel) {
        const re = new RegExp(opts.text || opts.ariaLabel, "i");
        const scope = opts.overlayOnly ? (document.querySelector(".cdk-overlay-container") || document) : document;
        targets = [...scope.querySelectorAll('button, a, [role="button"], [role="menuitem"], [role="option"], [role="radio"], [role="tab"]')]
          .filter((el) => vis(el) && re.test(norm(opts.ariaLabel ? el.getAttribute("aria-label") : (el.innerText || el.textContent || el.getAttribute("aria-label")))));
      } else {
        return { __devError: "Cần truyền selector, text hoặc ariaLabel" };
      }
      const idx = Number(opts.index || 0);
      const target = targets[idx];
      if (!target) return { __devError: "Không tìm thấy phần tử để click" };
      target.scrollIntoView?.({ block: "center", inline: "center" });
      if (opts.mouseEvents) {
        for (const type of ["pointerdown", "mousedown", "mouseup", "click"]) {
          target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
        }
      } else {
        target.click();
      }
      return {
        clicked: true,
        tag: target.tagName.toLowerCase(),
        text: norm(target.innerText || target.textContent || "").slice(0, 120),
        ariaLabel: target.getAttribute("aria-label"),
      };
    }, [params]);
  }

  if (action === "type_text") {
    return await devExecScript(tabId, (opts) => {
      const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
      const target = opts.selector
        ? document.querySelector(opts.selector)
        : ([...document.querySelectorAll('div.ProseMirror[contenteditable="true"], textarea, [contenteditable="true"][role="textbox"], input[type="text"]')]
            .find(vis) || document.activeElement);
      if (!target) return { __devError: "Không tìm thấy ô nhập liệu" };
      target.focus();
      const text = String(opts.text ?? "");
      if (target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement) {
        const proto = target instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        const nextVal = opts.clearFirst === false ? (target.value + text) : text;
        if (setter) setter.call(target, nextVal);
        else target.value = nextVal;
        target.dispatchEvent(new Event("input", { bubbles: true }));
        target.dispatchEvent(new Event("change", { bubbles: true }));
        return { ok: true, valueLength: target.value.length };
      }
      if (opts.clearFirst !== false) {
        document.execCommand("selectAll", false, null);
        document.execCommand("delete", false, null);
      }
      document.execCommand("insertText", false, text);
      if (text && !String(target.innerText || "").includes(text.trim().slice(0, 40))) {
        const dt = new DataTransfer();
        dt.setData("text/plain", text);
        target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }
      if (opts.pressEnter) {
        for (const type of ["keydown", "keypress", "keyup"]) {
          target.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true }));
        }
      }
      return { ok: true, textLength: String(target.innerText || target.textContent || "").length };
    }, [params]);
  }

  if (action === "press_key") {
    return await devExecScript(tabId, (opts) => {
      const key = String(opts.key || "Escape");
      const target = opts.selector ? document.querySelector(opts.selector) : (document.activeElement || document);
      if (!target) return { __devError: "Không thấy target để gửi phím" };
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(new KeyboardEvent(type, { key, code: opts.code || key, bubbles: true, cancelable: true }));
      }
      return { ok: true, key };
    }, [params]);
  }

  if (action === "scroll") {
    return await devExecScript(tabId, (opts) => {
      if (opts.selector && opts.to === "intoView") {
        const el = document.querySelector(opts.selector);
        if (!el) return { __devError: "Không thấy selector: " + opts.selector };
        el.scrollIntoView({ block: "center", behavior: "instant" });
        return { ok: true };
      }
      const scroller = opts.selector ? document.querySelector(opts.selector) : (document.scrollingElement || document.documentElement);
      if (!scroller) return { __devError: "Không thấy phần tử cuộn" };
      if (opts.to === "top") scroller.scrollTop = 0;
      else if (opts.to === "bottom") scroller.scrollTop = scroller.scrollHeight;
      else scroller.scrollBy(Number(opts.byX || 0), Number(opts.byY || 0));
      return { ok: true, scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight };
    }, [params]);
  }

  if (action === "wait_for") {
    const deadline = Date.now() + Math.max(500, Math.min(Number(params.timeoutMs || 15000), 60000));
    while (Date.now() < deadline) {
      const hit = await devExecScript(tabId, (opts) => {
        const vis = (el) => el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";
        let matched = false;
        if (opts.selector) {
          const els = [...document.querySelectorAll(opts.selector)];
          matched = opts.visibleOnly === false ? els.length > 0 : els.some(vis);
        } else if (opts.text) {
          matched = new RegExp(opts.text, "i").test(document.body?.innerText || "");
        }
        return opts.absent ? !matched : matched;
      }, [params]);
      if (hit) return { ok: true, matched: true };
      await new Promise((r) => setTimeout(r, 250));
    }
    return { ok: false, matched: false, timeout: true };
  }

  if (action === "upload_file") {
    if (!params.base64) throw new Error("Thiếu dữ liệu file base64");
    return await devExecScript(tabId, (opts) => {
      const bin = atob(opts.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], opts.name || "upload.png", { type: opts.mime || "image/png" });
      const dt = new DataTransfer();
      dt.items.add(file);
      if (opts.mode === "paste") {
        const target = document.querySelector(opts.selector || 'div.ProseMirror[contenteditable="true"], textarea, [contenteditable="true"]');
        if (!target) return { __devError: "Không thấy ô nhận paste" };
        target.focus();
        target.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
        return { ok: true, mode: "paste", file: file.name, size: file.size };
      }
      const input = [...document.querySelectorAll(opts.selector || 'input[type="file"]')].at(-1);
      if (!input) return { __devError: "Không thấy input[type=file]" };
      input.files = dt.files;
      input.dispatchEvent(new Event("change", { bubbles: true }));
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return { ok: true, mode: "input", file: file.name, size: file.size };
    }, [params]);
  }

  if (action === "eval_js") {
    const code = String(params.code || "");
    if (!code.trim()) throw new Error("Thiếu code để thực thi");
    return await devWithDebugger(tabId, async () => {
      const expression = params.wrapAsync !== false
        ? `(async () => { ${code} })()`
        : code;
      const res = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
        expression,
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
      });
      if (res.exceptionDetails) {
        const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Runtime.evaluate error";
        throw new Error(msg);
      }
      return { ok: true, value: res.result?.value ?? null, type: res.result?.type || null };
    });
  }

  if (action === "screenshot") {
    if (tab.active && !params.background) {
      try {
        const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
        return { mime: "image/png", base64: String(dataUrl).split(",")[1] };
      } catch {
        /* Fallback to CDP screenshot if window isn't focused */
      }
    }
    return await devWithDebugger(tabId, async () => {
      const res = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", { format: "png" });
      return { mime: "image/png", base64: res.data };
    });
  }

  throw new Error("Dev action không hỗ trợ: " + action);
}

async function devLoop() {
  if (devLoopRunning) return;
  if (!(await devIsEnabled())) return;
  devLoopRunning = true;
  let errCount = 0;
  try {
    while (await devIsEnabled()) {
      const controller = new AbortController();
      devClaimAbort = controller;
      const timer = setTimeout(() => controller.abort(), 22000);
      let claim = null;
      try {
        claim = await devPost("/claim", { worker: chrome.runtime.id, wait: 15 }, controller.signal);
        errCount = 0;
      } catch (error) {
        if (!(await devIsEnabled())) break;
        errCount += 1;
        if (errCount > 4) break;
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      } finally {
        clearTimeout(timer);
        if (devClaimAbort === controller) devClaimAbort = null;
      }
      const cmd = claim && claim.command;
      if (!cmd) continue;
      let result;
      try {
        const data = await devExecute(cmd.action, cmd.params || {});
        result = { ok: true, data };
      } catch (error) {
        result = { ok: false, error: String(error && (error.message || error)) };
      }
      await devPost("/result", { worker: chrome.runtime.id, id: cmd.id, result }).catch(() => {});
    }
  } finally {
    devLoopRunning = false;
    devClaimAbort = null;
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { devIsEnabled, devSetEnabled, devExecute, DEV_MODE_KEY };
}

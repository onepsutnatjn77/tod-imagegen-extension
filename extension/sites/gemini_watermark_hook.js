/* MAIN-world download hook on https://gemini.google.com/* to strip watermarks on manual downloads. */
(() => {
  if (window.__todbotGeminiWatermarkHookInstalled) return;
  window.__todbotGeminiWatermarkHookInstalled = true;

  const isGeminiImageUrl = (raw) => {
    try {
      const url = new URL(String(raw || ""), location.href);
      if (url.protocol !== "https:") return false;
      const validHost = url.hostname === "lh3.google.com" ||
        /(?:^|\.)(?:googleusercontent\.com|ggpht\.com)$/i.test(url.hostname);
      if (!validHost) return false;
      return /^\/(?:gg|rd-gg|gg-dl|rd-gg-dl)(?:[-/]|$)/i.test(url.pathname);
    } catch {
      return false;
    }
  };

  const getRevert = () => (typeof GeminiWatermarkRevert !== "undefined" ? GeminiWatermarkRevert : globalThis.GeminiWatermarkRevert);

  const initialFetch = typeof window.fetch === "function" ? window.fetch : null;
  let currentFetch = initialFetch;
  let activeDepth = 0;

  async function geminiFetch(...args) {
    const baseFetch = activeDepth > 0 ? initialFetch : currentFetch;
    if (typeof baseFetch !== "function") {
      throw new TypeError("fetch unavailable");
    }
    if (activeDepth > 0) {
      return baseFetch.apply(this, args);
    }
    const input = args[0];
    const init = args[1];
    const url = typeof input === "string" ? input : (typeof URL !== "undefined" && input instanceof URL ? input.href : input?.url);
    const method = String(init?.method || (typeof Request !== "undefined" && input instanceof Request ? input.method : "GET")).toUpperCase();

    if (method !== "GET" || !isGeminiImageUrl(url) || !getRevert()) {
      activeDepth += 1;
      try {
        return await baseFetch.apply(this, args);
      } finally {
        activeDepth -= 1;
      }
    }

    activeDepth += 1;
    let response;
    try {
      response = await baseFetch.apply(this, args);
    } finally {
      activeDepth -= 1;
    }
    const ctype = String(response?.headers?.get("content-type") || "");
    if (!response || !response.ok || !ctype.startsWith("image/")) {
      return response;
    }

    const fallback = typeof response.clone === "function" ? response.clone() : null;
    try {
      const blob = await response.blob();
      const cleaned = await getRevert().removeFromBlob(blob);
      if (!cleaned?.applied) {
        return fallback || new Response(blob, { status: response.status, statusText: response.statusText, headers: response.headers });
      }
      const headers = new Headers(response.headers);
      headers.set("Content-Type", cleaned.blob.type || "image/png");
      headers.delete("Content-Length");
      headers.delete("Content-Encoding");
      return new Response(cleaned.blob, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    } catch {
      return fallback || response;
    }
  }
  geminiFetch.__todbotGeminiHook = true;

  // Re-wrap window.fetch if another extension or page script overwrites it after document_start.
  const ensureFetchHook = () => {
    const cur = window.fetch;
    if (typeof cur === "function" && cur !== geminiFetch && !cur.__todbotGeminiHook && cur.name !== "bound geminiFetch") {
      currentFetch = cur;
      try {
        window.fetch = geminiFetch;
      } catch {
        /* ignore */
      }
    }
  };

  ensureFetchHook();
  document.addEventListener("DOMContentLoaded", ensureFetchHook, { once: true });
  window.addEventListener("load", ensureFetchHook, { once: true });
  document.addEventListener("pointerdown", ensureFetchHook, true);
  document.addEventListener("click", ensureFetchHook, true);
  setInterval(ensureFetchHook, 1000);

  // Fallback for direct <a download href="https://lh3.googleusercontent.com/..."> links.
  const origAnchorClick = HTMLAnchorElement.prototype.click;
  const triggerCleanAnchorDownload = async (anchor, rawHref) => {
    const revert = getRevert();
    const baseFetch = currentFetch || window.fetch;
    if (!revert || typeof baseFetch !== "function") return false;
    const resp = await baseFetch.call(window, rawHref, {
      credentials: new URL(rawHref).origin === location.origin ? "include" : "same-origin",
    });
    if (!resp?.ok) return false;
    const blob = await resp.blob();
    const cleaned = await revert.removeFromBlob(blob);
    const outUrl = URL.createObjectURL(cleaned.blob);
    const dl = document.createElement("a");
    dl.href = outUrl;
    dl.download = anchor.getAttribute("download") || "gemini_image.png";
    dl.style.display = "none";
    document.body?.appendChild(dl);
    try {
      origAnchorClick.call(dl);
    } finally {
      dl.remove();
      setTimeout(() => URL.revokeObjectURL(outUrl), 60000);
    }
    return true;
  };

  HTMLAnchorElement.prototype.click = function () {
    const href = this.getAttribute("href") || this.href || "";
    if (this.hasAttribute("download") && isGeminiImageUrl(href) && !this.__todbotBypass) {
      void triggerCleanAnchorDownload(this, href).catch(() => {
        this.__todbotBypass = true;
        origAnchorClick.call(this);
      });
      return;
    }
    return origAnchorClick.apply(this, arguments);
  };

  document.addEventListener("click", (event) => {
    const anchor = event.target?.closest?.("a[download]");
    if (!anchor || anchor.__todbotBypass) return;
    const href = anchor.getAttribute("href") || anchor.href || "";
    if (!isGeminiImageUrl(href)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void triggerCleanAnchorDownload(anchor, href).catch(() => {
      anchor.__todbotBypass = true;
      origAnchorClick.call(anchor);
    });
  }, true);
})();

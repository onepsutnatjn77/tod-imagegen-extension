/**
 * Gemini Site Adapter
 * Selectors & logic cho gemini.google.com
 */

const GEMINI_THOUGHTS = 'model-thoughts, .thoughts-body, [class*="thought"]:not(.has-thoughts)';

const GeminiAdapter = {
  name: "gemini",
  hostname: "gemini.google.com",

  /**
   * Kiểm tra xem adapter này có phù hợp với trang hiện tại không.
   */
  match(url) {
    try {
      return new URL(url).hostname === "gemini.google.com";
    } catch { return false; }
  },

  /**
   * Lấy câu trả lời assistant (model) cuối cùng.
   * Gemini dùng: model-response, message-content, .markdown, user-query
   * Bỏ toàn bộ model-thoughts / .thoughts-body / [class*="thought"].
   * Trả về { element, markdownEl, text, directImages } hoặc null.
   */
  getLatestAssistantMessage() {
    // Nhiều selector fallback cho câu trả lời model
    const responseSelectors = [
      "model-response",
      "message-content",
      ".model-response-text",
      ".response-container-content",
      '[data-content-type="response"]'
    ];

    let responseNodes = [];
    for (const sel of responseSelectors) {
      try {
        const nodes = document.querySelectorAll(sel);
        if (nodes && nodes.length > 0) {
          responseNodes = Array.from(nodes);
          break;
        }
      } catch { /* selector có thể không hợp lệ */ }
    }

    if (responseNodes.length === 0) {
      return null;
    }

    const lastResponse = responseNodes[responseNodes.length - 1];

    // Tìm phần markdown text bên trong response, BỎ QUA model-thoughts
    const markdownSelectors = [
      "message-content .markdown",
      ".markdown",
      '[class*="markdown"]',
      ".response-content",
      "message-content"
    ];

    let markdownEl = null;
    for (const sel of markdownSelectors) {
      try {
        // Lấy tất cả candidates, chọn cái KHÔNG nằm trong model-thoughts
        const candidates = lastResponse.querySelectorAll(sel);
        for (const c of candidates) {
          if (!c.closest(GEMINI_THOUGHTS)) {
            markdownEl = c;
            break;
          }
        }
        if (markdownEl) break;
      } catch { /* bỏ qua */ }
    }

    // Fallback: dùng chính lastResponse nếu không tìm thấy markdown container
    if (!markdownEl) {
      markdownEl = lastResponse;
    }

    const textContent = this.cleanText(markdownEl);
    const directImages = this.findImages(lastResponse, null);

    if (!textContent && directImages.length === 0) {
      return null;
    }

    return {
      element: lastResponse,
      markdownEl: markdownEl,
      text: textContent,
      directImages: directImages
    };
  },

  /**
   * Kiểm tra Gemini đang streaming.
   * Chỉ dựa vào nút stop đang VISIBLE (offsetParent !== null):
   *   - aria-label chứa "Stop response" (không phân biệt hoa thường)
   *   - hoặc mat-icon[fonticon="stop"]
   * Không dùng [class*="loading"] / [class*="streaming"] vì quá broad.
   */
  isStreaming() {
    const stopSelectors = [
      'button[aria-label*="Stop response" i]',
      'button[aria-label*="stop response" i]',
      'button[aria-label*="Dừng" i]',
      'mat-icon[fonticon="stop"]'
    ];

    for (const sel of stopSelectors) {
      try {
        const els = document.querySelectorAll(sel);
        for (const el of els) {
          // Với nút "Dừng", chỉ kiểm tra nếu nằm trong vùng input/send
          if (sel.includes("Dừng")) {
            const inInputArea = el.closest(
              'rich-textarea, .chat-input-container, .input-area, [class*="input"], [class*="send"], footer'
            );
            if (!inInputArea) continue;
          }

          // Kiểm tra element đang thực sự visible
          if (el.offsetParent !== null) return true;
          // Với mat-icon, kiểm tra parent button
          if (el.tagName === "MAT-ICON") {
            const btn = el.closest("button");
            if (btn && btn.offsetParent !== null) return true;
          }
        }
      } catch { /* bỏ qua */ }
    }

    return false;
  },

  /**
   * Tìm ảnh trong container (Gemini thường dùng *.googleusercontent.com).
   */
  findImages(container, afterNode) {
    const root = container || document;
    let allImgs = [];

    try {
      allImgs = Array.from(root.querySelectorAll("img"));
    } catch { return []; }

    return allImgs.filter(img => {
      const src = img.currentSrc || img.src || "";
      if (!src) return false;

      // Bỏ qua ảnh bên trong model-thoughts / .thoughts-body / [class*="thought"]
      if (img.closest(GEMINI_THOUGHTS)) return false;

      // Bỏ qua avatar, icon nhỏ
      if (src.includes("avatar") || src.includes("profile") || src.includes("/favicon")) return false;
      const w = img.naturalWidth || img.width || 0;
      if (w > 0 && w < 80) return false;

      if (afterNode) {
        try {
          const pos = afterNode.compareDocumentPosition(img);
          if (!(pos & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
        } catch { return false; }
      }
      return true;
    });
  },

  /**
   * Trích xuất text sạch từ node Gemini.
   * Bỏ: model-thoughts, .thoughts-body, [class*="thought"], button, toolbar, v.v.
   * Duyệt DOM tree thủ công, chèn \n cho p, li, pre, h1-h6, br, tr, div.
   * Giữ nguyên nội dung pre/code.
   */
  cleanText(node) {
    if (!node) return "";
    const clone = node.cloneNode(true);

    // Bỏ các element UI + thinking không phải nội dung
    const removeSelectors = [
      GEMINI_THOUGHTS,
      "button",
      '[role="button"]',
      "mat-icon",
      ".action-chip",
      ".chip-container",
      ".feedback-buttons",
      ".toolbar",
      '[class*="toolbar"]',
      ".loading-indicator",
      "user-query"
    ];
    for (const sel of removeSelectors) {
      try {
        clone.querySelectorAll(sel).forEach(el => el.remove());
      } catch { /* bỏ qua */ }
    }

    // Duyệt DOM tree thủ công để giữ đúng xuống dòng
    return this._walkNode(clone).replace(/\n{3,}/g, "\n\n").trim();
  },

  /**
   * Đệ quy duyệt DOM node, chèn \n cho các block element.
   * Giữ nguyên nội dung pre/code (không chèn thêm \n bên trong).
   */
  _walkNode(node) {
    // Text node
    if (node.nodeType === 3) { // Node.TEXT_NODE
      return node.textContent || "";
    }

    // Không phải element node → bỏ qua
    if (node.nodeType !== 1) { // Node.ELEMENT_NODE
      return "";
    }

    const tag = (node.tagName || "").toLowerCase();

    // BR → xuống dòng
    if (tag === "br") {
      return "\n";
    }

    // PRE, CODE → lấy textContent nguyên gốc (giữ whitespace)
    if (tag === "pre") {
      return "\n" + (node.textContent || "") + "\n";
    }

    // Đệ quy children
    let inner = "";
    for (const child of node.childNodes) {
      inner += this._walkNode(child);
    }

    // LI → xuống dòng đơn + tiền tố "- "
    if (tag === "li") {
      return "\n- " + inner.trim();
    }

    // Block elements → wrap với \n
    const blockTags = new Set([
      "p", "div", "h1", "h2", "h3", "h4", "h5", "h6",
      "tr", "blockquote", "section", "article",
      "header", "footer", "figcaption", "details", "summary"
    ]);

    if (blockTags.has(tag)) {
      return "\n" + inner + "\n";
    }

    // UL, OL, TABLE, THEAD, TBODY → chỉ thêm \n bao quanh
    const wrapTags = new Set(["ul", "ol", "table", "thead", "tbody", "tfoot", "dl"]);
    if (wrapTags.has(tag)) {
      return "\n" + inner + "\n";
    }

    return inner;
  }
};

// Export cho cả browser (global) và Node.js (test)
if (typeof module !== "undefined" && module.exports) {
  module.exports = GeminiAdapter;
}

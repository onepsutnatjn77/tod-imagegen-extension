/**
 * ChatGPT Site Adapter
 * Selectors & logic cho chatgpt.com
 */

const ChatGPTAdapter = {
  name: "chatgpt",
  hostname: "chatgpt.com",

  /**
   * Kiểm tra xem adapter này có phù hợp với trang hiện tại không.
   */
  match(url) {
    try {
      return new URL(url).hostname === "chatgpt.com";
    } catch { return false; }
  },

  /**
   * Lấy câu trả lời assistant cuối cùng (text + ảnh).
   * Trả về { element, markdownEl, text, directImages } hoặc null.
   */
  getLatestAssistantMessage() {
    const selectors = [
      'div[data-message-author-role="assistant"]',
      'article[data-testid^="conversation-turn-"] [data-message-author-role="assistant"]',
      'article:has([data-message-author-role="assistant"])',
      '[class*="DilResponseRoot"]',
      '[class*="MarkdownRoot"]'
    ];

    let assistantNodes = [];
    for (const sel of selectors) {
      try {
        const nodes = document.querySelectorAll(sel);
        if (nodes && nodes.length > 0) {
          const filtered = Array.from(nodes).filter(
            (n) => !n.closest('[class*="bg-user-message"], [data-message-author-role="user"]')
          );
          if (filtered.length > 0) {
            assistantNodes = filtered;
            break;
          }
        }
      } catch { /* selector có thể không hợp lệ trên một số trình duyệt */ }
    }

    // Tìm node tin nhắn của người dùng gần nhất
    const userNodes = Array.from(
      document.querySelectorAll('[class*="bg-user-message"], [data-message-author-role="user"]')
    );
    const lastUserNode = userNodes.length > 0 ? userNodes[userNodes.length - 1] : null;

    // Tìm ảnh DALL-E / ảnh tạo sinh xuất hiện sau tin nhắn người dùng
    const candidateImages = this.findImages(null, lastUserNode);

    let lastNode = assistantNodes.length > 0 ? assistantNodes[assistantNodes.length - 1] : null;

    // Nếu không có text nhưng có ảnh tạo sinh, dùng container của ảnh
    let targetContainer = lastNode;
    if (candidateImages.length > 0) {
      const latestImg = candidateImages[candidateImages.length - 1];
      targetContainer = latestImg.closest(
        'article, [class*="agent-turn"], [class*="conversation-turn"], div[class*="group"]'
      ) || latestImg.parentElement || latestImg;
    }

    if (!targetContainer && !lastNode && candidateImages.length === 0) {
      return null;
    }

    const finalContainer = targetContainer || lastNode || document.body;
    const markdownEl = finalContainer.querySelector(
      '[class*="MarkdownRoot"], .markdown, [class*="markdown"]'
    ) || (lastNode ? lastNode : null);

    let textContent = "";
    if (markdownEl) {
      textContent = this.cleanText(markdownEl);
    } else if (finalContainer !== document.body) {
      const clone = finalContainer.cloneNode(true);
      clone.querySelectorAll(
        'button, [role="button"], [class*="action"], [class*="toolbar"]'
      ).forEach(b => b.remove());
      textContent = clone.innerText.trim();
    }

    return {
      element: finalContainer,
      markdownEl: markdownEl,
      text: textContent,
      directImages: candidateImages
    };
  },

  /**
   * Kiểm tra ChatGPT đang streaming (nút Stop hiện diện).
   */
  isStreaming() {
    return !!document.querySelector(
      'button[data-testid="stop-button"], button[aria-label="Stop generating"], button[aria-label="Stop"], ' +
      'button[aria-label="Dừng tạo"], button[aria-label="Dừng câu trả lời"], button[aria-label="Dừng"], ' +
      'button[aria-label="Ngừng"], .result-streaming, [class*="result-streaming"]'
    );
  },

  /**
   * Tìm tất cả ảnh tạo sinh (DALL-E, biểu đồ) trong container hoặc sau afterNode.
   */
  findImages(container, afterNode) {
    const root = container || document;
    const allImgs = Array.from(root.querySelectorAll('main img, [role="main"] img, img'));
    return allImgs.filter(img => {
      const src = img.currentSrc || img.src || "";
      if (!src) return false;
      if (src.includes("avatar") || src.includes("profile")) return false;
      const w = img.naturalWidth || img.width || 0;
      if (w > 0 && w < 80) return false;

      if (afterNode) {
        const pos = afterNode.compareDocumentPosition(img);
        if (!(pos & Node.DOCUMENT_POSITION_FOLLOWING)) return false;
      }
      return true;
    });
  },

  /**
   * Trích xuất text sạch từ node (bỏ nút, toolbar, v.v.).
   */
  cleanText(node) {
    if (!node) return "";
    return node.innerText.trim();
  }
};

// Export cho cả browser (global) và Node.js (test)
if (typeof module !== "undefined" && module.exports) {
  module.exports = ChatGPTAdapter;
}

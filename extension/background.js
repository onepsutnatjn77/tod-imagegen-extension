/**
 * TodBotAgent Bridge - Background Service Worker (V2.3 Multi-site + ImageGen)
 *
 * Vì sao cần file này:
 * fetch() trong content script chạy dưới origin của TRANG (https://chatgpt.com hoặc https://gemini.google.com),
 * nên Chrome coi đó là request từ trang public -> 127.0.0.1 và sẽ chặn/treo
 * (Local Network Access + CORS preflight).
 * Fetch từ service worker chạy dưới origin của EXTENSION và đã có
 * host_permissions cho http://127.0.0.1:54321/* nên được phép đi thẳng.
 *
 * Bổ sung: tải ảnh qua background.js khi content script bị CORS chặn
 * (đặc biệt ảnh Gemini trên *.googleusercontent.com).
 * Có timeout 10 giây và whitelist host để tránh lạm dụng.
 */

const BRIDGE_URL = "http://127.0.0.1:54321/api/turn";

// v1.4.0: điều phối ChatGPT ImageGen (n8n -> bridge -> tab ChatGPT)
// v1.5.0: ImageGen đa provider (chatgpt, mai) + chặn xoá nhầm hội thoại
try { importScripts("imagegen_bg.js"); } catch (e) { console.error("[TodBot] imagegen_bg.js lỗi:", e); }
const IMAGE_FETCH_TIMEOUT_MS = 10000;

// Whitelist host được phép tải ảnh qua background
const ALLOWED_IMAGE_HOSTS = [
  "chatgpt.com",
  "oaiusercontent.com",
  "openai.com",
  "googleusercontent.com",
  "gemini.google.com",
  "shopee.vn",
  "susercontent.com",
  "pinterest.com",
  "pinimg.com"
];

const PINTEREST_BASE_DOMAINS = [
  "pinterest.com",
  "pinterest.co.uk",
  "pinterest.ca",
  "pinterest.com.au",
  "pinterest.de",
  "pinterest.fr",
  "pinterest.es",
  "pinterest.it",
  "pinterest.jp",
  "pinterest.co.kr",
  "pinterest.com.mx",
  "pinterest.ie",
  "pinterest.nz",
  "pinterest.ch",
  "pinterest.at",
  "pinterest.dk",
  "pinterest.se",
  "pinterest.pt",
  "pinterest.cl",
  "pinterest.ph",
  "pinterest.ru",
  "pinterest.nl",
  "pinterest.in"
];

function isPinterestHost(urlStr) {
  try {
    const hostname = new URL(urlStr).hostname;
    return PINTEREST_BASE_DOMAINS.some(
      allowed => hostname === allowed || hostname.endsWith("." + allowed)
    );
  } catch {
    return false;
  }
}

/**
 * Kiểm tra URL có thuộc whitelist host không.
 */
function isAllowedImageHost(urlStr) {
  try {
    const hostname = new URL(urlStr).hostname;
    return ALLOWED_IMAGE_HOSTS.some(
      allowed => hostname === allowed || hostname.endsWith("." + allowed)
    );
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg) return;

  // Xử lý gửi dữ liệu Pinterest về bridge (/api/pinterest*)
  if (msg.type === "todbot-pinterest") {
    const senderUrl = sender.tab?.url;
    if (!senderUrl || !isPinterestHost(senderUrl)) {
      sendResponse({ ok: false, error: "bad sender" });
      return;
    }

    const actionMap = {
      pins: { method: "POST", path: "/api/pinterest" },
      blocked: { method: "POST", path: "/api/pinterest/blocked" },
      pace: { method: "GET", path: "/api/pinterest/pace" },
      reserve: { method: "POST", path: "/api/pinterest/pace/reserve" }
    };

    const target = actionMap[msg.action];
    if (!target) {
      sendResponse({ ok: false, error: "bad action" });
      return;
    }

    const fetchOptions = {
      method: target.method,
      headers: { "Content-Type": "application/json" }
    };
    if (target.method === "POST" && msg.data !== undefined) {
      fetchOptions.body = JSON.stringify(msg.data);
    }

    fetch(`http://127.0.0.1:54321${target.path}`, fetchOptions)
      .then(async (r) => {
        let body = null;
        try {
          body = await r.json();
        } catch (e) {
          body = null;
        }
        sendResponse({ ok: r.ok, status: r.status, body });
      })
      .catch((e) => {
        sendResponse({ ok: false, error: String(e) });
      });

    return true; // giữ kênh mở để trả lời bất đồng bộ
  }

  // Xử lý gửi dữ liệu về bridge (/api/turn hoặc /api/shopee)
  if (msg.type === "hermes-turn" || msg.type === "todbot-turn" || msg.type === "todbot-shopee") {
    const url = msg.url || (msg.type === "todbot-shopee" ? "http://127.0.0.1:54321/api/shopee" : BRIDGE_URL);
    fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(msg.data)
    })
      .then(async (r) => {
        let body = null;
        try {
          body = await r.json();
        } catch (e) {
          body = null;
        }
        sendResponse({ ok: r.ok, status: r.status, body });
      })
      .catch((e) => {
        sendResponse({ ok: false, error: String(e) });
      });

    return true; // giữ kênh mở để trả lời bất đồng bộ
  }

  // Xử lý tải ảnh qua background khi content script bị CORS chặn
  if (msg.type === "hermes-fetch-image") {
    const imageUrl = msg.url;
    if (!imageUrl) {
      sendResponse({ ok: false, error: "Missing URL" });
      return;
    }

    // Kiểm tra whitelist host
    if (!isAllowedImageHost(imageUrl)) {
      sendResponse({ ok: false, error: "Host not allowed" });
      return;
    }

    // Timeout 10 giây
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);

    fetch(imageUrl, { signal: controller.signal })
      .then(async (r) => {
        clearTimeout(timeoutId);
        if (!r.ok) {
          sendResponse({ ok: false, error: `HTTP ${r.status}` });
          return;
        }
        const blob = await r.blob();
        const reader = new FileReader();
        reader.onloadend = () => {
          const result = reader.result;
          const base64 = typeof result === "string" ? result.split(",")[1] : null;
          sendResponse({ ok: true, base64: base64 });
        };
        reader.onerror = () => {
          sendResponse({ ok: false, error: "FileReader error" });
        };
        reader.readAsDataURL(blob);
      })
      .catch((e) => {
        clearTimeout(timeoutId);
        sendResponse({ ok: false, error: String(e) });
      });

    return true; // giữ kênh mở để trả lời bất đồng bộ
  }
});

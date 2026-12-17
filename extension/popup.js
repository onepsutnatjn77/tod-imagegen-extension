const BRIDGE_BASE = "http://127.0.0.1:54321";
let currentText = "";
let currentSite = "";

const PINTEREST_DOMAINS = [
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

function isPinterestHost(hostname) {
  const h = (hostname || "").toLowerCase();
  return PINTEREST_DOMAINS.some(d => h === d || h.endsWith("." + d));
}

// Khởi tạo tuỳ chọn Pinterest toggle
const toggleCaptureAll = document.getElementById("toggle-capture-all");
if (toggleCaptureAll && typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
  chrome.storage.local.get(["pinterest_capture_all"], (res) => {
    if (res) {
      toggleCaptureAll.checked = !!res.pinterest_capture_all;
    }
  });
  toggleCaptureAll.addEventListener("change", () => {
    chrome.storage.local.set({ pinterest_capture_all: toggleCaptureAll.checked });
  });
}

async function updateActiveSite() {
  const activeSiteEl = document.getElementById("active-site");
  const pinCard = document.getElementById("pinterest-card");
  if (!activeSiteEl) return "";

  if (typeof chrome !== "undefined" && chrome.tabs && chrome.tabs.query) {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tabs && tabs[0] && tabs[0].url) {
        const hostname = new URL(tabs[0].url).hostname;
        if (hostname === "chatgpt.com" || hostname.endsWith(".chatgpt.com")) {
          activeSiteEl.textContent = "ChatGPT";
          currentSite = "chatgpt";
        } else if (hostname === "gemini.google.com") {
          activeSiteEl.textContent = "Gemini";
          currentSite = "gemini";
        } else if (hostname === "shopee.vn" || hostname.endsWith(".shopee.vn")) {
          activeSiteEl.textContent = "Shopee";
          currentSite = "shopee";
        } else if (isPinterestHost(hostname)) {
          activeSiteEl.textContent = "Pinterest";
          currentSite = "pinterest";
        } else {
          activeSiteEl.textContent = "Không hỗ trợ";
          currentSite = "";
        }
      } else {
        activeSiteEl.textContent = "Không hỗ trợ";
        currentSite = "";
      }
    } catch {
      activeSiteEl.textContent = "Không hỗ trợ";
      currentSite = "";
    }
  } else {
    activeSiteEl.textContent = "Không hỗ trợ";
    currentSite = "";
  }

  if (pinCard) {
    pinCard.style.display = currentSite === "pinterest" ? "block" : "none";
  }

  return currentSite;
}

async function checkStatus() {
  const statusEl = document.getElementById("bridge-status");
  const turnIdEl = document.getElementById("turn-id");
  const turnCharsEl = document.getElementById("turn-chars");
  const turnSourceEl = document.getElementById("turn-source");
  const previewEl = document.getElementById("turn-preview");

  const site = await updateActiveSite();

  try {
    // Nếu tab hiện tại là Pinterest, lấy bản ghi pinterest mới nhất
    if (site === "pinterest") {
      let totalCollected = 0;
      try {
        const statusRes = await fetch(`${BRIDGE_BASE}/api/status`, { method: "GET" });
        if (statusRes.ok) {
          const statusJson = await statusRes.json();
          totalCollected = statusJson.pinterest_pins_count || 0;
        }
      } catch (e) {}

      const res = await fetch(`${BRIDGE_BASE}/api/pinterest/latest`, { method: "GET" });
      if (res.ok) {
        const pinRec = await res.json();
        statusEl.className = "status-pill online";
        statusEl.textContent = "Online";

        if (turnSourceEl) turnSourceEl.textContent = "Nguồn: Pinterest";

        const pins = pinRec?.data?.pins || [];
        const boardName = pinRec?.board?.name || "Pinterest Board";

        if (pins.length > 0) {
          currentText = JSON.stringify(pinRec, null, 2);
          turnIdEl.textContent = boardName;
          turnCharsEl.textContent = `${pins.length} pin vừa lấy (Tổng: ${totalCollected})`;
          const previews = pins.slice(0, 5).map(p => {
            let label = p.title || p.alt_text || p.grid_title || p.rich_summary?.display_name;
            if (!label && p.link) {
              try {
                const u = new URL(p.link);
                if (u.hostname) label = u.hostname.replace(/^www\./, "");
              } catch {}
            }
            return `- ${label || "Pin #" + p.pin_id}`;
          }).join("\n");
          previewEl.textContent = `Board: "${boardName}" (${pins.length} pin vừa lấy, tổng ${totalCollected} pin đã lưu):\n${previews}${pins.length > 5 ? `\n... và ${pins.length - 5} pin khác` : ""}`;
        } else {
          currentText = JSON.stringify(pinRec, null, 2);
          turnIdEl.textContent = "Pinterest";
          turnCharsEl.textContent = `0 pin vừa lấy (Tổng: ${totalCollected})`;
          previewEl.textContent = "Chưa có dữ liệu pin Pinterest. Hãy mở một board trên pinterest.com!";
        }
      } else {
        throw new Error(`Status ${res.status}`);
      }
      return;
    }

    // Nếu tab hiện tại là Shopee, lấy bản ghi shopee mới nhất
    if (site === "shopee") {
      const res = await fetch(`${BRIDGE_BASE}/api/shopee/latest`, { method: "GET" });
      if (res.ok) {
        const shopeeRec = await res.json();
        statusEl.className = "status-pill online";
        statusEl.textContent = "Online";

        if (turnSourceEl) turnSourceEl.textContent = "Nguồn: Shopee";

        if (shopeeRec && shopeeRec.kind === "product" && shopeeRec.data) {
          const p = shopeeRec.data;
          currentText = JSON.stringify(p, null, 2);
          turnIdEl.textContent = "Shopee Product";
          turnCharsEl.textContent = "1 sản phẩm vừa lấy";
          previewEl.textContent = `${p.name || "Sản phẩm Shopee"}\nGiá: ${(p.price || 0).toLocaleString("vi-VN")} đ (Gốc: ${(p.original_price || 0).toLocaleString("vi-VN")} đ)\nShop: ${p.shop_name || "N/A"} - ${p.shop_location || ""}\nĐã bán: ${p.sold || 0} | Đánh giá: ${p.rating || 0}★ (${p.rating_count || 0})`;
        } else if (shopeeRec && shopeeRec.kind === "listing" && shopeeRec.data) {
          const list = shopeeRec.data;
          const count = list.items?.length || 0;
          currentText = JSON.stringify(list, null, 2);
          turnIdEl.textContent = `Shopee Listing (${list.page_type || "search"})`;
          turnCharsEl.textContent = `${count} sản phẩm vừa lấy`;
          previewEl.textContent = `Tìm kiếm: "${list.query || ""}" (${count} sản phẩm):\n` +
            (list.items || []).slice(0, 5).map(it => `- ${it.name}: ${(it.price || 0).toLocaleString("vi-VN")} đ`).join("\n") +
            (count > 5 ? `\n... và ${count - 5} sản phẩm khác` : "");
        } else {
          currentText = "";
          turnIdEl.textContent = "Shopee";
          turnCharsEl.textContent = "0 sản phẩm vừa lấy";
          previewEl.textContent = "Chưa có dữ liệu sản phẩm Shopee. Hãy mở một trang sản phẩm hoặc tìm kiếm trên shopee.vn!";
        }
      } else {
        throw new Error(`Status ${res.status}`);
      }
      return;
    }

    // Mặc định hoặc ChatGPT/Gemini: lấy latest turn
    const res = await fetch(`${BRIDGE_BASE}/api/latest`, { method: "GET" });
    if (res.ok) {
      const data = await res.json();
      statusEl.className = "status-pill online";
      statusEl.textContent = "Online";

      // Hiển thị nguồn của turn cuối cùng (được viết hoa chuẩn)
      const srcMap = {
        chatgpt: "ChatGPT",
        gemini: "Gemini",
        shopee: "Shopee",
        pinterest: "Pinterest"
      };

      if (turnSourceEl) {
        if (data && data.source) {
          const srcLabel = srcMap[data.source.toLowerCase()] || data.source;
          turnSourceEl.textContent = `Turn cuối từ: ${srcLabel}`;
        } else if (data && data.text) {
          turnSourceEl.textContent = "Turn cuối từ: ChatGPT";
        } else {
          turnSourceEl.textContent = "Turn cuối từ: Chưa có";
        }
      }

      if (data && data.text) {
        currentText = data.text;
        turnIdEl.textContent = `Turn #${data.turn_id || 1}`;
        turnCharsEl.textContent = `${data.text.length} ký tự`;
        previewEl.textContent = data.text;
      } else {
        turnIdEl.textContent = "Chưa có turn nào";
        turnCharsEl.textContent = "0 ký tự";
        previewEl.textContent = "Chưa có câu trả lời nào được nhận từ ChatGPT/Gemini...";
      }
    } else {
      throw new Error(`Status ${res.status}`);
    }
  } catch (err) {
    statusEl.className = "status-pill offline";
    statusEl.textContent = "Chưa bật";
    if (turnSourceEl) turnSourceEl.textContent = "Turn cuối từ: —";
    previewEl.textContent = "Không thể kết nối đến Bridge Server tại http://127.0.0.1:54321. Hãy khởi động bridge_server.py!";
  }
}

document.getElementById("btn-refresh").addEventListener("click", checkStatus);

document.getElementById("btn-copy").addEventListener("click", () => {
  if (currentText) {
    navigator.clipboard.writeText(currentText);
    const btn = document.getElementById("btn-copy");
    btn.textContent = "Đã Copy!";
    setTimeout(() => {
      btn.textContent = "Copy câu trả lời";
    }, 1500);
  }
});

// Chạy kiểm tra khi mở popup
checkStatus();

/**
 * TodBotAgent Content Script (V2.2 - Multi-site: ChatGPT + Gemini)
 * Tự động bóc tách text + ảnh gốc gửi về TodBotAgent Bridge.
 * Dùng adapter pattern để hỗ trợ nhiều site (ChatGPT, Gemini).
 */

(function () {
  // Chọn adapter phù hợp dựa theo hostname hiện tại
  const adapters = [
    typeof ChatGPTAdapter !== "undefined" ? ChatGPTAdapter : null,
    typeof GeminiAdapter !== "undefined" ? GeminiAdapter : null
  ].filter(Boolean);

  const currentUrl = window.location.href;
  const adapter = adapters.find(a => a.match(currentUrl)) || null;

  if (!adapter) {
    console.warn("[TodBotAgent] Không tìm thấy adapter cho site:", window.location.hostname);
    return;
  }

  const siteName = adapter.name; // "chatgpt" hoặc "gemini"
  console.log(`[TodBotAgent] Content script V2.2 đã kích hoạt trên ${siteName} (${window.location.hostname}).`);

  const BRIDGE_URL = "http://127.0.0.1:54321/api/turn";
  let isGenerating = false;
  let lastSentSignature = "";
  let turnIndex = 0;
  let debounceTimer = null;
  let watchdogCaptured = false; // flag tránh gửi lặp khi watchdog kích hoạt

  // 1. Tạo Floating Status Widget
  const badge = document.createElement("div");
  badge.id = "hermes-bridge-badge";
  const siteLabel = siteName === "gemini" ? "Gemini" : "ChatGPT";
  badge.innerHTML = `
    <div style="display:flex; align-items:center; gap:8px;">
      <span id="hermes-status-dot" style="width:10px; height:10px; border-radius:50%; background:#10a37f; box-shadow:0 0 8px #10a37f;"></span>
      <span id="hermes-status-text" style="font-weight:600; font-size:12px; color:#f0fdf4;">TodBotAgent [${siteLabel}]: Đang chờ</span>
    </div>
    <button id="hermes-manual-capture" style="margin-top:6px; background:#1e293b; color:#94a3b8; border:1px solid #334155; border-radius:4px; padding:3px 8px; font-size:11px; cursor:pointer; width:100%; transition:all 0.2s;">
      Gửi Turn Cuối Thủ Công
    </button>
  `;
  Object.assign(badge.style, {
    position: "fixed",
    bottom: "24px",
    right: "24px",
    zIndex: "999999",
    background: "rgba(15, 23, 42, 0.94)",
    color: "#f8fafc",
    padding: "10px 14px",
    borderRadius: "10px",
    boxShadow: "0 8px 24px rgba(0,0,0,0.35)",
    backdropFilter: "blur(8px)",
    border: "1px solid rgba(255,255,255,0.12)",
    fontFamily: "system-ui, -apple-system, sans-serif",
    transition: "all 0.3s ease"
  });

  function updateBadge(status, text, dotColor = "#10a37f") {
    const dot = document.getElementById("hermes-status-dot");
    const label = document.getElementById("hermes-status-text");
    if (dot) {
      dot.style.background = dotColor;
      dot.style.boxShadow = `0 0 8px ${dotColor}`;
    }
    if (label) label.textContent = text;
  }

  function ensureBadge() {
    if (!document.getElementById("hermes-bridge-badge")) {
      (document.body || document.documentElement).appendChild(badge);
      setupBadgeEvents();
    }
  }

  function setupBadgeEvents() {
    const btn = document.getElementById("hermes-manual-capture");
    if (btn && !btn.dataset.hermesBound) {
      btn.dataset.hermesBound = "true";
      btn.addEventListener("click", () => {
        captureAndSendResponse(true);
      });
      btn.addEventListener("mouseenter", () => {
        btn.style.color = "#ffffff";
        btn.style.background = "#334155";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.color = "#94a3b8";
        btn.style.background = "#1e293b";
      });
    }
  }

  if (document.body) ensureBadge(); else window.addEventListener("DOMContentLoaded", ensureBadge);
  setInterval(ensureBadge, 2000);

  /**
   * Tính chữ ký nhanh từ text + src ảnh (KHÔNG cần tải ảnh).
   * Dùng để so sánh trùng lặp trước khi fetch base64.
   */
  function computeSignature(text, imgElements) {
    const imgSrcs = imgElements.map(img => img.currentSrc || img.src || "").join(",");
    return `${text}::img_count=${imgElements.length}::img_srcs=${imgSrcs}`;
  }

  // 2. Hàm trích xuất và tải dữ liệu ảnh gốc
  async function extractImagesFromNode(container, directImages = []) {
    const images = [];
    const seenSrcs = new Set();

    let imgElements = [];
    if (container && container.tagName === "IMG") {
      imgElements = [container];
    } else if (container && container.querySelectorAll) {
      imgElements = Array.from(container.querySelectorAll("img"));
    }

    // Gộp ảnh tìm thấy trực tiếp từ candidateImages
    for (const dImg of directImages) {
      if (!imgElements.includes(dImg)) {
        imgElements.push(dImg);
      }
    }

    for (const img of imgElements) {
      const src = img.currentSrc || img.src;
      if (!src || seenSrcs.has(src)) continue;
      seenSrcs.add(src);

      // Bỏ qua avatar nhỏ, emoji
      const isAvatar = src.includes("avatar") || src.includes("profile");
      const isTooSmall = (img.naturalWidth && img.naturalWidth < 60) || (img.width && img.width < 60);
      if (isAvatar || isTooSmall) continue;

      let base64Data = null;

      // Thử fetch trực tiếp từ content script trước
      let fetchOk = false;
      try {
        const controller = new AbortController();
        const tid = setTimeout(() => controller.abort(), 2500);
        const resp = await fetch(src, { signal: controller.signal });
        clearTimeout(tid);
        if (resp.ok) {
          fetchOk = true;
          const blob = await resp.blob();
          base64Data = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => {
              const res = reader.result;
              resolve(typeof res === "string" ? res.split(",")[1] : null);
            };
            reader.readAsDataURL(blob);
          });
        }
        // resp.ok = false → fallback qua background
      } catch (err) {
        // fetch throw (CORS, timeout, network error) → fallback qua background
      }

      // Fallback qua background.js nếu fetch trực tiếp thất bại hoặc resp.ok = false
      if (!fetchOk && typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) {
        try {
          const bgRes = await chrome.runtime.sendMessage({
            type: "hermes-fetch-image",
            url: src
          });
          if (bgRes && bgRes.base64) {
            base64Data = bgRes.base64;
          }
        } catch (bgErr) {
          // background.js không thể tải, bridge_server.py sẽ thử tải URL trực tiếp
        }
      }

      images.push({
        url: src,
        alt: img.alt || `${siteLabel} Generated Image`,
        base64: base64Data,
        width: img.naturalWidth || img.width || 0,
        height: img.naturalHeight || img.height || 0
      });
    }

    return images;
  }

  // 3. Hàm gửi dữ liệu về Local Bridge
  async function sendToBridge(data) {
    try {
      let ok = false;
      let status = 0;
      let bgError = "";
      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) {
        const res = await chrome.runtime.sendMessage({ type: "hermes-turn", url: BRIDGE_URL, data: data });
        ok = !!(res && res.ok);
        status = (res && res.status) || 0;
        bgError = (res && res.error) || "";
      } else {
        const response = await fetch(BRIDGE_URL, {
          method: "POST",
          headers: {
            "Content-Type": "application/json"
          },
          body: JSON.stringify(data)
        });
        ok = response.ok;
        status = response.status;
      }

      if (ok) {
        const imgNotice = data.images && data.images.length ? `, 🖼️ ${data.images.length} ảnh` : "";
        console.log(`[TodBotAgent] Đã gửi thành công Turn #${data.turn_id} (${data.text.length} chars${imgNotice}) [${siteName}]`);
        updateBadge("done", `✅ Đã lưu Turn #${data.turn_id} (${data.text.length} chữ${imgNotice})`, "#22c55e");
        setTimeout(() => {
          updateBadge("idle", `TodBotAgent [${siteLabel}]: Đã sẵn sàng (Turn #${data.turn_id})`, "#10a37f");
        }, 4000);
        return true;
      } else {
        console.warn("[TodBotAgent] Bridge Server phản hồi lỗi:", status, bgError);
        updateBadge("error", `⚠️ Lỗi Bridge (status ${status})${bgError ? " · " + String(bgError).slice(0, 60) : ""}`, "#f59e0b");
        return false;
      }
    } catch (err) {
      console.warn("[TodBotAgent] Không thể kết nối tới Bridge Server:", err.message);
      updateBadge("disconnected", `⚠️ Lỗi gửi: ${String(err.message).slice(0, 60)}`, "#ef4444");
      return false;
    }
  }

  // Kiểm tra xem text có phải chỉ là nhãn "đang suy nghĩ" hay không
  function isThinkingPlaceholder(text) {
    if (!text) return false;
    const lower = text.trim().toLowerCase();
    const thinkingPhrases = ["đang suy nghĩ", "thinking", "thinking...", "thought for", "đã suy nghĩ trong"];
    return thinkingPhrases.some(p => lower === p || (lower.startsWith(p) && lower.length < 40));
  }

  // 4. Bóc tách và gửi câu trả lời (dùng adapter)
  async function captureAndSendResponse(isManual = false) {
    // Tab do ImageGen điều khiển: ảnh đi qua /api/imagegen, không gửi trùng về /api/turn
    if (window.__todbotImageGenTab) return;
    if (!isManual && adapter.isStreaming()) {
      return;
    }

    const latest = adapter.getLatestAssistantMessage();
    if (!latest) {
      if (isManual) alert("Chưa tìm thấy câu trả lời nào của Assistant trên trang!");
      updateBadge("idle", `TodBotAgent [${siteLabel}]: Đã sẵn sàng`, "#10a37f");
      return;
    }

    // Kiểm tra có nội dung thực tế không
    const hasValidContent = (latest.text && latest.text.length > 0) || latest.directImages.length > 0;
    if (!hasValidContent) {
      if (isManual) alert("Chưa tìm thấy văn bản hoặc ảnh hợp lệ để gửi!");
      updateBadge("idle", `TodBotAgent [${siteLabel}]: Đã sẵn sàng`, "#10a37f");
      return;
    }

    // Nếu chỉ có nhãn đang suy nghĩ và không có ảnh nào
    if (!isManual && isThinkingPlaceholder(latest.text) && latest.directImages.length === 0) {
      updateBadge("thinking", `🧠 ${siteLabel} đang suy nghĩ logic...`, "#a855f7");
      return;
    }

    // Tính chữ ký TRƯỚC khi tải ảnh (dùng text + img src, không cần base64)
    const signature = computeSignature(latest.text, latest.directImages);
    if (!isManual && signature === lastSentSignature) {
      updateBadge("idle", `TodBotAgent [${siteLabel}]: Đã sẵn sàng (Turn #${turnIndex})`, "#10a37f");
      return;
    }

    // Bóc tách danh sách ảnh (chỉ khi signature mới)
    updateBadge("extracting", "🖼️ Đang bóc tách ảnh & text...", "#3b82f6");
    const images = await extractImagesFromNode(latest.element, latest.directImages);

    turnIndex++;
    lastSentSignature = signature;

    const payload = {
      turn_id: turnIndex,
      text: latest.text,
      char_count: latest.text.length,
      images: images,
      timestamp: Date.now(),
      url: window.location.href,
      source: siteName,
      manual: isManual
    };

    updateBadge("sending", `Đang gửi Turn #${turnIndex}...`, "#3b82f6");
    const sentOk = await sendToBridge(payload);
    if (!sentOk) {
      // Gửi lỗi thì reset chữ ký và cờ watchdog để còn gửi lại
      lastSentSignature = "";
      watchdogCaptured = false;
      turnIndex = Math.max(0, turnIndex - 1);
    }
  }

  // 5. Kiểm tra trạng thái đang sinh chữ (Streaming) dùng adapter
  function checkStreamingStatus() {
    const currentlyGenerating = adapter.isStreaming();

    if (currentlyGenerating && !isGenerating) {
      isGenerating = true;
      updateBadge("streaming", `⚡ ${siteLabel} đang tạo nội dung...`, "#eab308");
    } else if (!currentlyGenerating && isGenerating) {
      isGenerating = false;
      updateBadge("finalizing", "⏳ Đang chốt nội dung & ảnh...", "#3b82f6");

      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        captureAndSendResponse(false);
      }, 1000);
    }
  }

  const observer = new MutationObserver(() => {
    checkStreamingStatus();
  });

  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true
  });

  setInterval(checkStreamingStatus, 1000);

  // 6. Watchdog dự phòng: gửi turn cuối sau khi văn bản ổn định ~12 giây
  //    Chỉ capture MỘT LẦN cho mỗi text ổn định (reset sau khi gửi).
  let lastSeenText = "";
  let stableTicks = 0;
  setInterval(() => {
    if (adapter.isStreaming()) {
      stableTicks = 0;
      watchdogCaptured = false;
      return;
    }

    const latest = adapter.getLatestAssistantMessage();
    if (!latest || !latest.text || isThinkingPlaceholder(latest.text)) return;

    if (latest.text === lastSeenText) {
      stableTicks++;
    } else {
      lastSeenText = latest.text;
      stableTicks = 0;
      watchdogCaptured = false; // text mới → cho phép capture lại
      return;
    }

    if (stableTicks >= 4 && !watchdogCaptured) {
      watchdogCaptured = true;
      captureAndSendResponse(false);
    }
  }, 3000);

})();

/**
 * TodBotAgent Shopee Interceptor (Page Context / World: MAIN)
 * Chạy trong context của trang shopee.vn để bọc fetch/XMLHttpRequest và theo dõi URL SPA.
 * Chỉ ĐỌC response JSON mà trang đã gọi sẵn khi tải trang,
 * KHÔNG tự gọi API, KHÔNG can thiệp dữ liệu mạng, KHÔNG gửi cookie hay token đi đâu.
 * Dữ liệu response được chuyển qua window.postMessage tới content script (sites/shopee.js).
 */

(function () {
  if (window.__todbot_shopee_interceptor_loaded) return;
  window.__todbot_shopee_interceptor_loaded = true;

  // Hàng đợi lưu tối đa 20 response gần nhất đề phòng shopee.js nạp sau
  window.__todbotShopeeQueue = window.__todbotShopeeQueue || [];

  const SHOPEE_API_PATTERNS = [
    "/api/v4/pdp/get_pc",
    "/api/v4/item/get",
    "/api/v2/item/get",
    "/api/v4/search/search_items",
    "/api/v4/flash_sale/",
    "/api/v4/voucher/",
    "/api/v4/voucher_wallet/",
    "/api/v2/voucher_wallet/"
  ];

  function isTargetApi(urlStr) {
    if (!urlStr || typeof urlStr !== "string") return false;
    return SHOPEE_API_PATTERNS.some(pattern => urlStr.includes(pattern));
  }

  function emitApiResponse(url, data) {
    try {
      window.postMessage({
        type: "__TODBOT_SHOPEE_API__",
        url: url,
        data: data
      }, "*");
    } catch (e) {
      // Bỏ qua lỗi serialize nếu có
    }
  }

  function queueAndEmit(url, data) {
    try {
      if (window.__todbotShopeeQueue.length >= 20) {
        window.__todbotShopeeQueue.shift();
      }
      window.__todbotShopeeQueue.push({ url, data });
    } catch (e) {}
    emitApiResponse(url, data);
  }

  // Lắng nghe tín hiệu shopee.js đã sẵn sàng để phát lại hàng đợi
  window.addEventListener("message", (event) => {
    if (!event.data || event.source !== window) return;
    if (event.data.type === "__TODBOT_SHOPEE_READY__") {
      if (window.__todbotShopeeQueue && window.__todbotShopeeQueue.length > 0) {
        for (const item of window.__todbotShopeeQueue) {
          emitApiResponse(item.url, item.data);
        }
      }
    }
  });

  // 1. Monkey-patch window.fetch
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    window.fetch = async function (...args) {
      const response = await origFetch.apply(this, args);
      try {
        let reqUrl = "";
        if (typeof args[0] === "string") {
          reqUrl = args[0];
        } else if (args[0] && typeof args[0].url === "string") {
          reqUrl = args[0].url;
        } else if (args[0]) {
          reqUrl = String(args[0]);
        }

        if (isTargetApi(reqUrl)) {
          const clone = response.clone();
          clone.json().then(jsonData => {
            queueAndEmit(reqUrl, jsonData);
          }).catch(() => {});
        }
      } catch (err) {
        // Không ảnh hưởng luồng fetch gốc
      }
      return response;
    };
  }

  // 2. Monkey-patch XMLHttpRequest
  if (typeof window.XMLHttpRequest === "function") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__todbot_url = typeof url === "string" ? url : String(url);
      } catch (e) {
        this.__todbot_url = "";
      }
      return origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      if (isTargetApi(this.__todbot_url)) {
        this.addEventListener("load", function () {
          try {
            let data = null;
            if (this.responseType === "json" && this.response) {
              data = this.response;
            } else if (this.responseText) {
              data = JSON.parse(this.responseText);
            }
            if (data) {
              queueAndEmit(this.__todbot_url, data);
            }
          } catch (e) {}
        });
      }
      return origSend.apply(this, args);
    };
  }

  // 3. Hook SPA navigation trong MAIN world và thông báo cho content script
  const origPushState = history.pushState;
  history.pushState = function (...args) {
    const res = origPushState.apply(this, args);
    try {
      window.postMessage({ type: "__TODBOT_URL_CHANGE__", url: window.location.href }, "*");
    } catch (e) {}
    return res;
  };

  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    const res = origReplaceState.apply(this, args);
    try {
      window.postMessage({ type: "__TODBOT_URL_CHANGE__", url: window.location.href }, "*");
    } catch (e) {}
    return res;
  };

  window.addEventListener("popstate", () => {
    try {
      window.postMessage({ type: "__TODBOT_URL_CHANGE__", url: window.location.href }, "*");
    } catch (e) {}
  });
})();

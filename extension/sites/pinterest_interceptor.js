/**
 * TodBotAgent Pinterest Interceptor (Page Context / World: MAIN)
 * Chạy trong context của trang Pinterest để bọc fetch/XMLHttpRequest và theo dõi URL SPA.
 * Chỉ ĐỌC response JSON mà trang đã gọi sẵn khi tải trang,
 * KHÔNG tự gọi API, KHÔNG can thiệp dữ liệu mạng, KHÔNG gửi cookie hay token đi đâu.
 * Giao tiếp với pinterest.js qua kênh MessageChannel riêng tư (bảo mật tuyệt đối, không gắn cờ toàn cục).
 */

(function () {
  if (window.fetch && window.fetch.__pi_interceptor_wrapped) return;

  const ALLOWED_RESOURCES = new Set([
    "BoardFeedResource",
    "BoardResource",
    "BoardSectionPinsResource",
    "BoardSectionsResource",
    "BoardsResource",
    "UserPinsResource",
    "PinResource",
    "BoardlessPinsResource",
    "UserActivityPinsResource"
  ]);

  let extraAllowed = [];
  let acceptedToken = null;
  let privatePort = null;
  const messageQueue = [];

  function postToPort(msg) {
    if (!privatePort || !acceptedToken) return;
    try {
      privatePort.postMessage(Object.assign({ token: acceptedToken }, msg));
    } catch (e) {}
  }

  function forwardMessage(msg) {
    try {
      if (privatePort && acceptedToken) {
        postToPort(msg);
      } else {
        if (messageQueue.length >= 30) {
          messageQueue.shift();
        }
        messageQueue.push(msg);
      }
    } catch (e) {}
  }

  // Handshake riêng tư qua MessageChannel
  window.addEventListener("message", function (event) {
    try {
      if (event.source !== window) return;
      if (event.origin !== window.location.origin) return;
      if (!event.data || typeof event.data !== "object") return;

      if (event.data.type === "__TODBOT_PIN_HELLO__") {
        if (acceptedToken !== null) return; // Chỉ chấp nhận HELLO đầu tiên

        const token = event.data.token;
        if (typeof token !== "string" || !/^[0-9a-f]{32}$/.test(token)) return;

        acceptedToken = token;
        const channel = new MessageChannel();
        privatePort = channel.port1;

        const ALLOWED_EXTRA_RESOURCES = new Set([
          "UserHomefeedResource",
          "BaseSearchResource",
          "RelatedModulesResource",
          "RelatedPinFeedResource"
        ]);

        privatePort.onmessage = function (pe) {
          try {
            if (!pe.data || typeof pe.data !== "object") return;
            if (pe.data.token !== acceptedToken) return;
            if (Array.isArray(pe.data.extraAllowed)) {
              extraAllowed = pe.data.extraAllowed.filter(
                r => typeof r === "string" && ALLOWED_EXTRA_RESOURCES.has(r)
              );
            }
          } catch (e) {}
        };

        window.postMessage(
          { type: "__TODBOT_PIN_PORT__", token: acceptedToken },
          window.location.origin,
          [channel.port2]
        );

        // Xả hàng đợi đệm
        while (messageQueue.length > 0) {
          const m = messageQueue.shift();
          postToPort(m);
        }
      }
    } catch (e) {}
  });

  const RESOURCE_PATH_REGEX = /(?:^|\/)resource\/([A-Za-z]+Resource)\/get\/?$/;

  function parsePathAndQuery(urlStr) {
    try {
      const u = new URL(urlStr, window.location.origin);
      const pq = (u.pathname || "") + (u.search || "");
      return pq.length > 2000 ? pq.slice(0, 2000) : pq;
    } catch {
      const s = String(urlStr || "");
      return s.length > 2000 ? s.slice(0, 2000) : s;
    }
  }

  function containsPinLike(data) {
    if (!data) return false;
    try {
      const str = typeof data === "string" ? data : JSON.stringify(data);
      return str.includes('"Pin"') || str.includes('"pin"');
    } catch {
      return false;
    }
  }

  function handleInterceptedResponse(urlStr, status, getJsonFn) {
    try {
      let u;
      try {
        u = new URL(urlStr, window.location.origin);
      } catch {
        return;
      }

      const pathname = u.pathname || "";
      const isGraphql = pathname.includes("/_graphql");
      const match = pathname.match(RESOURCE_PATH_REGEX);

      let resourceName = "";
      if (match) {
        resourceName = match[1];
      } else if (isGraphql) {
        resourceName = "_graphql";
      } else {
        return;
      }

      const isResourceAllowed = ALLOWED_RESOURCES.has(resourceName) || extraAllowed.includes(resourceName);

      if (resourceName !== "_graphql" && !isResourceAllowed) {
        return;
      }

      // Kiểm tra HTTP block (429, 401/403)
      if (status === 429 || status === 401 || status === 403) {
        forwardMessage({
          kind: "http_block",
          status: status,
          resource: resourceName
        });
        return;
      }

      getJsonFn((data) => {
        try {
          if (!data || typeof data !== "object") return;
          if (resourceName === "_graphql") {
            if (!containsPinLike(data)) return;
          }
          forwardMessage({
            kind: "api",
            resource: resourceName,
            url: parsePathAndQuery(urlStr),
            status: status,
            data: data
          });
        } catch (e) {}
      });
    } catch (e) {}
  }

  // 1. Monkey-patch window.fetch
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch;
    const wrappedFetch = async function (...args) {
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

        const status = response ? response.status : 0;
        handleInterceptedResponse(reqUrl, status, (callback) => {
          try {
            const clone = response.clone();
            clone.json().then(jsonData => {
              callback(jsonData);
            }).catch(() => {});
          } catch (e) {}
        });
      } catch (err) {}
      return response;
    };

    Object.defineProperty(wrappedFetch, "__pi_interceptor_wrapped", {
      value: true,
      enumerable: false,
      configurable: false
    });

    window.fetch = wrappedFetch;
  }

  // 2. Monkey-patch XMLHttpRequest
  if (typeof window.XMLHttpRequest === "function") {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;

    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      try {
        this.__pi_req_url = typeof url === "string" ? url : String(url);
      } catch (e) {
        this.__pi_req_url = "";
      }
      return origOpen.apply(this, [method, url, ...rest]);
    };

    XMLHttpRequest.prototype.send = function (...args) {
      try {
        const reqUrl = this.__pi_req_url;
        this.addEventListener("load", function () {
          try {
            const status = this.status;
            handleInterceptedResponse(reqUrl, status, (callback) => {
              try {
                let data = null;
                if (this.responseType === "json" && this.response) {
                  data = this.response;
                } else if (this.responseText) {
                  data = JSON.parse(this.responseText);
                }
                if (data) callback(data);
              } catch (e) {}
            });
          } catch (e) {}
        });
      } catch (e) {}
      return origSend.apply(this, args);
    };
  }

  // 3. Hook SPA navigation trong MAIN world
  try {
    const origPushState = history.pushState;
    history.pushState = function (...args) {
      const res = origPushState.apply(this, args);
      try {
        forwardMessage({ kind: "nav", url: window.location.href });
      } catch (e) {}
      return res;
    };

    const origReplaceState = history.replaceState;
    history.replaceState = function (...args) {
      const res = origReplaceState.apply(this, args);
      try {
        forwardMessage({ kind: "nav", url: window.location.href });
      } catch (e) {}
      return res;
    };

    window.addEventListener("popstate", () => {
      try {
        forwardMessage({ kind: "nav", url: window.location.href });
      } catch (e) {}
    });
  } catch (e) {}
})();

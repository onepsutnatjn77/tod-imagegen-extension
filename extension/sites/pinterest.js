/**
 * TodBotAgent Pinterest Adapter (V1.3.3 - Taste Data)
 * Trích xuất dữ liệu các pin người dùng đã lưu trên Pinterest:
 * - Hỗ trợ pinterest.com và tất cả ccTLD Pinterest chính thức
 * - Xử lý API responses được intercept từ MAIN world qua MessageChannel bảo mật
 * - Fallback DOM an toàn, throttled MutationObserver 1.5s
 * - Khắc phục các lỗi P2: Không dùng biến toàn cục window, MessageChannel handshake,
 *   reset state khi đổi trang, chống overwrite bằng giá trị rỗng.
 * - Floating Widget góc dưới phải hiển thị số pin và nhịp độ.
 */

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

const RESERVED_FIRST_SEGMENTS = new Set([
  "pin",
  "search",
  "ideas",
  "today",
  "settings",
  "login",
  "signup",
  "business",
  "_",
  "resource",
  "_ngjs",
  "oauth",
  "password",
  "explore",
  "news_hub",
  "notifications",
  "messages",
  "categories",
  "topics",
  "videos",
  "shopping",
  "_tools",
  "edit",
  "pin-builder",
  "pin-creation-tool",
  "about",
  "homefeed"
]);

const BLOCKED_DOM_SELECTORS = [
  '[data-test-id="fullPageSignupModal"]',
  '[data-test-id="login-modal"]',
  '[data-test-id="signup"]',
  'div[role="dialog"] input[type="password"]'
];

function cleanText(text, maxLen = 0) {
  if (text === null || text === undefined) return "";
  let s = String(text);
  // Strip HTML
  s = s.replace(/<[^>]*>/g, "");
  // Collapse whitespace
  s = s.replace(/\s+/g, " ").trim();
  // NFC Unicode normalization (preserves Vietnamese characters)
  s = s.normalize("NFC");
  if (maxLen > 0 && s.length > maxLen) {
    s = s.slice(0, maxLen);
  }
  return s;
}

const PinterestAdapter = {
  name: "pinterest",

  /**
   * Kiểm tra URL có phải là Pinterest hợp lệ không.
   */
  match(url) {
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return PINTEREST_DOMAINS.some(
        domain => hostname === domain || hostname.endsWith("." + domain)
      );
    } catch {
      return false;
    }
  },

  /**
   * Phân tích ngữ cảnh trang hiện tại từ URL.
   */
  pageContext(url) {
    try {
      const u = new URL(url);
      const pathname = u.pathname.replace(/\/+$/, "");
      const segments = pathname.split("/").filter(Boolean);
      if (segments.length === 0) return { type: "home" };

      if (segments[0] === "homefeed") {
        return { type: "home" };
      }

      // /pin/<digits>
      if (segments[0] === "pin" && segments.length === 2 && /^\d+$/.test(segments[1])) {
        return { type: "pin", pin_id: segments[1] };
      }

      if (RESERVED_FIRST_SEGMENTS.has(segments[0])) {
        return { type: "other" };
      }

      const username = segments[0];

      // Profile: /<user>, /<user>/_saved, /<user>/_saved/boards, /<user>/_created, /<user>/pins
      if (segments.length === 1) {
        return { type: "profile", username };
      }
      if (segments.length >= 2 && ["_saved", "_created"].includes(segments[1])) {
        return { type: "profile", username, subpage: segments[2] || segments[1] };
      }
      if (segments.length === 2 && ["pins", "boards"].includes(segments[1])) {
        return { type: "profile", username, subpage: segments[1] };
      }

      // Section: /<user>/<board>/<section>
      if (segments.length === 3) {
        return {
          type: "section",
          username,
          board_slug: segments[1],
          section_slug: segments[2]
        };
      }

      // Board: /<user>/<board>
      if (segments.length === 2) {
        return {
          type: "board",
          username,
          board_slug: segments[1]
        };
      }

      return { type: "other" };
    } catch {
      return { type: "other" };
    }
  },

  /**
   * Validate và làm tròn kích thước ảnh (width/height), trả về số nguyên dương hoặc null.
   */
  validateDim(d) {
    if (typeof d === "number" && Number.isFinite(d)) {
      const r = Math.round(d);
      return r > 0 ? r : null;
    }
    if (typeof d === "string" && /^\d+$/.test(d)) {
      const n = parseInt(d, 10);
      return n > 0 ? n : null;
    }
    return null;
  },

  /**
   * Chuẩn hoá và chọn ảnh chất lượng tốt nhất từ images object.
   */
  normalizeImage(images) {
    if (!images || typeof images !== "object") {
      return { image_url: "", width: null, height: null };
    }

    const preferenceKeys = [
      "orig", "images_orig", "imageSpec_orig",
      "736x", "imageSpec_736x",
      "image_large_url",
      "564x", "474x", "236x", "170x"
    ];

    function validateUrl(u) {
      if (!u || typeof u !== "string") return "";
      try {
        const parsed = new URL(u);
        if (parsed.protocol !== "https:") return "";
        const h = parsed.hostname.toLowerCase();
        if (h === "pinimg.com" || h.endsWith(".pinimg.com")) {
          return u;
        }
        return "";
      } catch {
        return "";
      }
    }

    const validateDim = (d) => this.validateDim(d);

    for (const k of preferenceKeys) {
      const val = images[k];
      if (!val) continue;

      if (typeof val === "string") {
        const validated = validateUrl(val);
        if (validated) {
          return {
            image_url: validated,
            width: validateDim(images.width),
            height: validateDim(images.height)
          };
        }
      } else if (typeof val === "object") {
        const u = val.url || val.image_url || val.src;
        const validated = validateUrl(u);
        if (validated) {
          return {
            image_url: validated,
            width: validateDim(val.width),
            height: validateDim(val.height)
          };
        }
      }
    }

    // Direct url/image_url fallback
    const directUrl = validateUrl(images.url || images.image_url);
    if (directUrl) {
      return {
        image_url: directUrl,
        width: validateDim(images.width),
        height: validateDim(images.height)
      };
    }

    return { image_url: "", width: null, height: null };
  },

  /**
   * Nâng cấp URL ảnh kích thước nhỏ lên 736x. Không tự đoán originals.
   */
  upgradeImageUrl(url) {
    if (!url || typeof url !== "string") return url || "";
    try {
      const u = new URL(url);
      const h = u.hostname.toLowerCase();
      if (h !== "pinimg.com" && !h.endsWith(".pinimg.com")) {
        return url;
      }
      u.pathname = u.pathname.replace(/^\/(?:\d+x\d*|\d+x)\//, "/736x/");
      return u.toString();
    } catch {
      return url;
    }
  },

  /**
   * Phân tích srcset để lấy URL có descriptor lớn nhất.
   */
  parseSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return "";
    const candidates = srcset.split(",").map(s => s.trim()).filter(Boolean);
    if (candidates.length === 0) return "";

    let bestUrl = "";
    let bestScore = -1;

    for (const candidate of candidates) {
      const parts = candidate.split(/\s+/);
      const u = parts[0];
      const desc = parts[1] || "";
      let score = 1;

      if (desc.endsWith("w")) {
        const w = parseFloat(desc.slice(0, -1));
        if (!isNaN(w)) score = w;
      } else if (desc.endsWith("x")) {
        const x = parseFloat(desc.slice(0, -1));
        if (!isNaN(x)) score = x * 500;
      }

      if (score > bestScore) {
        bestScore = score;
        bestUrl = u;
      }
    }

    return bestUrl;
  },

  /**
   * Chuyển đổi định dạng ngày tháng sang ISO UTC.
   */
  toIso(value) {
    if (value === null || value === undefined || value === "") return null;
    try {
      if (typeof value === "number") {
        const ms = value < 1e11 ? value * 1000 : value;
        const d = new Date(ms);
        return isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, "Z");
      }
      if (typeof value === "string") {
        if (/^\d+$/.test(value)) {
          const num = parseInt(value, 10);
          const ms = num < 1e11 ? num * 1000 : num;
          const d = new Date(ms);
          return isNaN(d.getTime()) ? null : d.toISOString().replace(/\.\d{3}Z$/, "Z");
        }
        const parsed = Date.parse(value);
        if (isNaN(parsed)) return null;
        return new Date(parsed).toISOString().replace(/\.\d{3}Z$/, "Z");
      }
      return null;
    } catch {
      return null;
    }
  },

  /**
   * Chuẩn hoá 1 pin về định dạng chuẩn canonical pin hoặc null nếu không hợp lệ.
   */
  normalizePin(raw, ctx = {}) {
    if (!raw || typeof raw !== "object") return null;

    // Loại bỏ non-pin
    if (raw.type && raw.type !== "pin") return null;
    if (raw.is_promoted === true || raw.promoter) return null;

    // pin_id
    const candidateIds = [raw.id, raw.entityId, raw.node_id];
    let pinIdStr = "";
    for (const cid of candidateIds) {
      if (cid !== undefined && cid !== null) {
        const s = String(cid).trim();
        if (/^\d{1,25}$/.test(s)) {
          pinIdStr = s;
          break;
        }
      }
    }
    if (!pinIdStr) return null;

    // image
    const imgObj = this.normalizeImage(raw.images ?? raw);
    if (!imgObj.image_url) return null;

    // title, description, alt_text
    const rawTitle = raw.title || raw.grid_title || raw.seo_title || raw.rich_summary?.display_name || raw.seo_alt_text || raw.auto_alt_text || "";
    const rawDesc = raw.description || raw.closeup_unified_description || raw.closeup_description || "";
    const rawAlt = raw.alt_text || raw.auto_alt_text || raw.seo_alt_text || raw.accessibility_text || "";

    let title = cleanText(rawTitle, 300);
    const description = cleanText(rawDesc, 2000);
    const alt_text = cleanText(rawAlt, 1000);

    // P2-1: Nếu title còn trống, điền từ grid_title, rich_summary.display_name, seo_alt_text/auto_alt_text, hoặc alt_text
    if (!title) {
      const fallbackTitle = raw.grid_title || raw.rich_summary?.display_name || raw.seo_alt_text || raw.auto_alt_text || alt_text;
      if (fallbackTitle) {
        title = cleanText(fallbackTitle, 300);
      }
    }

    // dominant_color
    let dominant_color = null;
    if (typeof raw.dominant_color === "string" && /^#[0-9a-fA-F]{6}$/.test(raw.dominant_color)) {
      dominant_color = raw.dominant_color;
    }

    // link
    let link = null;
    const rawLink = raw.link || raw.tracked_link;
    if (typeof rawLink === "string" && (rawLink.startsWith("http://") || rawLink.startsWith("https://"))) {
      link = rawLink.slice(0, 2000);
    }

    // board
    const boardRaw = raw.board || ctx.board || null;
    let board_id = null;
    let board_name = null;
    let board_url = null;
    if (boardRaw && typeof boardRaw === "object") {
      board_id = boardRaw.id ? String(boardRaw.id) : (boardRaw.board_id ? String(boardRaw.board_id) : null);
      board_name = cleanText(boardRaw.name, 300) || null;
      if (boardRaw.url) {
        try {
          board_url = new URL(boardRaw.url, ctx.page_url || "https://www.pinterest.com").toString();
        } catch {
          board_url = String(boardRaw.url);
        }
      }
    }

    // section
    let section = null;
    if (raw.board_section && typeof raw.board_section === "object") {
      section = cleanText(raw.board_section.title || raw.board_section.name, 300) || null;
    } else if (ctx.section) {
      section = cleanText(ctx.section, 300) || null;
    }

    // saved_at
    const saved_at = this.toIso(raw.created_at);

    // collected_at & source_url
    const source_url = ctx.page_url || "";
    const collected_at = ctx.now || (new Date().toISOString().replace(/\.\d{3}Z$/, "Z"));

    return {
      pin_id: pinIdStr,
      title,
      description,
      alt_text,
      image_url: imgObj.image_url,
      width: imgObj.width,
      height: imgObj.height,
      dominant_color,
      link,
      board_id,
      board_name,
      board_url,
      section,
      saved_at,
      source_url,
      collected_at
    };
  },

  /**
   * Trích xuất các pin từ JSON response (Resource API, GraphQL, __PWS_DATA__).
   */
  extractPins(json, ctx = {}) {
    if (!json || typeof json !== "object") {
      return { pins: [], board: null, bookmark: null };
    }

    const pinMap = new Map();
    let board = ctx.board || null;
    let bookmark = null;

    if (json.resource_response) {
      bookmark = json.resource_response.bookmark || null;
    }

    // Nếu là BoardResource
    if (ctx.resource === "BoardResource" || json.resource?.name === "BoardResource") {
      board = this.extractBoard(json);
    }

    const targetSlug = ctx.board_slug || (ctx.page_url ? this.pageContext(ctx.page_url).board_slug : null);

    const self = this;

    function mergePinIntoMap(candidate) {
      const normalized = self.normalizePin(candidate, Object.assign({}, ctx, { board }));
      if (!normalized) return;

      // P1-1 Fallback (a): Lấy board từ thông tin embedded trong pin nếu khớp targetSlug của trang hiện tại
      if (targetSlug) {
        let candBoardObj = null;
        if (candidate.board && typeof candidate.board === "object") {
          const b = candidate.board;
          const bUrl = String(b.url || "");
          const bSlug = self.pageContext(bUrl).board_slug || (bUrl.split("/").filter(Boolean).pop());
          if (bSlug && bSlug.toLowerCase() === targetSlug.toLowerCase()) {
            candBoardObj = self.extractBoard(b);
          }
        } else if (candidate.board_id || candidate.board_url) {
          const bUrl = String(candidate.board_url || "");
          const bSlug = self.pageContext(bUrl).board_slug || (bUrl.split("/").filter(Boolean).pop());
          if (bSlug && bSlug.toLowerCase() === targetSlug.toLowerCase()) {
            candBoardObj = self.extractBoard({
              id: candidate.board_id,
              name: candidate.board_name,
              url: candidate.board_url
            });
          }
        }

        if (candBoardObj) {
          if (!board) {
            board = candBoardObj;
          } else {
            if (!board.board_id && candBoardObj.board_id) board.board_id = candBoardObj.board_id;
            if (!board.name && candBoardObj.name) board.name = candBoardObj.name;
            if (!board.url && candBoardObj.url) board.url = candBoardObj.url;
            if (board.pin_count === null && candBoardObj.pin_count !== null) board.pin_count = candBoardObj.pin_count;
            if (board.section_count === null && candBoardObj.section_count !== null) board.section_count = candBoardObj.section_count;
          }
        }
      }

      const pid = normalized.pin_id;
      if (!pinMap.has(pid)) {
        pinMap.set(pid, normalized);
      } else {
        const existing = pinMap.get(pid);
        // First wins, later fills in empties
        for (const [k, v] of Object.entries(normalized)) {
          if (
            (existing[k] === null || existing[k] === undefined || existing[k] === "") &&
            (v !== null && v !== undefined && v !== "")
          ) {
            existing[k] = v;
          }
        }
      }
    }

    // 1. Kiểm tra resource_response.data trực tiếp
    const resData = json.resource_response?.data;
    if (resData) {
      if (Array.isArray(resData)) {
        for (const item of resData) {
          if (item && typeof item === "object") {
            mergePinIntoMap(item);
          }
        }
      } else if (typeof resData === "object") {
        if (resData.type === "pin" || resData.id) {
          mergePinIntoMap(resData);
        }
      }
    }

    // 2. Đệ quy tìm kiếm sâu (tối đa depth 8, 5000 nodes)
    let nodeCount = 0;
    function walk(node, depth) {
      if (!node || typeof node !== "object" || depth > 8 || nodeCount > 5000) return;
      nodeCount++;

      if (Array.isArray(node)) {
        for (const el of node) {
          walk(el, depth + 1);
        }
        return;
      }

      // Không đi sâu vào các node non-pin (story, board, user) hoặc quảng cáo
      const t = node.type;
      if (t === "story" || t === "board" || t === "user") return;
      if (node.is_promoted === true || node.promoter) return;

      const isPinType = node.type === "pin" || node.__typename === "Pin";
      const hasId = !!(node.id || node.entityId || node.node_id);
      if (isPinType && hasId) {
        mergePinIntoMap(node);
      }

      for (const key of Object.keys(node)) {
        // Tránh lặp vô hạn
        if (key === "parent" || key === "_owner") continue;
        walk(node[key], depth + 1);
      }
    }

    walk(json, 0);

    return {
      pins: Array.from(pinMap.values()),
      board: board || null,
      bookmark: bookmark || null
    };
  },

  /**
   * Trích xuất thông tin 1 board từ BoardResource response.
   */
  extractBoard(json) {
    if (!json || typeof json !== "object") return null;
    const b = json.resource_response?.data || json.data || json;
    if (!b || typeof b !== "object") return null;

    const board_id = b.id ? String(b.id) : (b.board_id ? String(b.board_id) : "");
    if (!board_id) return null;

    let privacy = null;
    if (b.privacy === "secret" || b.is_secret === true) {
      privacy = "secret";
    } else if (b.privacy === "public" || b.is_secret === false) {
      privacy = "public";
    }

    return {
      board_id,
      name: cleanText(b.name, 300),
      url: b.url || "",
      description: cleanText(b.description, 2000),
      pin_count: (typeof b.pin_count === "number" && b.pin_count >= 0) ? b.pin_count : null,
      section_count: (typeof b.section_count === "number" && b.section_count >= 0) ? b.section_count : null,
      owner_username: b.owner?.username || b.creator?.username || b.owner_username || "",
      privacy
    };
  },

  /**
   * P1-1 Fallback (b): Trích xuất thông tin board từ DOM (__PWS_DATA__ hoặc h1/header).
   */
  extractBoardFromDOM(doc, ctx = {}) {
    if (!doc) return null;
    const pageUrl = ctx.page_url || (typeof window !== "undefined" ? window.location.href : "");
    const context = ctx.type ? ctx : this.pageContext(pageUrl);
    const boardSlug = ctx.board_slug || context.board_slug || "";

    let foundBoard = null;

    // 1. Kiểm tra __PWS_DATA__ hoặc __PWS_INITIAL_PROPS__
    const scriptPws = doc.getElementById("__PWS_DATA__") || doc.getElementById("__PWS_INITIAL_PROPS__");
    if (scriptPws && scriptPws.textContent) {
      try {
        const pwsJson = JSON.parse(scriptPws.textContent);
        const self = this;
        function searchPwsBoard(node, depth) {
          if (!node || typeof node !== "object" || depth > 8) return null;
          if (Array.isArray(node)) {
            for (const item of node) {
              const res = searchPwsBoard(item, depth + 1);
              if (res) return res;
            }
            return null;
          }
          const isBoard = node.type === "board" || node.__typename === "Board" || (node.id && node.name && node.url);
          if (isBoard && (node.id || node.board_id)) {
            const bUrl = String(node.url || "");
            const bSlug = self.pageContext(bUrl).board_slug || (bUrl.split("/").filter(Boolean).pop());
            if (!boardSlug || (bSlug && bSlug.toLowerCase() === boardSlug.toLowerCase())) {
              return node;
            }
          }
          for (const k of Object.keys(node)) {
            if (k === "parent" || k === "_owner") continue;
            const res = searchPwsBoard(node[k], depth + 1);
            if (res) return res;
          }
          return null;
        }
        const pwsBoardNode = searchPwsBoard(pwsJson, 0);
        if (pwsBoardNode) {
          foundBoard = this.extractBoard(pwsBoardNode);
        }
      } catch {}
    }

    // 2. Fallback DOM h1 & board header
    const h1 = doc.querySelector('[data-test-id="board-header-name"] h1, [data-test-id="board-header"] h1, h1');
    const h1Name = h1 ? cleanText(h1.textContent, 300) : "";

    let pinCount = null;
    let sectionCount = null;
    const headerEl = doc.querySelector('[data-test-id="board-header"], header, main');
    if (headerEl) {
      const text = headerEl.textContent || "";
      const mPins = text.match(/(\d+)\s*(?:pins|ghim|Pin|Ghim)/i);
      if (mPins) {
        const pc = parseInt(mPins[1], 10);
        if (!isNaN(pc) && pc >= 0) pinCount = pc;
      }
      const mSec = text.match(/(\d+)\s*(?:sections|mục|phần)/i);
      if (mSec) {
        const sc = parseInt(mSec[1], 10);
        if (!isNaN(sc) && sc >= 0) sectionCount = sc;
      }
    }

    if (foundBoard) {
      if (!foundBoard.name && h1Name) foundBoard.name = h1Name;
      if (foundBoard.pin_count === null && pinCount !== null) foundBoard.pin_count = pinCount;
      if (foundBoard.section_count === null && sectionCount !== null) foundBoard.section_count = sectionCount;
      return foundBoard;
    }

    if (h1Name) {
      let bUrl = "";
      try {
        bUrl = pageUrl ? new URL(pageUrl, "https://www.pinterest.com").pathname : "";
      } catch {
        bUrl = String(pageUrl || "");
      }
      return {
        board_id: null,
        name: h1Name,
        url: bUrl,
        description: "",
        pin_count: pinCount,
        section_count: sectionCount,
        owner_username: context.username || "",
        privacy: null
      };
    }

    return null;
  },

  /**
   * Trích xuất danh sách boards từ BoardsResource response.
   */
  extractBoards(json) {
    if (!json || typeof json !== "object") return [];
    const list = json.resource_response?.data || json.data || [];
    if (!Array.isArray(list)) return [];
    const boards = [];
    for (const b of list) {
      const boardObj = this.extractBoard(b);
      if (boardObj) boards.push(boardObj);
    }
    return boards;
  },

  /**
   * Fallback parse từ DOM Pinterest.
   */
  parseFromDOM(doc, ctx = {}) {
    if (!doc) return [];

    const pageUrl = ctx.page_url || "";
    const isInitialPage = !ctx.initial_url || !pageUrl || ctx.initial_url === pageUrl;

    // 1. Kiểm tra <script id="__PWS_DATA__"> hoặc <script id="__PWS_INITIAL_PROPS__"> (chỉ khi ở trang ban đầu)
    if (isInitialPage) {
      const scriptPws = doc.getElementById("__PWS_DATA__") || doc.getElementById("__PWS_INITIAL_PROPS__");
      if (scriptPws && scriptPws.textContent) {
        try {
          const jsonData = JSON.parse(scriptPws.textContent);
          const extracted = this.extractPins(jsonData, ctx);
          if (extracted && extracted.pins && extracted.pins.length > 0) {
            let pins = extracted.pins;
            if (ctx.type === "pin" && ctx.pin_id) {
              pins = pins.filter(p => p.pin_id === ctx.pin_id);
            }
            if (pins.length > 0) {
              return pins;
            }
          }
        } catch (e) {}
      }
    }

    // 2. Duyệt các element pin trong DOM
    const pinEls = doc.querySelectorAll('[data-test-id="pin"], [data-test-id="pinWrapper"], div[data-grid-item]');
    const results = [];
    const seenIds = new Set();

    for (const el of pinEls) {
      // Chỉ tìm <a> nằm bên trong pin container này
      const linkEl = el.querySelector('a[href*="/pin/"]');
      if (!linkEl) continue;

      const href = linkEl.getAttribute("href") || "";
      const match = href.match(/\/pin\/(\d{1,25})\/?/);
      if (!match) continue;

      const pinId = match[1];
      // Trên trang pin chi tiết, chỉ lấy đúng pin của trang đó
      if (ctx.type === "pin" && ctx.pin_id && pinId !== ctx.pin_id) {
        continue;
      }
      if (seenIds.has(pinId)) continue;

      // Image
      const imgEl = el.querySelector("img");
      let imageUrl = "";
      if (imgEl) {
        const srcset = imgEl.getAttribute("srcset") || "";
        const bestSrc = this.parseSrcset(srcset);
        imageUrl = bestSrc || imgEl.getAttribute("src") || "";
      }
      imageUrl = this.upgradeImageUrl(imageUrl);
      if (!imageUrl) continue;

      // Title & alt
      const titleEl = el.querySelector('[data-test-id="pinTitle"]');
      const title = cleanText(titleEl ? titleEl.textContent : "", 300);
      const alt_text = cleanText(imgEl ? (imgEl.getAttribute("alt") || "") : "", 1000);

      const pin = this.normalizePin({
        id: pinId,
        title,
        alt_text,
        images: {
          orig: { url: imageUrl }
        }
      }, ctx);

      if (pin) {
        seenIds.add(pinId);
        results.push(pin);
      }
    }

    return results;
  },

  /**
   * Phát hiện trang bị chặn: login wall, captcha, rate limited.
   */
  isBlockedPage(doc, url = "") {
    if (url) {
      try {
        const u = new URL(url);
        const path = u.pathname.toLowerCase();
        if (path.startsWith("/login") || path.startsWith("/signup") || path.startsWith("/oauth")) {
          return "login_wall";
        }
        if (path.includes("/challenge") || path.includes("captcha") || u.search.includes("captcha")) {
          return "captcha";
        }
      } catch (e) {}
    }

    if (!doc) return null;

    // 1. Kiểm tra modal/form login wall
    for (const sel of BLOCKED_DOM_SELECTORS) {
      try {
        if (doc.querySelector(sel)) {
          return "login_wall";
        }
      } catch (e) {}
    }

    // 2. Kiểm tra captcha challenge hiển thị rõ ràng (visible)
    const challengeIframes = doc.querySelectorAll(
      'iframe[src*="recaptcha/api2/bframe"], iframe[src*="/challenge"], iframe[src*="hcaptcha.com/challenge"], iframe[src*="arkoselabs"]'
    );
    for (const iframe of challengeIframes) {
      try {
        if (iframe.hidden) continue;
        const style = iframe.getAttribute("style") || "";
        if (/\bdisplay\s*:\s*none\b/i.test(style) || /\bvisibility\s*:\s*hidden\b/i.test(style) || /\bopacity\s*:\s*0\b/i.test(style)) {
          continue;
        }
        if (doc.defaultView && doc.defaultView.getComputedStyle) {
          try {
            const cs = doc.defaultView.getComputedStyle(iframe);
            if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") {
              continue;
            }
          } catch {}
        }
        const w = iframe.offsetWidth !== undefined ? iframe.offsetWidth : (parseInt(iframe.getAttribute("width") || "0", 10) || 0);
        const h = iframe.offsetHeight !== undefined ? iframe.offsetHeight : (parseInt(iframe.getAttribute("height") || "0", 10) || 0);
        if (w > 50 && h > 50) {
          return "captcha";
        }
      } catch (e) {}
    }

    // 3. Kiểm tra trang/modal challenge của Pinterest
    try {
      const challengeEl = doc.querySelector('[data-test-id*="challenge"], [data-test-id*="captcha"]');
      if (challengeEl && !challengeEl.hidden) {
        const style = challengeEl.getAttribute("style") || "";
        if (!/\bdisplay\s*:\s*none\b/i.test(style) && !/\bvisibility\s*:\s*hidden\b/i.test(style)) {
          const w = challengeEl.offsetWidth !== undefined ? challengeEl.offsetWidth : 100;
          const h = challengeEl.offsetHeight !== undefined ? challengeEl.offsetHeight : 100;
          if (w > 50 && h > 50) {
            return "captcha";
          }
        }
      }
    } catch (e) {}

    // 4. Kiểm tra text "Log in to see more" / "Đăng nhập để xem thêm" khi không có pin nào
    try {
      const bodyText = doc.body ? doc.body.textContent || "" : "";
      if (
        (bodyText.includes("Log in to see more") || bodyText.includes("Đăng nhập để xem thêm")) &&
        !doc.querySelector('[data-test-id="pin"]')
      ) {
        return "login_wall";
      }
    } catch (e) {}

    return null;
  },

  /**
   * Chia nhỏ danh sách pin thành các batch an toàn để gửi qua bridge.
   */
  buildBatches(pins, maxPins = 200, maxBytes = 1800000) {
    if (!Array.isArray(pins) || pins.length === 0) return [];
    const batches = [];
    let currentBatch = [];
    let currentBytes = 2; // "[]"

    const textEncoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
    function calcBytes(str) {
      if (textEncoder) return textEncoder.encode(str).length;
      if (typeof Buffer !== "undefined") return Buffer.from(str, "utf8").length;
      let s = 0;
      for (let i = 0; i < str.length; i++) {
        const code = str.charCodeAt(i);
        if (code <= 0x7f) s += 1;
        else if (code <= 0x7ff) s += 2;
        else if (code >= 0xd800 && code <= 0xdbff) { s += 4; i++; }
        else s += 3;
      }
      return s;
    }

    for (const pin of pins) {
      const pinJson = JSON.stringify(pin);
      const pinBytes = calcBytes(pinJson) + 1; // +1 comma

      if (
        currentBatch.length >= maxPins ||
        (currentBatch.length > 0 && currentBytes + pinBytes > maxBytes)
      ) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 2;
      }

      currentBatch.push(pin);
      currentBytes += pinBytes;
    }

    if (currentBatch.length > 0) {
      batches.push(currentBatch);
    }

    return batches;
  },

  /**
   * Tính hash chuỗi ổn định từ danh sách pin ids đã sắp xếp.
   */
  computeHash(pinIds) {
    if (!Array.isArray(pinIds) || pinIds.length === 0) return "";
    return pinIds.map(String).sort().join(",");
  }
};

// ==========================================
// Browser Runtime (ISOLATED World)
// ==========================================
(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;
  if (!PinterestAdapter.match(window.location.href)) return;

  const sessionStore = new Map(); // pin_id -> canonical pin
  const sentIds = new Set();
  const sentBoardHashes = new Set();
  const initialLoadUrl = window.location.href;
  let currentContext = PinterestAdapter.pageContext(window.location.href);

  function getPageKey(ctx) {
    return `${ctx.type || ""}:${ctx.username || ""}:${ctx.board_slug || ""}:${ctx.section_slug || ""}:${ctx.pin_id || ""}`;
  }
  let lastPageKey = getPageKey(currentContext);

  let currentBoard = null;
  if (currentContext.type === "board" || currentContext.type === "section") {
    currentBoard = PinterestAdapter.extractBoardFromDOM(document, {
      page_url: window.location.href,
      type: currentContext.type,
      username: currentContext.username,
      board_slug: currentContext.board_slug
    });
  }
  let lastUrl = window.location.href;
  let debounceTimer = null;
  let retryCount = 0;
  let isBlocked = false;
  let blockedReason = null;
  let blockedReported = false;
  let resendRequested = false;
  let captureAllEnabled = false;
  let lastApiDataTime = 0;
  let autoScrollActive = false;
  let autoScrollStep = 0;
  let lastScrollPinCount = 0;
  let consecutiveStagnantSteps = 0;
  let isDomOnlyMode = false;
  let isSendingPins = false;

  // Lấy cài đặt capture_all từ storage
  if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
    chrome.storage.local.get(["pinterest_capture_all"], (res) => {
      if (res && res.pinterest_capture_all) {
        captureAllEnabled = true;
        sendExtraAllowedToInterceptor();
      }
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === "local" && changes.pinterest_capture_all) {
        captureAllEnabled = !!changes.pinterest_capture_all.newValue;
        sendExtraAllowedToInterceptor();
      }
    });
  }

  // 1. Tạo badge UI (bottom-right, accent #e60023, textContent only)
  let badgeEl = null;
  let statusLine1 = null;
  let statusLine2 = null;
  let btnSendNow = null;
  let btnAutoScroll = null;

  function ensureBadge() {
    if (document.getElementById("todbot-pinterest-badge")) return;

    badgeEl = document.createElement("div");
    badgeEl.id = "todbot-pinterest-badge";

    Object.assign(badgeEl.style, {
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
      border: "1px solid rgba(230, 0, 35, 0.3)",
      fontFamily: "system-ui, -apple-system, sans-serif",
      fontSize: "12px",
      lineHeight: "1.4",
      minWidth: "180px",
      maxWidth: "280px",
      transition: "all 0.3s ease"
    });

    const header = document.createElement("div");
    header.style.display = "flex";
    header.style.alignItems = "center";
    header.style.gap = "8px";

    const dot = document.createElement("span");
    dot.id = "todbot-pin-dot";
    Object.assign(dot.style, {
      width: "10px",
      height: "10px",
      borderRadius: "50%",
      background: "#e60023",
      boxShadow: "0 0 8px #e60023",
      flexShrink: "0"
    });

    statusLine1 = document.createElement("span");
    statusLine1.id = "todbot-pin-line1";
    statusLine1.style.fontWeight = "600";
    statusLine1.style.color = "#fff5f2";
    statusLine1.textContent = "Pinterest: 0 pin";

    header.appendChild(dot);
    header.appendChild(statusLine1);

    statusLine2 = document.createElement("div");
    statusLine2.id = "todbot-pin-line2";
    Object.assign(statusLine2.style, {
      marginTop: "4px",
      fontSize: "11px",
      color: "#cbd5e1",
      whiteSpace: "nowrap",
      overflow: "hidden",
      textOverflow: "ellipsis"
    });
    statusLine2.textContent = "Đang chờ";

    const btnContainer = document.createElement("div");
    btnContainer.style.display = "flex";
    btnContainer.style.gap = "6px";
    btnContainer.style.marginTop = "8px";

    btnSendNow = document.createElement("button");
    btnSendNow.id = "todbot-pin-btn-send";
    Object.assign(btnSendNow.style, {
      background: "#1e293b",
      color: "#94a3b8",
      border: "1px solid #334155",
      borderRadius: "4px",
      padding: "3px 8px",
      fontSize: "11px",
      cursor: "pointer",
      flex: "1",
      transition: "all 0.2s"
    });
    btnSendNow.textContent = "Gửi ngay";
    btnSendNow.addEventListener("click", () => {
      if (isBlocked) {
        const stillBlocked = PinterestAdapter.isBlockedPage(document, window.location.href);
        if (stillBlocked) {
          blockedReason = stillBlocked;
          updateBadge(`Pinterest chặn (${stillBlocked}) – đã dừng`, "#ef4444");
          return;
        } else {
          isBlocked = false;
          blockedReason = null;
          blockedReported = false;
          updateBadge("Đã mở chặn, đang gửi...", "#3b82f6");
        }
      }
      retryCount = 0;
      sendPendingPins();
    });

    btnAutoScroll = document.createElement("button");
    btnAutoScroll.id = "todbot-pin-btn-scroll";
    Object.assign(btnAutoScroll.style, {
      background: "#1e293b",
      color: "#94a3b8",
      border: "1px solid #334155",
      borderRadius: "4px",
      padding: "3px 8px",
      fontSize: "11px",
      cursor: "pointer",
      flex: "1",
      transition: "all 0.2s"
    });
    btnAutoScroll.textContent = "Cuộn chậm";
    btnAutoScroll.addEventListener("click", toggleAutoScroll);

    btnContainer.appendChild(btnSendNow);
    btnContainer.appendChild(btnAutoScroll);

    badgeEl.appendChild(header);
    badgeEl.appendChild(statusLine2);
    badgeEl.appendChild(btnContainer);

    (document.body || document.documentElement).appendChild(badgeEl);
    updateBadge();
  }

  function updateBadge(line2, dotColor = "#e60023") {
    ensureBadge();
    if (isBlocked) {
      if (statusLine1) statusLine1.textContent = `Pinterest: ${sessionStore.size} pin`;
      if (statusLine2) statusLine2.textContent = `Pinterest chặn (${blockedReason || "chặn"}) – đã dừng`;
      const dot = document.getElementById("todbot-pin-dot");
      if (dot) {
        dot.style.background = "#ef4444";
        dot.style.boxShadow = "0 0 8px #ef4444";
      }
      return;
    }

    const isAllowedPage = ["board", "section", "profile", "pin"].includes(currentContext.type) || captureAllEnabled;
    if (!isAllowedPage) {
      if (statusLine1) statusLine1.textContent = "Pinterest: không phải board";
      if (statusLine2) statusLine2.textContent = line2 || "Bỏ qua";
      const dot = document.getElementById("todbot-pin-dot");
      if (dot) {
        dot.style.background = "#64748b";
        dot.style.boxShadow = "none";
      }
      return;
    }

    if (statusLine1) {
      statusLine1.textContent = currentBoard?.name ? `Pinterest: "${currentBoard.name}"` : `Pinterest: ${sessionStore.size} pin`;
    }
    if (statusLine2) {
      statusLine2.textContent = line2 || (currentBoard?.name && sessionStore.size === 0 ? "Đang chờ pin..." : (sessionStore.size > 0 ? `${sessionStore.size} pin sẵn sàng` : "Đang chờ"));
    }

    const dot = document.getElementById("todbot-pin-dot");
    if (dot) {
      dot.style.background = dotColor;
      dot.style.boxShadow = `0 0 8px ${dotColor}`;
    }
  }

  // 2. Giao tiếp với background.js
  function callBackground(action, data = undefined) {
    return new Promise((resolve) => {
      if (typeof chrome === "undefined" || !chrome.runtime || !chrome.runtime.sendMessage) {
        resolve({ ok: false, error: "no runtime" });
        return;
      }
      chrome.runtime.sendMessage({
        type: "todbot-pinterest",
        action,
        data
      }, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message });
        } else {
          resolve(res || { ok: false, error: "no response" });
        }
      });
    });
  }

  // Gửi thông tin board hiện tại dạng kind: "boards" nếu chưa gửi
  function maybeSendCurrentBoard() {
    if (!currentBoard || !currentBoard.board_id) return;
    const boardHash = `single_${currentBoard.board_id}_${currentBoard.name || ""}_${currentBoard.pin_count ?? "null"}`;
    if (sentBoardHashes.has(boardHash)) return;
    sentBoardHashes.add(boardHash);

    callBackground("pins", {
      source: "pinterest",
      kind: "boards",
      captured_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
      url: window.location.href,
      context: currentContext,
      data: {
        boards: [{
          board_id: currentBoard.board_id,
          name: currentBoard.name || "",
          url: currentBoard.url || "",
          description: currentBoard.description || "",
          pin_count: currentBoard.pin_count !== undefined ? currentBoard.pin_count : null,
          section_count: currentBoard.section_count !== undefined ? currentBoard.section_count : null,
          owner_username: currentBoard.owner_username || "",
          privacy: currentBoard.privacy || null
        }]
      }
    });
  }

  // 3. Xử lý gửi pin về bridge
  async function sendPendingPins() {
    if (isSendingPins) {
      resendRequested = true;
      return;
    }
    if (isBlocked) return;
    const isAllowedPage = ["board", "section", "profile", "pin"].includes(currentContext.type) || captureAllEnabled;
    if (!isAllowedPage) {
      updateBadge("không phải board");
      return;
    }

    const unsentPins = [];
    for (const [id, pin] of sessionStore.entries()) {
      if (!sentIds.has(id)) {
        unsentPins.push(pin);
      }
    }

    if (unsentPins.length === 0) {
      updateBadge(`Đã gửi ${sentIds.size}/${sessionStore.size}`, "#22c55e");
      return;
    }

    // Gửi board nếu có
    maybeSendCurrentBoard();

    isSendingPins = true;
    try {
      const batches = PinterestAdapter.buildBatches(unsentPins);
      for (const batch of batches) {
        const payload = {
          source: "pinterest",
          kind: "pins",
          captured_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
          url: window.location.href,
          context: currentContext,
          board: (currentBoard && currentBoard.board_id) ? {
            board_id: currentBoard.board_id,
            name: currentBoard.name || "",
            url: currentBoard.url || "",
            description: currentBoard.description || "",
            pin_count: currentBoard.pin_count !== undefined ? currentBoard.pin_count : null,
            section_count: currentBoard.section_count !== undefined ? currentBoard.section_count : null,
            owner_username: currentBoard.owner_username || "",
            privacy: currentBoard.privacy || null
          } : null,
          data: {
            pins: batch
          }
        };

        updateBadge("Đang gửi...", "#3b82f6");
        const res = await callBackground("pins", payload);
        if (res && res.ok) {
          retryCount = 0;
          for (const p of batch) {
            sentIds.add(p.pin_id);
          }
          updateBadge(`Đã gửi ${sentIds.size}/${sessionStore.size}`, "#22c55e");
        } else {
          const status = res?.status || 0;
          const errMsg = res?.error || "Lỗi";
          updateBadge(status ? `Lỗi Bridge (${status})` : "Chưa kết nối Bridge", "#ef4444");

          if (retryCount < 3) {
            retryCount++;
            setTimeout(() => {
              sendPendingPins();
            }, 5000);
          }
          break;
        }
      }
    } finally {
      isSendingPins = false;
      const hasUnsent = sessionStore.size > sentIds.size;
      if ((resendRequested || hasUnsent) && !isBlocked) {
        resendRequested = false;
        scheduleSend();
      }
    }
  }

  function scheduleSend() {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      sendPendingPins();
    }, 2000);
  }

  // 4. Block detection & notification
  function handleBlocked(reason) {
    blockedReason = reason;
    if (isBlocked) return;
    isBlocked = true;
    stopAutoScroll();
    updateBadge(`Pinterest chặn (${reason}) – đã dừng`, "#ef4444");

    if (!blockedReported) {
      blockedReported = true;
      callBackground("blocked", { reason, url: window.location.href });
    }
  }

  function checkBlocked() {
    const reason = PinterestAdapter.isBlockedPage(document, window.location.href);
    if (reason) {
      handleBlocked(reason);
      return true;
    }
    if (isBlocked) {
      isBlocked = false;
      blockedReason = null;
      blockedReported = false;
      updateBadge();
    }
    return false;
  }

  // 5. Cuộn chậm (Auto-scroll) an toàn
  function toggleAutoScroll() {
    if (autoScrollActive) {
      stopAutoScroll();
    } else {
      startAutoScroll();
    }
  }

  function startAutoScroll() {
    if (isBlocked) return;
    autoScrollActive = true;
    autoScrollStep = 0;
    consecutiveStagnantSteps = 0;
    lastScrollPinCount = sessionStore.size;
    if (btnAutoScroll) {
      btnAutoScroll.textContent = "Dừng cuộn";
      btnAutoScroll.style.background = "#e60023";
      btnAutoScroll.style.color = "#ffffff";
    }
    runAutoScrollStep();
  }

  function stopAutoScroll() {
    autoScrollActive = false;
    if (btnAutoScroll) {
      btnAutoScroll.textContent = "Cuộn chậm";
      btnAutoScroll.style.background = "#1e293b";
      btnAutoScroll.style.color = "#94a3b8";
    }
  }

  async function runAutoScrollStep() {
    if (!autoScrollActive || isBlocked) return;

    if (autoScrollStep >= 10) {
      stopAutoScroll();
      updateBadge("Đã hoàn thành 10 lượt cuộn");
      return;
    }

    if (document.hidden) {
      stopAutoScroll();
      return;
    }

    // 1. Xin nhịp từ background pace/reserve
    const res = await callBackground("reserve");
    if (!autoScrollActive) return;

    if (res.status === 423) {
      handleBlocked("rate_limited");
      return;
    }

    if (res.status === 429) {
      let waitSec = res.body?.wait_seconds || 15;
      const countdownInterval = setInterval(() => {
        if (!autoScrollActive) {
          clearInterval(countdownInterval);
          return;
        }
        if (waitSec <= 0) {
          clearInterval(countdownInterval);
          runAutoScrollStep();
        } else {
          updateBadge(`Chờ nhịp ${waitSec} s`, "#f59e0b");
          waitSec--;
        }
      }, 1000);
      return;
    }

    // 2. Cuộn 1 lần
    autoScrollStep++;
    window.scrollBy({
      top: window.innerHeight * 0.9,
      behavior: "smooth"
    });

    // 3. Chờ API capture hoặc 8s
    const prevCount = sessionStore.size;
    const startStepTime = Date.now();

    const waitCapture = new Promise((resolve) => {
      const checkInterval = setInterval(() => {
        if (!autoScrollActive) {
          clearInterval(checkInterval);
          resolve();
          return;
        }
        if (sessionStore.size > prevCount || Date.now() - startStepTime >= 8000) {
          clearInterval(checkInterval);
          resolve();
        }
      }, 500);
    });

    await waitCapture;
    if (!autoScrollActive) return;

    // Kiểm tra số lượng pin mới
    if (sessionStore.size === prevCount) {
      consecutiveStagnantSteps++;
      if (consecutiveStagnantSteps >= 2) {
        stopAutoScroll();
        updateBadge("Không có thêm pin mới");
        return;
      }
    } else {
      consecutiveStagnantSteps = 0;
    }

    // Tiếp tục bước tiếp theo
    runAutoScrollStep();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && autoScrollActive) {
      stopAutoScroll();
    }
  });

  // 6. Navigation reset
  function handleNavigation(newUrl) {
    if (newUrl === lastUrl) return;
    lastUrl = newUrl;
    const newContext = PinterestAdapter.pageContext(newUrl);
    const newPageKey = getPageKey(newContext);

    if (newPageKey !== lastPageKey) {
      lastPageKey = newPageKey;
      currentContext = newContext;
      currentBoard = null;
      if (currentContext.type === "board" || currentContext.type === "section") {
        currentBoard = PinterestAdapter.extractBoardFromDOM(document, {
          page_url: newUrl,
          type: currentContext.type,
          username: currentContext.username,
          board_slug: currentContext.board_slug
        });
      }
      sessionStore.clear();
      sentIds.clear();
      retryCount = 0;
      isBlocked = false;
      blockedReported = false;
      lastApiDataTime = 0;
      stopAutoScroll();

      updateBadge("Đổi trang...", "#3b82f6");
      if (checkBlocked()) return;

      // Fallback DOM sau 2.5s nếu sessionStore trống và chưa nhận API data
      setTimeout(() => {
        if (sessionStore.size === 0 && !isBlocked && (isDomOnlyMode || lastApiDataTime === 0)) {
          const domPins = PinterestAdapter.parseFromDOM(document, {
            page_url: window.location.href,
            initial_url: initialLoadUrl,
            type: currentContext.type,
            pin_id: currentContext.pin_id,
            board: currentBoard,
            section: currentContext.section_slug
          });
          if (domPins && domPins.length > 0) {
            for (const p of domPins) {
              sessionStore.set(p.pin_id, p);
            }
            updateBadge(`Đã tìm thấy ${sessionStore.size} pin từ DOM`);
            scheduleSend();
          }
        }
      }, 2500);
    } else {
      currentContext = newContext;
    }
  }

  // 7. Secure MessageChannel Handshake với MAIN-world Interceptor
  let privatePort = null;
  const handshakeToken = (function () {
    const bytes = new Uint8Array(16);
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
  })();

  function sendExtraAllowedToInterceptor() {
    if (!privatePort) return;
    try {
      privatePort.postMessage({
        token: handshakeToken,
        extraAllowed: captureAllEnabled ? [
          "UserHomefeedResource",
          "BaseSearchResource",
          "RelatedModulesResource",
          "RelatedPinFeedResource"
        ] : []
      });
    } catch (e) {}
  }

  let handshakeDone = false;
  const handshakeStart = Date.now();

  function onWindowMessage(event) {
    try {
      if (event.source !== window) return;
      if (event.origin !== window.location.origin) return;
      if (!event.data || typeof event.data !== "object") return;

      if (event.data.type === "__TODBOT_PIN_PORT__") {
        if (event.data.token !== handshakeToken) return;
        if (!event.ports || event.ports.length !== 1) return;

        handshakeDone = true;
        window.removeEventListener("message", onWindowMessage);

        privatePort = event.ports[0];
        privatePort.onmessage = function (pe) {
          try {
            if (!pe.data || typeof pe.data !== "object") return;
            if (pe.data.token !== handshakeToken) return;

            const msg = pe.data;
            if (msg.kind === "api") {
              lastApiDataTime = Date.now();

              // P1-2: Bỏ qua các resource picker / recent board
              const resName = String(msg.resource || "");
              if (/picker|recent|lastboard/i.test(resName)) {
                return;
              }

              // P1-2: Nếu là BoardsResource -> chỉ nhận khi ở trang _saved/boards của user
              if (resName === "BoardsResource") {
                const isSavedPage = (function () {
                  try {
                    const u = new URL(window.location.href);
                    const segments = u.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
                    if (segments.length >= 2 && (segments[1] === "_saved" || segments[1] === "boards")) {
                      return true;
                    }
                    if (currentContext && currentContext.type === "profile" && (u.pathname.includes("/_saved") || u.pathname.includes("/boards"))) {
                      return true;
                    }
                  } catch {}
                  return false;
                })();

                if (isSavedPage) {
                  const boards = PinterestAdapter.extractBoards(msg.data);
                  if (boards && boards.length > 0) {
                    const hash = PinterestAdapter.computeHash(boards.map(b => b.board_id));
                    if (!sentBoardHashes.has(hash)) {
                      sentBoardHashes.add(hash);
                      callBackground("pins", {
                        source: "pinterest",
                        kind: "boards",
                        captured_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
                        url: window.location.href,
                        context: currentContext,
                        data: { boards }
                      });
                    }
                  }
                }
              } else if (resName === "BoardResource") {
                const b = PinterestAdapter.extractBoard(msg.data);
                if (b) {
                  currentBoard = b;
                  maybeSendCurrentBoard();
                }
              }

              const extracted = PinterestAdapter.extractPins(msg.data, {
                page_url: window.location.href,
                board: currentBoard,
                resource: msg.resource,
                board_slug: currentContext.board_slug
              });

              if (extracted.board) {
                if (!currentBoard) {
                  currentBoard = extracted.board;
                } else {
                  for (const [k, v] of Object.entries(extracted.board)) {
                    if ((currentBoard[k] === null || currentBoard[k] === undefined || currentBoard[k] === "") && (v !== null && v !== undefined && v !== "")) {
                      currentBoard[k] = v;
                    }
                  }
                }
                maybeSendCurrentBoard();
              }

              if (extracted.bookmark === "-end-") {
                stopAutoScroll();
              }

              if (extracted.pins && extracted.pins.length > 0) {
                for (const pin of extracted.pins) {
                  sessionStore.set(pin.pin_id, pin);
                }
                updateBadge();
                scheduleSend();
              }
            } else if (msg.kind === "http_block") {
              const reason = msg.status === 429 ? "rate_limited" : "login_wall";
              handleBlocked(reason);
            } else if (msg.kind === "nav") {
              handleNavigation(msg.url || window.location.href);
            }
          } catch (e) {}
        };

        if (captureAllEnabled) {
          sendExtraAllowedToInterceptor();
        }
      }
    } catch (e) {}
  }

  window.addEventListener("message", onWindowMessage);

  function sendHello() {
    try {
      window.postMessage({
        type: "__TODBOT_PIN_HELLO__",
        token: handshakeToken
      }, window.location.origin);
    } catch (e) {}
  }

  // Gửi ngay lập tức HELLO đầu tiên
  sendHello();

  // Gửi tiếp mỗi 50ms cho đến khi nhận được PORT hoặc hết 3s
  const helloInterval = setInterval(() => {
    if (handshakeDone) {
      clearInterval(helloInterval);
      return;
    }
    if (Date.now() - handshakeStart > 3000) {
      clearInterval(helloInterval);
      window.removeEventListener("message", onWindowMessage);
      isDomOnlyMode = true;
      console.warn("[TodBotAgent] Không kết nối được MAIN interceptor qua MessageChannel. Chạy chế độ DOM-only.");
      return;
    }
    sendHello();
  }, 50);

  // 8. Throttled MutationObserver (1500ms) trên document.body
  let lastObserverCheck = 0;
  let observerScheduled = null;

  function onMutation() {
    const now = Date.now();
    if (now - lastObserverCheck < 1500) {
      if (!observerScheduled) {
        observerScheduled = setTimeout(() => {
          observerScheduled = null;
          onMutation();
        }, 1500 - (now - lastObserverCheck));
      }
      return;
    }
    lastObserverCheck = now;

    if (checkBlocked()) return;

    // Chỉ dùng DOM fallback nếu không có API data hoặc đang chạy DOM-only
    if ((isDomOnlyMode || lastApiDataTime === 0) && !isBlocked) {
      const domPins = PinterestAdapter.parseFromDOM(document, {
        page_url: window.location.href,
        initial_url: initialLoadUrl,
        type: currentContext.type,
        pin_id: currentContext.pin_id,
        board: currentBoard,
        section: currentContext.section_slug
      });
      if (domPins && domPins.length > 0) {
        let hasNew = false;
        for (const p of domPins) {
          if (!sessionStore.has(p.pin_id)) {
            sessionStore.set(p.pin_id, p);
            hasNew = true;
          }
        }
        if (hasNew) {
          updateBadge();
          scheduleSend();
        }
      }
    }
  }

  const observer = new MutationObserver(onMutation);
  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
    ensureBadge();
  } else {
    window.addEventListener("DOMContentLoaded", () => {
      observer.observe(document.body, { childList: true, subtree: true });
      ensureBadge();
    });
  }

  setInterval(ensureBadge, 2000);
  checkBlocked();
})();

// Export cho Node.js (test)
if (typeof module !== "undefined" && module.exports) {
  module.exports = PinterestAdapter;
}

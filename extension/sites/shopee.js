/**
 * TodBotAgent Shopee Adapter (V1.2.1 - Săn Sale Shopee)
 * Luồng riêng biệt xử lý dữ liệu Shopee:
 * - Intercept API response (PDP get_pc mới & cũ, Search, Flash Sale, Voucher Wallet)
 * - Fallback DOM an toàn (chống nhận nhầm ld+json cũ khi SPA đổi trang)
 * - Chuẩn hoá giá x100000 -> VND số nguyên
 * - Theo dõi SPA URL, debounce 1.5s, băm hash kiểm tra trùng lặp
 * - Gửi dữ liệu về TodBotAgent Bridge (POST /api/shopee)
 */

const ShopeeAdapter = {
  name: "shopee",

  /**
   * Kiểm tra URL có thuộc Shopee hay không.
   */
  match(url) {
    try {
      const hostname = new URL(url).hostname;
      return hostname === "shopee.vn" || hostname.endsWith(".shopee.vn");
    } catch {
      return false;
    }
  },

  /**
   * Chuẩn hoá giá:
   * Shopee API trả giá nhân 100000 -> chia về VND số nguyên.
   * Nếu dữ liệu từ DOM (ld+json) thì là giá VND thực tế -> giữ nguyên số nguyên.
   */
  normalizePrice(val, isApi = true) {
    if (val === null || val === undefined) return 0;
    const n = Number(val);
    if (isNaN(n) || n <= 0) return 0;

    if (isApi) {
      // Trong Shopee API, các giá đều nhân 100000 (kể cả deal 1k = 100.000.000)
      if (n >= 100000) {
        return Math.round(n / 100000);
      }
      return Math.round(n);
    }
    return Math.round(n);
  },

  /**
   * Định dạng URL ảnh Shopee.
   * Nếu là chuỗi hash Shopee -> ghép với CDN URL.
   */
  formatImageUrl(img) {
    if (!img || typeof img !== "string") return "";
    const trimmed = img.trim();
    if (!trimmed) return "";
    if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
      return trimmed;
    }
    // Hash ảnh Shopee
    return `https://down-vn.img.susercontent.com/file/${trimmed}`;
  },

  /**
   * Tính phần trăm giảm giá.
   */
  calculateDiscount(origPrice, currentPrice, rawDiscount) {
    if (rawDiscount !== null && rawDiscount !== undefined) {
      const parsed = parseInt(String(rawDiscount).replace("%", ""), 10);
      if (!isNaN(parsed) && parsed > 0) return parsed;
    }
    if (origPrice > currentPrice && currentPrice > 0) {
      return Math.round(((origPrice - currentPrice) / origPrice) * 100);
    }
    return 0;
  },

  /**
   * Chuẩn hoá chi tiết sản phẩm từ API Shopee (/pdp/get_pc, /item/get).
   * Hỗ trợ cả định dạng get_pc mới (product_price, shop_detailed, product_review)
   * và định dạng item/get cũ.
   */
  parseProductData(apiResponse, currentUrl = "") {
    if (!apiResponse) return null;
    const root = apiResponse.data || apiResponse;
    const item = root.item || root.item_basic || root;
    const shopInfo = root.shop_detailed || root.shop_info || root.shop || {};
    const productPrice = root.product_price || {};
    const productReview = root.product_review || {};
    const flashSale = root.flash_sale || item.flash_sale || null;
    const rawVouchers = root.voucher_info?.vouchers || root.vouchers || [];

    const itemId = item.item_id || item.itemid;
    const shopId = item.shop_id || item.shopid || shopInfo.shop_id || shopInfo.shopid;

    if (!itemId && !item.name) return null;

    // Variants (models)
    const rawModels = item.models || item.variants || [];
    const variants = Array.isArray(rawModels)
      ? rawModels.map(m => ({
          name: m.name || "",
          price: this.normalizePrice(m.price),
          stock: Number(m.stock || 0)
        }))
      : [];

    // Tính giá:
    // 1. item.price / item.price_min / item.price_max
    let rawPrice = item.price || item.price_min || 0;
    let rawPriceMin = item.price_min || item.price || 0;
    let rawPriceMax = item.price_max || item.price || 0;
    let rawOrigPrice = item.price_before_discount || item.original_price || item.price_max_before_discount || 0;

    // 2. Nếu get_pc mới không có item.price, đọc từ product_price
    if (!rawPrice || rawPrice <= 0) {
      const pPrice = productPrice.price || {};
      if (pPrice.single_value && Number(pPrice.single_value) > 0) {
        rawPrice = pPrice.single_value;
        rawPriceMin = pPrice.range_min || pPrice.single_value;
        rawPriceMax = pPrice.range_max || pPrice.single_value;
      } else if (pPrice.range_min && Number(pPrice.range_min) > 0) {
        rawPrice = pPrice.range_min;
        rawPriceMin = pPrice.range_min;
        rawPriceMax = pPrice.range_max || pPrice.range_min;
      }

      const pBefore = productPrice.price_before_discount || {};
      if (pBefore.single_value && Number(pBefore.single_value) > 0) {
        rawOrigPrice = pBefore.single_value;
      } else if (pBefore.range_max && Number(pBefore.range_max) > 0) {
        rawOrigPrice = pBefore.range_max;
      } else if (pBefore.range_min && Number(pBefore.range_min) > 0) {
        rawOrigPrice = pBefore.range_min;
      }
    }

    // 3. Fallback lấy giá từ models/variants nếu vẫn chưa có
    if ((!rawPrice || rawPrice <= 0) && variants.length > 0) {
      const validVariantPrices = variants.map(v => v.price).filter(p => p > 0);
      if (validVariantPrices.length > 0) {
        const vMin = Math.min(...validVariantPrices);
        const vMax = Math.max(...validVariantPrices);
        rawPrice = vMin;
        rawPriceMin = vMin;
        rawPriceMax = vMax;
      }
    }

    const price = this.normalizePrice(rawPrice);
    const priceMin = this.normalizePrice(rawPriceMin || rawPrice);
    const priceMax = this.normalizePrice(rawPriceMax || rawPrice);
    const origPrice = this.normalizePrice(rawOrigPrice);

    // Vouchers
    const voucherList = Array.isArray(rawVouchers) ? rawVouchers : [];
    const vouchers = voucherList.map(v => ({
      code: v.voucher_code || v.code || "",
      label: v.label || v.discount_text || v.voucher_label || "",
      min_spend: this.normalizePrice(v.min_spend || v.min_spend_value || 0),
      discount: this.normalizePrice(v.discount_value || v.discount || 0),
      discount_pct: Number(v.discount_percentage || 0)
    }));

    // Flash sale
    let flashSaleObj = null;
    if (flashSale && (flashSale.flash_sale_price || flashSale.price) && flashSale.end_time > 0) {
      flashSaleObj = {
        price: this.normalizePrice(flashSale.flash_sale_price || flashSale.price),
        end_time: flashSale.end_time
      };
    }

    // Đánh giá / đã bán từ product_review hoặc item
    let rating = 0;
    let ratingCount = 0;
    let sold = 0;

    if (productReview.rating_star !== undefined) {
      rating = Number(Number(productReview.rating_star).toFixed(2));
      ratingCount = Number(productReview.total_rating_count || 0);
      sold = Number(productReview.historical_sold || 0);
    } else if (item.item_rating) {
      if (typeof item.item_rating.rating_star === "number") {
        rating = Number(item.item_rating.rating_star.toFixed(2));
      }
      if (Array.isArray(item.item_rating.rating_count) && item.item_rating.rating_count.length > 0) {
        ratingCount = item.item_rating.rating_count[0];
      } else if (typeof item.item_rating.rating_count === "number") {
        ratingCount = item.item_rating.rating_count;
      }
      sold = Number(item.historical_sold || item.sold || 0);
    } else if (item.rating_star) {
      rating = Number(Number(item.rating_star).toFixed(2));
      ratingCount = Number(item.rating_count || 0);
      sold = Number(item.historical_sold || item.sold || 0);
    } else {
      sold = Number(item.historical_sold || item.sold || 0);
    }

    // Shop info: shop_detailed hoặc shop_info
    const shopName = shopInfo.name || shopInfo.shop_name || item.shop_name || "";
    const shopLocation = shopInfo.shop_location || shopInfo.location || item.shop_location || "";
    const isOfficial = Boolean(
      shopInfo.is_official_shop || item.is_official_shop || shopInfo.is_shopee_verified || item.is_mall
    );

    const productUrl = currentUrl || (shopId && itemId ? `https://shopee.vn/product/${shopId}/${itemId}` : "");

    return {
      kind: "product",
      item_id: itemId,
      shop_id: shopId,
      url: productUrl,
      name: item.name || item.title || "",
      price: price,
      price_min: priceMin,
      price_max: priceMax,
      original_price: origPrice,
      discount_pct: this.calculateDiscount(origPrice, price, item.raw_discount || item.discount),
      stock: Number(item.stock || item.normal_stock || 0),
      sold: sold,
      rating: rating,
      rating_count: ratingCount,
      shop_name: shopName,
      shop_location: shopLocation,
      is_official: isOfficial,
      is_mall: isOfficial,
      vouchers: vouchers,
      flash_sale: flashSaleObj,
      variants: variants,
      image: this.formatImageUrl(item.image || (Array.isArray(item.images) ? item.images[0] : ""))
    };
  },

  /**
   * Chuẩn hoá dữ liệu listing (search, category, flash sale). Tối đa 60 item.
   */
  parseListingData(apiResponse, currentUrl = "", pageType = "search") {
    if (!apiResponse) return null;
    const rawItems = apiResponse.items || (apiResponse.data && apiResponse.data.items) || [];
    if (!Array.isArray(rawItems)) return null;

    let query = "";
    try {
      if (currentUrl) {
        const u = new URL(currentUrl);
        query = u.searchParams.get("keyword") || "";
      }
    } catch {}

    const items = [];
    for (const entry of rawItems.slice(0, 60)) {
      const ib = entry.item_basic || entry;
      const itemId = ib.itemid || ib.item_id;
      const shopId = ib.shopid || ib.shop_id;
      if (!itemId) continue;

      const price = this.normalizePrice(ib.price || ib.price_min);
      const origPrice = this.normalizePrice(
        ib.price_before_discount || ib.original_price || ib.price_max_before_discount || 0
      );

      let rating = 0;
      if (ib.item_rating && typeof ib.item_rating.rating_star === "number") {
        rating = Number(ib.item_rating.rating_star.toFixed(2));
      } else if (ib.rating_star) {
        rating = Number(Number(ib.rating_star).toFixed(2));
      }

      const isMall = Boolean(ib.is_official_shop || ib.is_shopee_verified || ib.is_mall);

      items.push({
        item_id: itemId,
        shop_id: shopId,
        url: `https://shopee.vn/product/${shopId}/${itemId}`,
        name: ib.name || ib.title || "",
        price: price,
        original_price: origPrice,
        discount_pct: this.calculateDiscount(origPrice, price, ib.raw_discount || ib.discount),
        sold: Number(ib.historical_sold || ib.sold || 0),
        rating: rating,
        is_mall: isMall,
        image: this.formatImageUrl(ib.image || (Array.isArray(ib.images) ? ib.images[0] : ""))
      });
    }

    return {
      kind: "listing",
      page_type: pageType,
      query: query,
      url: currentUrl,
      items: items
    };
  },

  /**
   * Fallback DOM: đọc từ application/ld+json, meta tags, link -i.<shopid>.<itemid>.
   * Chống nhận nhầm ld+json cũ của sản phẩm A khi đã pushState sang sản phẩm B.
   */
  parseFromDOM(doc, currentUrl = "", isInitialLoad = true) {
    if (!doc) return null;
    const url = currentUrl || (typeof window !== "undefined" ? window.location.href : "");

    // 1. Trích xuất shop_id và item_id từ URL hiện tại
    let shopId = null;
    let itemId = null;
    const matchI = url.match(/-i\.(\d+)\.(\d+)/);
    if (matchI) {
      shopId = Number(matchI[1]);
      itemId = Number(matchI[2]);
    } else {
      const matchProd = url.match(/\/product\/(\d+)\/(\d+)/);
      if (matchProd) {
        shopId = Number(matchProd[1]);
        itemId = Number(matchProd[2]);
      }
    }

    if (!itemId) return null;

    function isUrlMatchingCurrentItem(targetUrl) {
      if (!targetUrl || typeof targetUrl !== "string") return false;
      if (shopId && itemId) {
        if (targetUrl.includes(`i.${shopId}.${itemId}`) || targetUrl.includes(`/${shopId}/${itemId}`)) {
          return true;
        }
      }
      return (
        targetUrl.includes(`.${itemId}`) ||
        targetUrl.includes(`/${itemId}`) ||
        targetUrl.includes(`item_id=${itemId}`) ||
        targetUrl.includes(`itemid=${itemId}`)
      );
    }

    function isSkuMatchingCurrentItem(sku) {
      if (sku == null) return false;
      const skuStr = String(sku).trim();
      if (!skuStr) return false;
      return skuStr === String(itemId) || skuStr.includes(String(itemId));
    }

    // Kiểm tra canonical và og:url: nếu có nhưng không khớp sản phẩm hiện tại -> DOM cũ, bỏ qua chờ API
    const canonicalHref = doc.querySelector('link[rel="canonical"]')?.getAttribute("href");
    const ogUrlContent = doc.querySelector('meta[property="og:url"]')?.getAttribute("content");

    if (canonicalHref && !isUrlMatchingCurrentItem(canonicalHref)) {
      return null;
    }
    if (ogUrlContent && !isUrlMatchingCurrentItem(ogUrlContent)) {
      return null;
    }

    // 2. Trích xuất ld+json phù hợp
    let productSchema = null;
    const ldScripts = doc.querySelectorAll('script[type="application/ld+json"]');
    for (const s of ldScripts) {
      try {
        const parsed = JSON.parse(s.textContent);
        if (parsed && (parsed["@type"] === "Product" || parsed["@type"] === "http://schema.org/Product")) {
          const schemaUrl = parsed.url || parsed.offers?.url || "";
          // Nếu schema có URL thì URL đó phải khớp sản phẩm hiện tại
          if (schemaUrl && !isUrlMatchingCurrentItem(schemaUrl)) {
            continue;
          }
          // Sau khi đổi trang SPA (URL khác lúc tải trang đầu):
          // Chỉ chấp nhận nếu ld+json có url hoặc sku chứa đúng item_id hiện tại
          if (!isInitialLoad) {
            const hasMatchingUrl = Boolean(schemaUrl && isUrlMatchingCurrentItem(schemaUrl));
            const hasMatchingSku = Boolean(
              isSkuMatchingCurrentItem(parsed.sku) ||
              isSkuMatchingCurrentItem(parsed.productID) ||
              isSkuMatchingCurrentItem(parsed.offers?.sku)
            );
            if (!hasMatchingUrl && !hasMatchingSku) {
              continue;
            }
          }
          productSchema = parsed;
          break;
        }
      } catch {}
    }

    if (productSchema) {
      const offers = productSchema.offers || {};
      const price = this.normalizePrice(offers.price || offers.lowPrice || 0, false);
      const priceMin = this.normalizePrice(offers.lowPrice || offers.price || 0, false);
      const priceMax = this.normalizePrice(offers.highPrice || offers.price || 0, false);
      const aggRating = productSchema.aggregateRating || {};
      const rating = aggRating.ratingValue ? Number(Number(aggRating.ratingValue).toFixed(2)) : 0;
      const ratingCount = aggRating.ratingCount || aggRating.reviewCount || 0;

      let imgUrl = "";
      if (typeof productSchema.image === "string") {
        imgUrl = productSchema.image;
      } else if (Array.isArray(productSchema.image) && productSchema.image.length > 0) {
        imgUrl = productSchema.image[0];
      }

      return {
        kind: "product",
        item_id: itemId,
        shop_id: shopId,
        url: url,
        name: productSchema.name || "",
        price: price,
        price_min: priceMin,
        price_max: priceMax,
        original_price: 0,
        discount_pct: 0,
        stock: 0,
        sold: 0,
        rating: rating,
        rating_count: Number(ratingCount),
        shop_name: "",
        shop_location: "",
        is_official: false,
        is_mall: false,
        vouchers: [],
        flash_sale: null,
        variants: [],
        image: this.formatImageUrl(imgUrl)
      };
    }

    // 3. Fallback meta tags nếu không có schema
    // Sau khi đổi trang SPA: KHÔNG dùng fallback DOM nữa (og:title/og:image)
    if (!isInitialLoad) {
      return null;
    }

    const ogTitle = doc.querySelector('meta[property="og:title"]')?.getAttribute("content") || "";
    const ogImage = doc.querySelector('meta[property="og:image"]')?.getAttribute("content") || "";

    if (itemId && ogTitle) {
      return {
        kind: "product",
        item_id: itemId,
        shop_id: shopId,
        url: url,
        name: ogTitle,
        price: 0,
        price_min: 0,
        price_max: 0,
        original_price: 0,
        discount_pct: 0,
        stock: 0,
        sold: 0,
        rating: 0,
        rating_count: 0,
        shop_name: "",
        shop_location: "",
        is_official: false,
        is_mall: false,
        vouchers: [],
        flash_sale: null,
        variants: [],
        image: this.formatImageUrl(ogImage)
      };
    }

    return null;
  },

  /**
   * Parse danh sách vouchers từ voucher_wallet API.
   */
  parseVoucherList(data) {
    const list = data?.data?.voucher_list || data?.voucher_list || (Array.isArray(data?.data) ? data.data : []);
    if (!Array.isArray(list)) return [];
    return list.map(v => {
      const code = v.voucher_code || v.code || "";
      const minSpend = this.normalizePrice(v.min_spend || v.min_spend_value || 0);
      const discountVal = this.normalizePrice(v.discount_value || 0);
      const discountPct = Number(v.discount_percentage || 0);
      const endTime = Number(v.end_time || 0);
      let label = v.label || v.discount_text || "";
      if (!label) {
        if (discountVal > 0) label = `Giảm ${(discountVal).toLocaleString("vi-VN")}đ`;
        else if (discountPct > 0) label = `Giảm ${discountPct}%`;
      }
      return {
        code: code,
        label: label,
        min_spend: minSpend,
        discount: discountVal,
        discount_pct: discountPct,
        end_time: endTime
      };
    });
  },

  /**
   * Tính hash nội dung để kiểm tra trùng lặp trước khi gửi bridge.
   * Xét toàn bộ items trong listing để không bỏ sót biến động giá.
   */
  computeHash(wrapper) {
    if (!wrapper || !wrapper.data) return "";
    const { kind, data } = wrapper;
    if (kind === "product") {
      const vLen = (data.vouchers || []).length;
      return `prod_${data.item_id}_${data.shop_id}_${data.price}_${data.price_min}_${data.price_max}_${data.stock}_${data.sold}_${data.rating}_${vLen}_${data.flash_sale ? data.flash_sale.price : 0}`;
    }
    if (kind === "listing") {
      const allItems = (data.items || []).map(i => `${i.item_id}:${i.price}`).join(",");
      return `list_${data.page_type}_${data.query}_${data.items?.length || 0}_${allItems}`;
    }
    return JSON.stringify(data);
  }
};

// ── Vùng thực thi trong Content Script Browser ──
(function () {
  if (typeof window === "undefined" || typeof document === "undefined") return;

  const currentUrl = window.location.href;
  if (!ShopeeAdapter.match(currentUrl)) return;

  console.log("[TodBotAgent] Shopee content script V1.2.3 đã kích hoạt trên", window.location.hostname);

  const BRIDGE_URL = "http://127.0.0.1:54321/api/shopee";
  let pendingWrapper = null;
  let lastSentHash = "";
  let debounceTimer = null;
  const initialUrl = window.location.href;
  let isInitialLoad = true;
  let lastUrl = window.location.href;
  let retryCount = 0;

  // Cache voucher theo shop_id
  const shopVouchersCache = new Map();

  // 1. Tạo Floating Status Widget cho Shopee
  const badge = document.createElement("div");
  badge.id = "todbot-shopee-badge";
  badge.innerHTML = `
    <div style="display:flex; align-items:center; gap:8px;">
      <span id="shopee-status-dot" style="width:10px; height:10px; border-radius:50%; background:#ee4d2d; box-shadow:0 0 8px #ee4d2d;"></span>
      <span id="shopee-status-text" style="font-weight:600; font-size:12px; color:#fff5f2;">TodBotAgent [Shopee]: Đang chờ</span>
    </div>
    <div id="shopee-status-detail" style="margin-top:4px; font-size:11px; color:#cbd5e1; max-width:240px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">
      Chưa lấy dữ liệu
    </div>
    <button id="shopee-manual-capture" style="margin-top:6px; background:#1e293b; color:#94a3b8; border:1px solid #334155; border-radius:4px; padding:3px 8px; font-size:11px; cursor:pointer; width:100%; transition:all 0.2s;">
      Gửi ngay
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
    border: "1px solid rgba(238, 77, 45, 0.3)",
    fontFamily: "system-ui, -apple-system, sans-serif",
    transition: "all 0.3s ease"
  });

  function updateBadge(status, text, detail = "", dotColor = "#ee4d2d") {
    const dot = document.getElementById("shopee-status-dot");
    const label = document.getElementById("shopee-status-text");
    const detailEl = document.getElementById("shopee-status-detail");
    if (dot) {
      dot.style.background = dotColor;
      dot.style.boxShadow = `0 0 8px ${dotColor}`;
    }
    if (label) label.textContent = text;
    if (detailEl && detail) detailEl.textContent = detail;
  }

  function ensureBadge() {
    if (!document.getElementById("todbot-shopee-badge")) {
      (document.body || document.documentElement).appendChild(badge);
      setupBadgeEvents();
    }
  }

  function setupBadgeEvents() {
    const btn = document.getElementById("shopee-manual-capture");
    if (btn && !btn.dataset.todbotBound) {
      btn.dataset.todbotBound = "true";
      btn.addEventListener("click", () => {
        retryCount = 0;
        processAndSend(true);
      });
      btn.addEventListener("mouseenter", () => {
        btn.style.color = "#ffffff";
        btn.style.background = "#ee4d2d";
        btn.style.borderColor = "#ee4d2d";
      });
      btn.addEventListener("mouseleave", () => {
        btn.style.color = "#94a3b8";
        btn.style.background = "#1e293b";
        btn.style.borderColor = "#334155";
      });
    }
  }

  if (document.body) ensureBadge();
  else window.addEventListener("DOMContentLoaded", ensureBadge);
  setInterval(ensureBadge, 2000);

  // 2. Gửi dữ liệu về TodBotAgent Bridge
  async function sendToBridge(payload) {
    try {
      let ok = false;
      let status = 0;
      let bgError = "";

      if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.id) {
        const res = await chrome.runtime.sendMessage({
          type: "todbot-shopee",
          url: BRIDGE_URL,
          data: payload
        });
        ok = !!(res && res.ok);
        status = (res && res.status) || 0;
        bgError = (res && res.error) || "";
      } else {
        const response = await fetch(BRIDGE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        ok = response.ok;
        status = response.status;
      }

      if (ok) {
        retryCount = 0;
        const info =
          payload.kind === "product"
            ? `1 sản phẩm: ${payload.data.name?.slice(0, 30)}...`
            : `${payload.data.items?.length || 0} sản phẩm listing`;
        console.log(`[TodBotAgent] Đã gửi thành công Shopee (${info})`);
        updateBadge("done", "✅ Đã lưu vào Bridge", info, "#22c55e");
        setTimeout(() => {
          updateBadge("idle", "TodBotAgent [Shopee]: Đã sẵn sàng", info, "#ee4d2d");
        }, 4000);
        return true;
      } else {
        console.warn("[TodBotAgent] Bridge phản hồi lỗi:", status, bgError);
        updateBadge("error", `⚠️ Lỗi Bridge (${status})`, bgError || "Kiểm tra bridge_server", "#f59e0b");
        // Thử lại sau 5s nếu lỗi, tối đa 3 lần
        if (retryCount < 3) {
          retryCount++;
          setTimeout(() => processAndSend(false), 5000);
        }
        return false;
      }
    } catch (err) {
      console.warn("[TodBotAgent] Không thể kết nối tới Bridge Server:", err.message);
      updateBadge("disconnected", "⚠️ Chưa kết nối Bridge", "Chạy bridge_server.py", "#ef4444");
      if (retryCount < 3) {
        retryCount++;
        setTimeout(() => processAndSend(false), 5000);
      }
      return false;
    }
  }

  // 3. Xử lý và gửi dữ liệu với debounce 1.5s
  async function processAndSend(isManual = false) {
    // Nếu chưa có pendingData từ API, thử fallback DOM
    // Sau khi đổi trang SPA (URL khác lúc tải trang đầu), chỉ dùng DOM nếu ld+json có url/sku khớp item_id
    if (!pendingWrapper) {
      const isInitial = isInitialLoad && (window.location.href === initialUrl);
      const domProduct = ShopeeAdapter.parseFromDOM(document, window.location.href, isInitial);
      if (domProduct && (domProduct.item_id || domProduct.name)) {
        pendingWrapper = { kind: "product", data: domProduct };
      }
    }

    if (!pendingWrapper) {
      if (isManual) {
        alert("Chưa tìm thấy dữ liệu sản phẩm hoặc danh sách trên trang Shopee này!");
      }
      updateBadge("idle", "TodBotAgent [Shopee]: Đang chờ", "Chưa có dữ liệu", "#ee4d2d");
      return;
    }

    const currentHash = ShopeeAdapter.computeHash(pendingWrapper);
    if (!isManual && currentHash === lastSentHash) {
      return;
    }

    const payload = {
      source: "shopee",
      kind: pendingWrapper.kind,
      captured_at: new Date().toISOString(),
      url: window.location.href,
      data: pendingWrapper.data
    };

    updateBadge("sending", "Đang gửi về Bridge...", "Vui lòng chờ", "#3b82f6");
    const sentOk = await sendToBridge(payload);
    if (sentOk) {
      lastSentHash = currentHash;
    }
  }

  function triggerDebounce() {
    retryCount = 0;
    clearTimeout(debounceTimer);
    updateBadge("debouncing", "⏳ Đang gom dữ liệu Shopee...", "Debounce 1.5s", "#3b82f6");
    debounceTimer = setTimeout(() => {
      processAndSend(false);
    }, 1500);
  }

  // 4. Lắng nghe API intercepted từ shopee_interceptor.js
  window.addEventListener("message", (event) => {
    if (!event.data || event.source !== window) return;

    // Lắng nghe URL change từ MAIN world
    if (event.data.type === "__TODBOT_URL_CHANGE__") {
      handleUrlChange();
      return;
    }

    if (event.data.type !== "__TODBOT_SHOPEE_API__") return;
    const { url, data } = event.data;
    if (!data) return;

    if (url.includes("/api/v4/pdp/get_pc") || url.includes("/api/v4/item/get") || url.includes("/api/v2/item/get")) {
      const parsedProduct = ShopeeAdapter.parseProductData(data, window.location.href);
      if (parsedProduct && (parsedProduct.item_id || parsedProduct.name)) {
        // Gộp voucher từ cache nếu shop_id trùng
        const cachedVouchers = shopVouchersCache.get(String(parsedProduct.shop_id));
        if (cachedVouchers && cachedVouchers.length > 0 && (!parsedProduct.vouchers || parsedProduct.vouchers.length === 0)) {
          parsedProduct.vouchers = cachedVouchers;
        }

        pendingWrapper = { kind: "product", data: parsedProduct };
        triggerDebounce();
      }
    } else if (url.includes("/api/v4/search/search_items") || url.includes("/api/v4/flash_sale/")) {
      let pageType = "search";
      if (window.location.href.includes("flash_sale")) pageType = "flash_sale";
      else if (window.location.href.includes("category")) pageType = "category";

      const parsedListing = ShopeeAdapter.parseListingData(data, window.location.href, pageType);
      if (parsedListing && parsedListing.items.length > 0) {
        pendingWrapper = { kind: "listing", data: parsedListing };
        triggerDebounce();
      }
    } else if (url.includes("/voucher_wallet/") || url.includes("/voucher/")) {
      // Xử lý response voucher của shop
      const vouchers = ShopeeAdapter.parseVoucherList(data);
      if (vouchers && vouchers.length > 0) {
        const urlShopId = url.match(/[?&]shop_?id=(\d+)/)?.[1] || data?.data?.shop_id || data?.shop_id;
        if (urlShopId) {
          shopVouchersCache.set(String(urlShopId), vouchers);
        }
        if (pendingWrapper && pendingWrapper.kind === "product") {
          if (!urlShopId || String(pendingWrapper.data.shop_id) === String(urlShopId)) {
            pendingWrapper.data.vouchers = vouchers;
            triggerDebounce();
          }
        }
      }
    }
  });

  // 5. Theo dõi URL thay đổi trong SPA (popstate, pushState, replaceState, polling)
  function handleUrlChange() {
    if (window.location.href !== lastUrl) {
      lastUrl = window.location.href;
      pendingWrapper = null;
      retryCount = 0;
      if (window.location.href !== initialUrl) {
        isInitialLoad = false;
      }
      updateBadge("navigating", "TodBotAgent [Shopee]: Đổi trang", "Đang tải dữ liệu mới...", "#3b82f6");
      clearTimeout(debounceTimer);
      // Chờ 2s kiểm tra DOM nếu trang không gọi API (chỉ gửi nếu DOM có url/sku khớp item_id)
      debounceTimer = setTimeout(() => {
        processAndSend(false);
      }, 2000);
    }
  }

  window.addEventListener("popstate", handleUrlChange);

  const origPushState = history.pushState;
  history.pushState = function (...args) {
    origPushState.apply(this, args);
    handleUrlChange();
  };

  const origReplaceState = history.replaceState;
  history.replaceState = function (...args) {
    origReplaceState.apply(this, args);
    handleUrlChange();
  };

  setInterval(handleUrlChange, 800);

  // 6. Phát tín hiệu READY để interceptor gửi lại các response trong hàng đợi
  function notifyReady() {
    try {
      window.postMessage({ type: "__TODBOT_SHOPEE_READY__" }, "*");
    } catch (e) {}
  }
  notifyReady();
  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", notifyReady);
  }
  setTimeout(notifyReady, 500);

  // Khởi động kiểm tra DOM sau khi trang tải ban đầu
  setTimeout(() => {
    if (!pendingWrapper) {
      processAndSend(false);
    }
  }, 2500);
})();

// Export cho cả Node.js (test) và Browser
if (typeof module !== "undefined" && module.exports) {
  module.exports = ShopeeAdapter;
}

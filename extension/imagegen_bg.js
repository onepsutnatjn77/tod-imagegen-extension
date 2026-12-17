/**
 * TodBotAgent ImageGen service worker (ChatGPT, MAI Playground, Gemini, Qwen).
 * - Long-poll /api/imagegen/claim (â‰¤20s) Ä‘á»ƒ nháº­n job; bridge giá»›i háº¡n sá»‘ job song song.
 * - Opens a background tab for each job and hands off to its site worker.
 * - Poll /api/imagegen/actions: xoÃ¡ há»™i thoáº¡i Ä‘Ã£ gá»­i Telegram xong rá»“i Ä‘Ã³ng tab; Ä‘Ã³ng tab job lá»—i.
 * - Stores the tab-to-job map in chrome.storage.local.
 */
importScripts('bridge-config.js', 'studio-outbox.js', 'dev_mode_bg.js');
const IG_BASE = "http://127.0.0.1:5683/api/imagegen";
const IG_KEY = "imagegenTabs";
const IG_PROVIDERS = {
  'fal-background': { start: 'https://fal.ai/tools/background-remover', host: /^https:\/\/fal\.ai\/tools\/background-remover(?:[/?#]|$)/, imageHost: /^(?:[a-z0-9-]+\.)?fal\.media$/ },
  'gemini-watermark': { start: 'https://geminiwatermarkremover.io/', host: /^https:\/\/geminiwatermarkremover\.io\// },
  chatgpt: { start: "https://chatgpt.com/", host: /^https:\/\/chatgpt\.com\// },
  mai: { start: "https://playground.microsoft.ai/chat?model=mai-image-2-6", host: /^https:\/\/playground\.microsoft\.ai\// },
  gemini: { start: "https://gemini.google.com/app?hl=en", host: /^https:\/\/gemini\.google\.com\//,
    imageHost: /^(?:lh3\.google\.com|(?:[a-z0-9-]+\.)?googleusercontent\.com)$/ },
  flow: { start: "https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1", host: /^https:\/\/flow\.google\.com\//,
    imageHost: /^(?:flow\.google\.com|(?:[a-z0-9-]+\.)?googleusercontent\.com|storage\.googleapis\.com)$/ },
  qwen: { start: "https://chat.qwen.ai/", host: /^https:\/\/chat\.qwen\.ai\//,
    imageHost: /^(?:img\.alicdn\.com|qwen-chat\.oss-ap-southeast-1\.aliyuncs\.com)$/ },
  arena: { start: "https://arena.ai/image/direct?model_a=max", host: /^https:\/\/arena\.ai\//,
    imageHost: /^messages-prod\.27c852f3500f38c1e7786e2c9ff9e48f\.r2\.cloudflarestorage\.com$/ },
  photoroom: { start: "https://www.photoroom.com/tools/background-remover",
    host: /^https:\/\/www\.photoroom\.com\/tools\/background-remover$/ },
  gallery: { start: "https://www.behance.net/", host: /^https?:\/\//i },
};
function igProv(name) { return IG_PROVIDERS[name] || IG_PROVIDERS.chatgpt; }
let igLoopRunning = false;
const igInflight = new Set();

async function igTabs() {
  const o = await chrome.storage.local.get(IG_KEY);
  return o[IG_KEY] || {};
}
// Ghi tuáº§n tá»±: nhiá»u job song song cÃ¹ng sá»­a map tab -> trÃ¡nh máº¥t cáº­p nháº­t (read-modify-write Ä‘ua nhau).
let igTabLock = Promise.resolve();
function igSetTab(tabId, val) {
  const run = igTabLock.then(async () => {
    const t = await igTabs();
    if (val === null) delete t[tabId]; else t[tabId] = val;
    await chrome.storage.local.set({ [IG_KEY]: t });
  });
  igTabLock = run.catch(() => {});
  return run;
}
async function igFindTab(jobId) {
  const t = await igTabs();
  for (const [k, v] of Object.entries(t)) if (v.job_id === jobId) return [Number(k), v];
  return [null, null];
}
async function igPost(path, data) {
  const r = await fetch(IG_BASE + path, { method: "POST", headers: { "Content-Type": "application/json", 'X-Bridge-Token': STUDIO_BRIDGE_TOKEN }, body: JSON.stringify(data || {}), signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error('bridge_http_' + r.status);
  let body = null; try { body = await r.json(); } catch { body = null; }
  return { ok: r.ok, status: r.status, body };
}
async function igGet(path) {
  const r = await fetch(IG_BASE + path, {headers:{'X-Bridge-Token':STUDIO_BRIDGE_TOKEN},signal:AbortSignal.timeout(10000)});
  return r.ok ? r.json() : null;
}
async function igTabAlive(tabId) {
  try { await chrome.tabs.get(tabId); return true; } catch { return false; }
}

/**
 * Tab-visibility shield.
 *
 * Gemini refuses to send / keeps its generate button idle while `document.visibilityState` is
 * "hidden" or `document.hasFocus()` is false. With the debugger attached to the job tab Chrome
 * reports it as visible + focused even while the user keeps working in another tab, and nothing in
 * the tab is written to. Measured on Chrome 156 with a real (non-headless) window: a background tab
 * switch hidden/false -> visible/true when the session is attached and reverts on detach; pages are
 * untouched. `Emulation.setPageVisibilityOverride` no longer exists in that build; focus emulation
 * plus the attached session is what flips both values.
 *
 * The shield is per session (an extension opening DevTools on our job tab takes it over) and a
 * failure leaves the job in the background:
 *   chrome.storage.local "visibilityShield" | vsh:<tabId> -> "on" | "off" | "err:<reason>"
 * The options page shows/changes the setting; background execution may fail without the shield.
 */
const IG_SHIELD_DEFAULT = "on";
const IG_SHIELD_SEEN = "vsh:";
const igShieldWaiting = new Map();

async function igShieldEnabled() {
  try {
    const o = await chrome.storage.local.get("visibilityShield");
    return (o.visibilityShield || IG_SHIELD_DEFAULT) !== "off";
  } catch { return false; }
}
function igShieldNote(tabId, state) {
  try { chrome.storage.local.set({ [IG_SHIELD_SEEN + tabId]: state }); } catch { /* ignore */ }
}
async function igShieldSession(tabId) {
  // No attach here: if another debugger already owns the tab, leave it alone (attaching would steal it).
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setFocusEmulationEnabled", { enabled: true });
  // Optional per Chrome build: pretend the page is visible too.
  await chrome.debugger.sendCommand({ tabId }, "Emulation.setPageVisibilityOverride",
    { page_visibility: "visible", inactive_before_activate: false }).catch(() => {});
}
/** Attach the shield to one job tab. Never throws: returns "on", "off", "skip" or "err:<reason>". */
async function igShieldStart(tabId, jobId, provider) {
  if (tabId == null || jobId == null || !["gemini", "qwen", "flow"].includes(provider)) return "skip";
  if (!await igShieldEnabled()) { igShieldNote(tabId, "off"); return "off"; }
  const pending = igShieldWaiting.get(tabId);
  if (pending) return pending; // another phase is already attaching: share its result
  const attempt = (async () => {
    await chrome.debugger.attach({ tabId }, "1.3");
    try {
      await igShieldSession(tabId);
    } catch (error) {
      // A session we could not configure is worse than none: drop it so Chrome does not keep showing
      // the "debugging this browser" banner for nothing.
      await chrome.debugger.detach({ tabId }).catch(() => {});
      throw error;
    }
  })();
  const settled = attempt.then(() => "on", (error) => "err:" + String(error && (error.message || error)).slice(0, 120));
  igShieldWaiting.set(tabId, settled);
  try {
    const state = await settled;
    igShieldNote(tabId, state === "on" ? "on" : state);
    return state;
  } finally {
    igShieldWaiting.delete(tabId);
  }
}
async function igShieldDrop(tabId) {
  igShieldWaiting.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch { /* not attached */ }
}
function igTabGone(tabId) {
  igShieldDrop(tabId).catch(() => {});
  try { chrome.storage.local.remove(IG_SHIELD_SEEN + tabId); } catch { /* ignore */ }
}
/** True while this tab is attached to our debugger session (i.e. the visibility shield is up). */
async function igIsShielded(tabId) {
  try {
    return (await chrome.debugger.getTargets()).some((t) => t.attached && t.tabId === tabId);
  } catch { return false; }
}
/** Called when a tab turns out not to be a job tab (sent by any other extension page). */
async function igReleaseTab(tabId) {
  if ((await igTabs())[tabId]) return false;
  await igShieldDrop(tabId);
  igTabGone(tabId);
  return true;
}
if (typeof chrome !== "undefined" && chrome.debugger) {
  chrome.debugger.onDetach.addListener((source, reason) => {
    if (!source || source.tabId == null) return;
    igShieldDrop(source.tabId);
    // Record the reason; the job remains in the background.
    igShieldNote(source.tabId, "err:detached:" + reason);
  });
}

// Options page plumbing: the "debugger" permission cannot be requested at runtime (Chrome refuses
// permissions that are absent from the manifest), so the user turns the shield off instead.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.origin !== "todbot-options") return undefined;
  /** A shield state written by another extension page ("vsh:<tabId>") or true for an attached tab. */
  (async () => {
    if (msg.type === "shield-status") {
      const tabs = await igTabs();
      const states = {};
      for (const id of Object.keys(tabs)) {
        const attached = await igIsShielded(Number(id));
        const o = await chrome.storage.local.get(IG_SHIELD_SEEN + id);
        states[id] = attached ? "on" : (o[IG_SHIELD_SEEN + id] || "pending");
      }
      const setting = await chrome.storage.local.get("visibilityShield");
      sendResponse({ enabled: (setting.visibilityShield || IG_SHIELD_DEFAULT) !== "off", tabs: states });
      return;
    }
    if (msg.type === "shield-set") {
      await chrome.storage.local.set({ visibilityShield: msg.value === "on" ? "on" : "off" });
      sendResponse({ ok: true, enabled: msg.value === "on" });
      return;
    }
    if (msg.type === "release-tab") {
      sendResponse({ released: await igReleaseTab(msg.tabId) });
      return;
    }
    if (msg.type === "open-options") { await chrome.runtime.openOptionsPage(); sendResponse({ ok: true }); return; }
    sendResponse({ error: "unknown" });
  })().catch((error) => sendResponse({ error: String(error) }));
  return true;
});


/** Read-only dashboard snapshot. Never expose the bridge token or job payloads. */
async function igDashboardStatus() {
  let bridge;
  try {
    const response = await fetch(IG_BASE + '/status', {
      headers: { 'X-Bridge-Token': STUDIO_BRIDGE_TOKEN }, signal: AbortSignal.timeout(3500),
    });
    if (response.status === 403 || response.status === 401) bridge = { state: 'unauthorized' };
    else if (!response.ok) bridge = { state: 'error', status: response.status };
    else {
      const body = await response.json();
      bridge = { state: 'online', workerConnected: body.worker_connected === true,
        textWorkerConnected: body.text_worker_connected === true, recoveryReady: body.recovery_client_ready === true,
        devModeConnected: body.dev_mode_connected === true };
    }
  } catch { bridge = { state: 'offline' }; }
  const [records, settings, browserTabs] = await Promise.all([
    igTabs(), chrome.storage.local.get(['visibilityShield', 'dashboardRefreshSeconds']), chrome.tabs.query({}),
  ]);
  const hosts = { chatgpt: 'chatgpt.com', gemini: 'gemini.google.com', flow: 'flow.google.com', mai: 'playground.microsoft.ai',
    qwen: 'chat.qwen.ai', arena: 'arena.ai', photoroom: 'www.photoroom.com' };
  const sites = Object.fromEntries(Object.entries(hosts).map(([id, host]) => [id,
    browserTabs.filter((tab) => { try { const url = new URL(tab.url || ''); return url.protocol === 'https:' && url.hostname === host; } catch { return false; } }).length]));
  const jobs = await Promise.all(Object.entries(records).map(async ([id, record]) => {
    const tabId = Number(id);
    if (!browserTabs.some((tab) => tab.id === tabId) || record.mode !== 'run') return null;
    const shield = ['gemini', 'qwen', 'flow'].includes(record.provider)
      ? (await igIsShielded(tabId) ? 'on' : ((await chrome.storage.local.get(IG_SHIELD_SEEN + id))[IG_SHIELD_SEEN + id] || 'pending'))
      : 'skip';
    let job = null;
    if (bridge.state === 'online') {
      try {
        const response = await fetch(IG_BASE + '/jobs/' + encodeURIComponent(record.job_id), {
          headers: { 'X-Bridge-Token': STUDIO_BRIDGE_TOKEN }, signal: AbortSignal.timeout(2500),
        });
        if (response.ok) job = await response.json();
      } catch { /* Status is optional; the local tab remains visible. */ }
    }
    return { provider: record.provider, status: job?.status || 'unknown', stage: job?.stage || null, shield };
  }));
  return { bridge, sites, jobs: jobs.filter(Boolean), shieldEnabled: (settings.visibilityShield || IG_SHIELD_DEFAULT) !== 'off',
    devEnabled: await devIsEnabled(),
    refreshSeconds: [5, 15, 30].includes(settings.dashboardRefreshSeconds) ? settings.dashboardRefreshSeconds : 15 };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.origin !== 'todbot-dashboard') return undefined;
  if (sender.id !== chrome.runtime.id || sender.url?.split('?')[0] !== chrome.runtime.getURL('dashboard.html')) {
    sendResponse({ error: 'unauthorized' }); return undefined;
  }
  (async () => {
    if (msg.type === 'status') return await igDashboardStatus();
    if (msg.type === 'shield-set' && typeof msg.enabled === 'boolean') {
      await chrome.storage.local.set({ visibilityShield: msg.enabled ? 'on' : 'off' });
      return { ok: true };
    }
    if (msg.type === 'dev-set' && typeof msg.enabled === 'boolean') {
      return await devSetEnabled(msg.enabled);
    }
    if (msg.type === 'refresh-set' && [5, 15, 30].includes(msg.seconds)) {
      await chrome.storage.local.set({ dashboardRefreshSeconds: msg.seconds });
      return { ok: true };
    }
    return { error: 'invalid_request' };
  })().then(sendResponse, () => sendResponse({ error: 'unavailable' }));
  return true;
});

/** Give the user their tab back when a running job tab closes. Jobs no longer steal focus (they run
 * in background tabs behind the shield), so nothing is brought forward here. */
async function igRestorePrevious(record) {
  void record;
}

async function igStartJob(job) {
  const [existingTab] = await igFindTab(job.job_id);
  if (existingTab != null && await igTabAlive(existingTab)) {
    return;
  }
  const provider = job.provider || "chatgpt";
  if (!Object.hasOwn(IG_PROVIDERS, provider)) throw new Error("Unsupported provider: " + provider);
  const site = IG_PROVIDERS[provider];
  let url = site.host.test(job.start_url || "") ? job.start_url : site.start;
  if (provider === 'arena') {
    const direct = new URL(job.image_task === 'chat' ? 'https://arena.ai/text/direct' : 'https://arena.ai/image/direct');
    direct.searchParams.set('model_a', job.model || 'max');
    url = direct.href;
  }
  // Remember what the user was looking at so the job does not steal the foreground for good.
  let restoreTab = null;
  try {
    const [previous] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    restoreTab = previous?.id ?? null;
  } catch { restoreTab = null; }
  const tab = await chrome.tabs.create({ url: "about:blank", active: false });
  try {
    await igSetTab(tab.id, {
      job_id: job.job_id, provider, mode: "run", started: false, at: Date.now(), restore_tab: restoreTab,
    });
    await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
    // Gemini/Qwen ask for a visible, focused page; give them one without taking the foreground.
    const shield = await igShieldStart(tab.id, job.job_id, provider);
    const opened = await igPost(`/jobs/${job.job_id}/progress`, { stage: "tab_opened", tab_id: tab.id });
    if (opened.body?.status !== "running") {
      await igCloseTab(tab.id);
      return;
    }
    await igPost(`/jobs/${job.job_id}/progress`, {
      trace: { level: shield.startsWith("err:") ? "warn" : "info", message: "opened automation tab",
        detail: { provider, url, tab: tab.id, shield } },
    }).catch(() => {});
    await chrome.tabs.update(tab.id, { url });
    if (provider === 'gallery') {
      void igRunGalleryJob(tab.id, job.job_id, url);
    }
  } catch (error) {
    await igPost(`/jobs/${job.job_id}/progress`, {
      trace: { level: "error", message: "could not open the automation tab", detail: String(error) },
    }).catch(() => {});
    await igCloseTab(tab.id);
    throw error;
  }
}

async function igRunGalleryJob(tabId, jobId, targetUrl) {
  const waitTabLoad = () => new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    }, 25000);
    const onUpdated = (id, info) => {
      if (id !== tabId || info.status !== 'complete' || settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then((t) => {
      if (t && t.status === 'complete' && !settled && t.url && t.url !== 'about:blank') {
        settled = true;
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }).catch(() => {
      if (!settled) { settled = true; clearTimeout(timer); chrome.tabs.onUpdated.removeListener(onUpdated); reject(new Error('Tab đã bị đóng')); }
    });
  });

  try {
    await igPost(`/jobs/${jobId}/progress`, { stage: 'loading', trace: { level: 'info', message: 'waiting gallery tab load', detail: { url: targetUrl } } }).catch(() => {});
    await waitTabLoad();
    await new Promise((r) => setTimeout(r, 1200));

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        for (let i = 0; i < 10; i++) {
          window.scrollBy(0, Math.max(850, window.innerHeight));
          await sleep(280);
        }
        window.scrollTo(0, 0);
        await sleep(500);

        const bodyText = (document.body?.innerText || '').trim();
        if (/maximum number of requests has been exceeded/i.test(bodyText)) {
          return { error: 'Behance đang giới hạn lượt truy cập (HTTP 429) trên trình duyệt. Hãy thử lại sau ít phút.' };
        }
        if (/this page isn.?t working/i.test(bodyText) && /http error/i.test(bodyText)) {
          return { error: 'Trang trả về lỗi HTTP khi tải trong Chrome.' };
        }

        const host = location.hostname.toLowerCase();
        const bestSrc = (img) => {
          const srcset = img.getAttribute('srcset') || '';
          let best = '';
          let bestW = 0;
          for (const part of srcset.split(',')) {
            const tokens = part.trim().split(/\s+/);
            const u = tokens[0];
            const w = parseInt(tokens[1] || '0', 10) || 0;
            if (u && w >= bestW) { best = u; bestW = w; }
          }
          return best || img.getAttribute('data-src') || img.currentSrc || img.src || '';
        };

        // 1. Behance
        if (host.includes('behance.net')) {
          const stateEl = document.querySelector('#beconfig-store_state');
          if (stateEl?.textContent) {
            try {
              const state = JSON.parse(stateEl.textContent);
              const project = state?.project?.project || state?.project || state;
              const urls = [];
              const walk = (n) => {
                if (!n || typeof n !== 'object') return;
                if (Array.isArray(n)) { n.forEach(walk); return; }
                const avail = n.imageSizes?.allAvailable;
                if (Array.isArray(avail) && avail.length > 0) {
                  const sorted = [...avail].filter((x) => typeof x?.url === 'string' && /^https?:\/\//i.test(x.url)).sort((a, b) => (Number(b.width) || 0) - (Number(a.width) || 0));
                  const pick = sorted[0]?.url || n.src;
                  if (typeof pick === 'string' && /^https?:\/\//i.test(pick)) urls.push(pick);
                } else if (n.type === 'image' || n.type === 'media_collection') {
                  const s = n.sizes || {};
                  const pick = s.original || s.max_3840 || s.max_1920 || s['1400'] || s.max_1240 || s.max_1200 || s.fs || s.disp || s.hd || n.src;
                  if (typeof pick === 'string' && /^https?:\/\//i.test(pick)) urls.push(pick);
                }
                if (Array.isArray(n.components)) walk(n.components);
                if (Array.isArray(n.modules)) walk(n.modules);
              };
              walk(project);
              if (urls.length > 0) {
                return {
                  sourceSite: 'behance',
                  title: String(project?.name || document.title || '').trim(),
                  description: String(project?.description || '').trim(),
                  tags: Array.isArray(project?.tags) ? project.tags.map((t) => (typeof t === 'string' ? t : t?.title || '')).filter(Boolean) : [],
                  referer: 'https://www.behance.net/',
                  imageUrls: [...new Set(urls)],
                };
              }
            } catch { /* fallback to DOM */ }
          }
          const moduleImgs = [...document.querySelectorAll('#project-modules img, [class*="ImageElement"] img, .project-module-image img, [data-ut="project-module"] img')]
            .filter((img) => !img.closest('[class*="ProjectCover"], [class*="PillShaped"], [class*="Related"], [class*="Footer"]'))
            .filter((img) => (img.naturalWidth || img.width || 0) >= 250)
            .map(bestSrc)
            .filter((src) => /^https?:\/\//i.test(src) && !/avatar|profile|user|\/projects\//i.test(src));
          const projectOnly = moduleImgs.filter((src) => /\/project_modules\//i.test(src));
          return {
            sourceSite: 'behance',
            title: String(document.querySelector('h1, [class*="Project-title"]')?.textContent || document.title || '').trim(),
            description: String(document.querySelector('meta[name="description"]')?.getAttribute('content') || '').trim(),
            tags: [],
            referer: 'https://www.behance.net/',
            imageUrls: [...new Set(projectOnly.length > 0 ? projectOnly : moduleImgs)],
          };
        }

        // 2. Zcool
        if (host.includes('zcool.com.cn')) {
          const cleanZcool = (raw) => {
            try {
              const u = new URL(raw);
              u.searchParams.delete('x-oss-process');
              u.pathname = u.pathname.replace(/(\.(?:jpg|jpeg|png|webp|gif))@[^/]*$/i, '$1');
              return u.toString();
            } catch { return raw; }
          };
          const imgs = [...document.querySelectorAll('.work-show-box img, [class*="workContent"] img, main img')]
            .filter((img) => (img.naturalWidth || img.width || 0) >= 250)
            .map(bestSrc)
            .filter((src) => /^https?:\/\//i.test(src) && !/avatar|headimg|icon|logo/i.test(src))
            .map(cleanZcool);
          return {
            sourceSite: 'zcool',
            title: (document.querySelector('h1') || document.querySelector('title'))?.textContent?.trim() || 'Zcool Work',
            description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
            tags: [],
            referer: 'https://www.zcool.com.cn/',
            imageUrls: [...new Set(imgs)],
          };
        }

        // 3. Generic
        const root = document.querySelector('main, article') || document.body;
        const imgs = [...root.querySelectorAll('img')]
          .filter((img) => !img.closest('header, nav, footer') && (img.naturalWidth || img.width || 0) >= 300 && (img.naturalHeight || img.height || 0) >= 200)
          .map(bestSrc)
          .filter((src) => /^https?:\/\//i.test(src) && !/avatar|icon|logo|favicon/i.test(src));
        return {
          sourceSite: 'generic',
          title: document.title || host,
          description: document.querySelector('meta[name="description"]')?.getAttribute('content') || '',
          tags: [],
          referer: location.origin,
          imageUrls: [...new Set(imgs)],
        };
      },
    });

    const payload = results?.[0]?.result;
    if (!payload || payload.error) {
      await igPost(`/jobs/${jobId}/result`, { error: payload?.error || 'Không đọc được nội dung từ tab trình duyệt.' }).catch(() => {});
    } else if (!Array.isArray(payload.imageUrls) || payload.imageUrls.length === 0) {
      await igPost(`/jobs/${jobId}/result`, { error: 'Không tìm thấy ảnh hợp lệ trên trang (có thể cần đăng nhập hoặc cuộn thêm).' }).catch(() => {});
    } else {
      await igPost(`/jobs/${jobId}/result`, { text: JSON.stringify(payload) }).catch(() => {});
    }
  } catch (error) {
    await igPost(`/jobs/${jobId}/result`, { error: String(error?.message || error) }).catch(() => {});
  } finally {
    await igCloseTab(tabId);
  }
}

async function igCloseTab(tabId) {
  if (tabId == null) return;
  const record = (await igTabs())[tabId] ?? null;
  // Drop the shield first: animations/timers keep running for the fraction of a second before the
  // tab is actually gone, and closing a debuggee is not something we want to race.
  await igShieldDrop(tabId);
  await igSetTab(tabId, null);
  igTabGone(tabId);
  try { await chrome.tabs.remove(tabId); } catch { /* Ä‘Ã£ Ä‘Ã³ng */ }
  await igRestorePrevious(record);
}

async function igDoAction(a) {
  const key = a.job_id + a.action;
  if (igInflight.has(key)) return;
  igInflight.add(key);
  let keep = false; // delete qua tab má»›i: giá»¯ inflight tá»›i khi cÃ³ imagegen-deleted
  try {
    const [tabId] = await igFindTab(a.job_id);
    if (a.action === "close") {
      await igCloseTab(tabId);
      await igPost(`/jobs/${a.job_id}/action-done`, { action: "close", ok: true });
      return;
    }
    if (a.action !== "delete") return;
    // Báº£o vá»‡: chá»‰ xoÃ¡ Ä‘Ãºng há»™i thoáº¡i cá»§a job, kÃ¨m dá»¯ liá»‡u Ä‘á»‘i chiáº¿u.
    if (!a.conversation_id || !a.expect || a.expect.conversation_id !== a.conversation_id) {
      await igPost(`/jobs/${a.job_id}/action-done`, { action: "delete", ok: false, refused: true, error: "tá»« chá»‘i xoÃ¡: action thiáº¿u conversation_id/expect" });
      if (tabId != null) await igCloseTab(tabId);
      return;
    }
    let res = null;
    if (tabId != null && await igTabAlive(tabId)) {
      try { res = await chrome.tabs.sendMessage(tabId, { type: "imagegen-delete", conversation_id: a.conversation_id, expect: a.expect }); }
      catch (e) { res = { ok: false, error: String(e) }; }
    }
    if (res && !res.ok && /^tá»« chá»‘i xoÃ¡/.test(res.error || "")) {
      await igCloseTab(tabId);
      await igPost(`/jobs/${a.job_id}/action-done`, { action: "delete", ok: false, refused: true, error: res.error });
      return;
    }
    if (res && res.ok) {
      await igCloseTab(tabId);
      await igPost(`/jobs/${a.job_id}/action-done`, { action: "delete", ok: true });
      return;
    }
    if (tabId != null) await igCloseTab(tabId);
    const provider = IG_PROVIDERS[a.provider] ? a.provider : "chatgpt";
    const tab = await chrome.tabs.create({ url: igProv(provider).start, active: false });
    await igSetTab(tab.id, { job_id: a.job_id, provider, mode: "delete", conversation_id: a.conversation_id, expect: a.expect, at: Date.now() });
    keep = true;
  } finally {
    if (!keep) igInflight.delete(key);
  }
}

async function igCleanupStaleTabs() {
  const t = await igTabs();
  for (const [k, v] of Object.entries(t)) {
    if (!(await igTabAlive(Number(k)))) { await igSetTab(k, null); continue; }
    if (v.mode === "delete" && Date.now() - v.at > 120000) {
      try { await chrome.tabs.remove(Number(k)); } catch {}
      await igSetTab(k, null);
      igInflight.delete(v.job_id + "delete");
      igPost(`/jobs/${v.job_id}/action-done`, { action: "delete", ok: false, error: "tab xoÃ¡ quÃ¡ 120s" }).catch(() => {});
    }
  }
}

async function igLoop() {
  if (igLoopRunning) return;
  igLoopRunning = true;
  let idleErr = 0;
  try {
    while (true) {
      await chrome.storage.local.get(IG_KEY);
      await studioFlushResults(igPost);
      let claimed = null;
      try {
        claimed = await igPost("/claim", { max: 1, wait: 20, worker: chrome.runtime.id, recovery_protocol: 1, text_protocol: 1, providers: Object.keys(IG_PROVIDERS) });
        idleErr = 0;
      } catch (e) {
        idleErr++;
        if (idleErr > 3) break; // bridge táº¯t: dá»«ng, alarm sáº½ thá»­ láº¡i
        await new Promise((r) => setTimeout(r, 3000));
        continue;
      }
      if (claimed && claimed.body && claimed.body.reload === true) {
        try { chrome.runtime.reload(); } catch {}
        return;
      }
      const jobs = (claimed && claimed.body && claimed.body.jobs) || [];
      for (const j of jobs) await igStartJob(j).catch(async (e) => {
        await igPost(`/jobs/${j.job_id}/progress`, {
          trace: { level: "error", message: "start job failed", detail: String(e) },
        }).catch(() => {});
        await igPost(`/jobs/${j.job_id}/result`, { error: "KhÃ´ng má»Ÿ Ä‘Æ°á»£c tab: " + e }).catch(() => {});
      });
      try {
        const acts = await igGet("/actions");
        for (const a of (acts && acts.actions) || []) igDoAction(a).catch(() => {});
      } catch { /* bá» qua */ }
      await igCleanupStaleTabs().catch(() => {});
    }
  } finally {
    igLoopRunning = false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("imagegen-")) return;
  const tabId = sender.tab && sender.tab.id;
  const surl = (sender.tab && sender.tab.url) || sender.url || "";
  if (tabId == null || !Object.values(IG_PROVIDERS).some((p) => p.host.test(surl))) {
    sendResponse({ ok: false, error: "bad sender" });
    return;
  }
  (async () => {
    const t0 = (await igTabs())[tabId];
    if (t0 && !igProv(t0.provider).host.test(surl)) return { ok: false, mode: null, error: "tab sai site cá»§a provider" };
    if (msg.type === "imagegen-hello") {
      const t = t0;
      // The content script asks twice (once at init, once inside GeminiImageGen.run). Answer with the
      // shield state so the worker knows whether `visibilityState === "visible"` can be trusted.
      const shield = t ? await igShieldStart(tabId, t.job_id, t.provider) : "skip";
      if (!t) return { mode: null, shield };
      if (t.mode === "delete") return { mode: "delete", job_id: t.job_id, conversation_id: t.conversation_id, expect: t.expect, shield };
      if (t.started) return { mode: null, shield }; // tab reload: khong chay lai job
      t.started = true;
      await igSetTab(tabId, t);
      const job = await igGet(`/jobs/${t.job_id}/payload`);
      if (!job) return { mode: null, shield };
      return { mode: "run", job, shield };
    }
    const t = (await igTabs())[tabId];
    // Step-level diagnostics from the content script (selectors, buttons, DOM snapshotâ€¦).
    // Traces carry no job_id on purpose â€” the tab record knows which job it belongs to.
    if (msg.type === "imagegen-trace") {
      if (!t) return { ok: false, error: "tab khÃ´ng thuá»™c job" };
      return igPost(`/jobs/${t.job_id}/progress`, { trace: msg.trace, tab_id: tabId });
    }
    if (!t || t.job_id !== msg.job_id) return { ok: false, error: "tab khÃ´ng thuá»™c job" };
    if (msg.type === "imagegen-focus") {
      return { ok: false, error: "background-only" };
    }
    if (msg.type === "imagegen-progress") {
      return igPost(`/jobs/${msg.job_id}/progress`, Object.assign({}, msg.data, { tab_id: tabId }));
    }
    if (msg.type === "imagegen-trusted-click" && t.provider === "flow" && t.mode === "run") {
      const x = Math.round(Number(msg.x));
      const y = Math.round(Number(msg.y));
      if (!Number.isFinite(x) || !Number.isFinite(y)) {
        return { ok: false, error: "invalid_click_coords" };
      }
      return await devWithDebugger(tabId, async () => {
        await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
          type: "mousePressed", x, y, button: "left", clickCount: 1,
        });
        await chrome.debugger.sendCommand({ tabId }, "Input.dispatchMouseEvent", {
          type: "mouseReleased", x, y, button: "left", clickCount: 1,
        });
        return { ok: true };
      });
    }
    if (msg.type === "imagegen-flow-open-upload" && t.provider === "flow" && t.mode === "run") {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        func: () => {
          const ov = document.querySelector(".cdk-overlay-container");
          const btn = ov && [...ov.querySelectorAll("button.sidebar-upload-btn, button")].find((el) => {
            if (!el || !el.getClientRects().length) return false;
            if (el.classList.contains("sidebar-upload-btn")) return true;
            const txt = String(el.innerText || el.textContent || "").trim();
            return /Tải nội dung nghe nhìn lên|Upload media/i.test(txt);
          });
          if (!btn) return { ok: false, error: "upload_button_not_found" };
          const origClick = HTMLInputElement.prototype.click;
          let restored = false;
          const restore = () => {
            if (restored) return;
            restored = true;
            HTMLInputElement.prototype.click = origClick;
          };
          HTMLInputElement.prototype.click = function () {
            if (this.type === "file") {
              restore();
              return;
            }
            return origClick.apply(this, arguments);
          };
          setTimeout(restore, 800);
          btn.click();
          return { ok: true };
        },
      });
      return results?.[0]?.result || { ok: false, error: "execute_script_empty" };
    }
    const imageHost = igProv(t.provider).imageHost;
    const fetchImage = msg.type === "imagegen-fetch-image" ||
      (msg.type === "imagegen-fetch-gemini-image" && t.provider === "gemini");
    if (fetchImage && imageHost && t.mode === "run") {
      const url = new URL(msg.url);
      if (url.protocol !== "https:" || !imageHost.test(url.hostname)) {
        throw new Error("Invalid provider image URL");
      }
      const response = await fetch(url, {
        credentials: (t.provider === "gemini" || t.provider === "flow") ? "include" : "omit",
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      if (!response.ok) throw new Error("Provider image HTTP " + response.status);
      const blob = await response.blob();
      if (!blob.type.startsWith("image/") || blob.size > 30 * 1024 * 1024) throw new Error("Invalid provider image");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let binary = "";
      for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
      return { ok: true, base64: btoa(binary), mime: blob.type };
    }
    if (msg.type === "imagegen-result") {
      await studioSaveResult(msg.job_id, msg.data || {});
      await studioFlushResults(igPost).catch(() => {});
      return {ok:true,stored:true};
    }
    if (msg.type === "imagegen-deleted") {
      igInflight.delete(msg.job_id + "delete");
      await igCloseTab(tabId);
      return igPost(`/jobs/${msg.job_id}/action-done`, { action: "delete", ok: !!msg.ok, refused: /^tá»« chá»‘i xoÃ¡/.test(msg.error || ""), error: msg.error || null });
    }
    return { ok: false, error: "unknown" };
  })().then((r) => sendResponse(r), (e) => sendResponse({ ok: false, error: String(e) }));
  return true;
});

chrome.tabs.onRemoved.addListener((tabId) => { igSetTab(tabId, null).catch(() => {}); });
chrome.alarms.create("imagegen-keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === "imagegen-keepalive") { igLoop(); void devLoop(); } });
chrome.runtime.onStartup.addListener(() => { igLoop(); void devLoop(); });
chrome.runtime.onInstalled.addListener(() => { igLoop(); void devLoop(); });
igLoop();
void devLoop();


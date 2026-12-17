/* Options page for the tab-visibility shield.
 * Talks to the service worker with `origin: "todbot-options"` messages (imagegen_bg.js), because
 * chrome.storage is shared anyway but only the worker knows which tabs/attachments are live. */
const call = (type, extra = {}) => chrome.runtime.sendMessage({ origin: "todbot-options", type, ...extra });

const SHIELD_LABEL = {
  on: ["on", "đang bật"],
  off: ["off", "đã tắt"],
  pending: ["pending", "đang bật…"],
  skip: ["off", "không áp dụng"],
};

function shieldBadge(value) {
  if (typeof value === "string" && value.startsWith("err:")) {
    return `<span class="badge err" title="${value.replace(/"/g, "&quot;")}">lỗi</span>`;
  }
  const [cls, text] = SHIELD_LABEL[value] || ["pending", value || "?"];
  return `<span class="badge ${cls}">${text}</span>`;
}

async function renderStatus() {
  const tbody = document.querySelector("#tabs tbody");
  const empty = document.getElementById("tabsEmpty");
  const box = document.getElementById("shield");
  let status = null;
  try { status = await call("shield-status"); } catch { status = null; }
  if (!status || status.error) {
    document.getElementById("save").textContent = "Không đọc được trạng thái từ background: " + (status?.error || "no response");
    return;
  }
  box.checked = Boolean(status.enabled);
  const entries = Object.entries(status.tabs || {});
  tbody.innerHTML = entries.map(([tabId, state]) =>
    `<tr><td><code>${tabId}</code></td><td>${state === "on" ? "đang chạy" : ""}</td><td>–</td><td>${shieldBadge(state)}</td></tr>`
  ).join("");
  empty.style.display = entries.length ? "none" : "";
}

document.addEventListener("DOMContentLoaded", () => {
  document.getElementById("shield").addEventListener("change", async (event) => {
    const enabled = event.target.checked;
    const reply = await call("shield-set", { value: enabled ? "on" : "off" }).catch((error) => ({ error: String(error) }));
    document.getElementById("save").textContent = reply?.ok
      ? (enabled ? "Đã bật: job mới sẽ chạy trong tab nền." : "Đã tắt: Gemini/Qwen vẫn chạy nền nhưng có thể bị kẹt.")
      : "Không lưu được: " + (reply?.error || "?");
    await renderStatus();
  });
  void renderStatus();
  setInterval(() => void renderStatus(), 2000);
});
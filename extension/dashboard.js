/* Extension dashboard: local diagnostics only, without reading prompts or credentials. */
const call = (type, extra = {}) => chrome.runtime.sendMessage({ origin: 'todbot-dashboard', type, ...extra });
const sites = [
  { id: 'chatgpt', name: 'ChatGPT', icon: 'C', capabilities: 'Ảnh · Chỉnh ảnh · Văn bản', url: 'https://chatgpt.com/' },
  { id: 'gemini', name: 'Gemini', icon: 'G', capabilities: 'Ảnh · Chỉnh ảnh · Văn bản', url: 'https://gemini.google.com/app' },
  { id: 'flow', name: 'Google Flow', icon: 'F', capabilities: 'Ảnh · Chỉnh ảnh', url: 'https://flow.google.com/project/ed54d824-87e6-408b-b53d-d9ec5a27a9a1' },
  { id: 'mai', name: 'MAI Playground', icon: 'M', capabilities: 'Ảnh · Chỉnh ảnh', url: 'https://playground.microsoft.ai/chat?model=mai-image-2-6' },
  { id: 'qwen', name: 'Qwen', icon: 'Q', capabilities: 'Ảnh · Chỉnh ảnh', url: 'https://chat.qwen.ai/' },
  { id: 'arena', name: 'Arena Direct', icon: 'A', capabilities: 'Ảnh · Văn bản', url: 'https://arena.ai/text/direct?model_a=max' },
  { id: 'photoroom', name: 'PhotoRoom', icon: 'P', capabilities: 'Xóa nền', url: 'https://www.photoroom.com/tools/background-remover' },
];
const statuses = { queued: 'Đang chờ', running: 'Đang chạy', completed: 'Hoàn tất', failed: 'Lỗi', timeout: 'Hết thời gian', cancelled: 'Đã dừng', unknown: 'Đang kiểm tra' };
const stages = { claimed: 'Đã nhận tác vụ', tab_opened: 'Đã mở tab', loading: 'Đang tải trang', sending: 'Đang gửi yêu cầu',
  selecting_image_mode: 'Đang chọn chế độ ảnh', waiting: 'Đang chờ kết quả', generating: 'Đang tạo ảnh',
  collecting: 'Đang nhận kết quả', downloading: 'Đang tải ảnh', waiting_worker: 'Đang chờ worker' };
const el = (id) => document.getElementById(id);
let timer = null;
let requestId = 0;
let rate = 15;
let settingsBusy = false;

function schedule() {
  clearTimeout(timer);
  timer = setTimeout(() => void refresh(), rate * 1000);
}
function renderSites(counts) {
  const list = el('sites');
  list.replaceChildren();
  for (const site of sites) {
    const row = document.createElement('div'); row.className = 'site';
    const icon = document.createElement('span'); icon.className = 'site-icon'; icon.textContent = site.icon;
    const main = document.createElement('div'); main.className = 'site-main';
    const name = document.createElement('div'); name.className = 'site-name'; name.textContent = site.name;
    const cap = document.createElement('div'); cap.className = 'site-cap'; cap.textContent = site.capabilities;
    main.append(name, cap);
    const count = document.createElement('span'); count.className = 'site-open';
    const n = Number(counts?.[site.id] || 0); count.textContent = !counts ? 'Chưa kiểm tra' : n ? `${n} tab mở` : 'Chưa mở';
    const button = document.createElement('button'); button.type = 'button'; button.className = 'site-link';
    button.textContent = 'Mở ↗'; button.setAttribute('aria-label', `Mở ${site.name}`);
    button.addEventListener('click', () => void chrome.tabs.create({ url: site.url }));
    row.append(icon, main, count, button); list.append(row);
  }
}
function renderJobs(jobs) {
  const list = el('jobs'); list.replaceChildren();
  if (!jobs.length) { const empty = document.createElement('p'); empty.className = 'empty'; empty.textContent = 'Chưa có tab tác vụ.'; list.append(empty); return; }
  for (const job of jobs) {
    const row = document.createElement('div'); row.className = 'job';
    const main = document.createElement('div'); main.className = 'job-main';
    const name = document.createElement('span'); name.className = 'job-name'; name.textContent = sites.find((site) => site.id === job.provider)?.name || 'Tác vụ';
    const stage = document.createElement('span'); stage.className = 'job-stage';
    stage.textContent = stages[job.stage] || (job.stage ? `Bước: ${job.stage}` : 'Chưa có thông tin bước');
    const state = document.createElement('span'); state.className = 'job-state'; state.textContent = statuses[job.status] || job.status;
    if (job.shield === 'on') stage.textContent += ' · hỗ trợ chạy nền đang bật';
    else if (String(job.shield).startsWith('err:')) stage.textContent += ' · lỗi hỗ trợ chạy nền';
    main.append(name, stage); row.append(main, state); list.append(row);
  }
}
function renderBridge(bridge, jobs) {
  const badge = el('bridge-badge'); const dot = el('worker-dot');
  const state = bridge?.state || 'offline';
  const online = state === 'online';
  badge.className = `badge ${online ? 'online' : 'offline'}`;
  badge.replaceChildren(document.createElement('i'), document.createTextNode(online ? 'Đang kết nối' : state === 'unauthorized' ? 'Chưa xác thực' : state === 'error' ? 'Có lỗi' : 'Chưa kết nối'));
  el('bridge-detail').textContent = online
    ? (bridge.workerConnected ? 'Bridge đang phản hồi và đã nhận tín hiệu worker gần đây.' : 'Bridge đang phản hồi; chưa thấy tín hiệu worker trong 60 giây gần đây.')
    : state === 'unauthorized' ? 'Bridge từ chối xác thực. Kiểm tra cấu hình token của extension và bridge.'
    : state === 'error' ? `Bridge trả lỗi HTTP ${Number(bridge.status) || 0}.` : 'Không liên lạc được bridge. Hãy kiểm tra bridge đã chạy trên máy này.';
  dot.className = `dot ${online && bridge.workerConnected ? 'online' : 'offline'}`;
  el('worker-label').textContent = online ? (bridge.workerConnected ? 'Worker: có tín hiệu' : 'Worker: chưa có tín hiệu') : 'Worker: chưa xác định';
  el('jobs-count').textContent = `${jobs.length} tab tác vụ`;
}
async function refresh() {
  const id = ++requestId;
  try {
    const status = await call('status');
    if (id !== requestId) return;
    if (!status || status.error) throw new Error('worker_unavailable');
    if (!settingsBusy) {
      el('shield').checked = Boolean(status.shieldEnabled); el('shield').disabled = false;
      el('dev-mode').checked = Boolean(status.devEnabled); el('dev-mode').disabled = false;
      el('dev-mode-note').textContent = status.devEnabled
        ? (status.bridge?.devModeConnected ? 'Đang bật · Bridge MCP đã kết nối.' : 'Đang bật · Đang chờ bridge 127.0.0.1:5683.')
        : 'Đang tắt. Chỉ bật khi cần AI kiểm tra/test trực tiếp trên Chrome.';
      rate = [5, 15, 30].includes(status.refreshSeconds) ? status.refreshSeconds : 15;
      el('refresh-rate').value = String(rate); el('refresh-rate').disabled = false;
    }
    renderBridge(status.bridge, status.jobs || []);
    renderSites(status.sites); renderJobs(status.jobs || []);
  } catch {
    if (id !== requestId) return;
    el('bridge-badge').className = 'badge offline';
    el('bridge-badge').replaceChildren(document.createElement('i'), document.createTextNode('Không đọc được'));
    el('bridge-detail').textContent = 'Không đọc được trạng thái extension. Hãy tải lại extension rồi thử lại.';
    el('worker-dot').className = 'dot offline'; el('worker-label').textContent = 'Worker: chưa xác định';
    el('shield').disabled = true; el('dev-mode').disabled = true; el('refresh-rate').disabled = true;
  } finally { if (id === requestId) schedule(); }
}
async function saveSetting(type, extra) {
  settingsBusy = true; el('shield').disabled = true; el('dev-mode').disabled = true; el('refresh-rate').disabled = true;
  el('settings-message').textContent = '';
  try {
    const result = await call(type, extra);
    if (!result?.ok) throw new Error('save_failed');
  } catch { el('settings-message').textContent = 'Không lưu được cài đặt. Hãy thử lại.'; }
  finally { settingsBusy = false; await refresh(); }
}
document.addEventListener('DOMContentLoaded', () => {
  el('version').textContent = `v${chrome.runtime.getManifest().version}`;
  renderSites();
  el('refresh').addEventListener('click', () => void refresh());
  el('shield').addEventListener('change', (event) => void saveSetting('shield-set', { enabled: event.target.checked }));
  el('dev-mode').addEventListener('change', (event) => void saveSetting('dev-set', { enabled: event.target.checked }));
  el('refresh-rate').addEventListener('change', (event) => void saveSetting('refresh-set', { seconds: Number(event.target.value) }));
  el('advanced').addEventListener('click', () => void chrome.runtime.openOptionsPage());
  void refresh();
});

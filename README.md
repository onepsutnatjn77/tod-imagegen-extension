# TodBotAgent ImageGen · Studio (`tod-imagegen-extension`)

Chrome Extension + Local Bridge (`127.0.0.1:5683`) cho Affinity AI Manager và Tod Workflow Design, hỗ trợ **tự động cập nhật qua GitHub Releases**.

## Cài đặt lần đầu trên máy khác

1. Tải `todbot-extension_update.zip` từ **[Releases](https://github.com/onepsutnatjn77/tod-imagegen-extension/releases/latest)** và giải nén vào một thư mục (ví dụ `E:\Setup\Affinity Script\todbot-imagegen\`).
2. Mở Chrome → `chrome://extensions` → bật **Developer mode** → **Load unpacked** → chọn thư mục `extension/`.
3. Khởi động `bridge.py` (hoặc bật Cầu nối ImageGen trong Affinity AI Manager).

## Tự động cập nhật khi có bản mới

- **Affinity AI Manager** tự kiểm tra bản mới trên GitHub Releases định kỳ và hiện hộp thoại **Yes / No**.
- Ấn **Yes** → tự tải `todbot-extension_update.zip`, kiểm tra `SHA256`, ghi đè `extension/` + `bridge.py` và **xóa sạch file cũ thừa** (giữ nguyên `bridge-config.json` và `extension/bridge-config.js`), sau đó tự gửi tín hiệu reload extension trong Chrome.

## Phát hành bản mới (tự động 100%, không cần mở trình duyệt)

Bấm đúp `RELEASE_GITHUB.bat` hoặc chạy:
```powershell
python release_github.py --version 1.11.1 --title "Cập nhật adapter" --notes "Mô tả thay đổi"
```

# Đóng gói bản portable (ứng dụng Windows)

Tạo một thư mục chạy độc lập (một exe Rust, không cần Python/Node), copy sang máy khác là chạy.

## Yêu cầu trên máy build

- Windows 10/11, Rust stable (`cargo`), Windows SDK (`rc.exe`, để gắn icon vào exe)

Thư mục build của cargo đặt ngoài repo: `CARGO_TARGET_DIR`, mặc định `%LOCALAPPDATA%\mpt-dashboard-target`.

## Build

```powershell
.\build\build.ps1
```

Kết quả: `dist\MPT Call Dashboard\`

```
MPT Call Dashboard\
├─ MPT Call Dashboard.exe        ← chạy cái này (máy chủ + phân tích + cửa sổ, ~14 MB)
├─ V2_0_Call_Dashboard_MPT.html  ← file rời, sửa nóng được
├─ dashboard-core.js             ← logic thuần dùng chung
├─ dashboard-csv-worker.js       ← Web Worker (tổng hợp ngoài luồng UI)
├─ apply-update.ps1              ← chạy khi tự cập nhật
└─ vendor\                       ← plotly + font
```

`MPT Call Dashboard.exe` chạy server nội bộ rồi mở dashboard bằng **cửa sổ Microsoft Edge
(hoặc Chrome) ở chế độ `--app`** — không thanh địa chỉ, hồ sơ Edge riêng trong `data\edge\`.
Không nhúng thư viện GUI nào nên bundle nhỏ và ổn định.

Lần chạy đầu tự tạo `config\` (có `profiles.json` + `secret.key`), `logs\`, `data\edge\`
ngay trong thư mục app.

## Chép sang máy khác

Copy **cả thư mục** `MPT Call Dashboard\`. Kể cả `config\` → mật khẩu MPT đã lưu vẫn dùng
được vì `secret.key` đi kèm.

> ⚠️ **Bảo mật:** ai đọc được thư mục (hoặc USB chứa nó) đều giải mã được mật khẩu MPT,
> vì khóa nằm ngay trong `config\secret.key`. Đừng đặt thư mục lên ổ chia sẻ công khai.

## Yêu cầu trên máy chạy

- Windows 10 / 11
- **Microsoft Edge** (có sẵn trên mọi máy Win10/11) hoặc **Google Chrome**. Thiếu cả hai
  trình duyệt thì app báo lỗi kèm hướng dẫn.

## Ghi chú

- `.exe` **chưa ký số** → Windows SmartScreen có thể cảnh báo "unknown publisher" và một số
  antivirus báo nhầm ở lần đầu. Chấp nhận được khi copy nội bộ giữa máy quen; muốn hết cảnh
  báo thì cần chứng chỉ Authenticode để ký.
- `.exe` mở lên tắt ngay → chạy chế độ máy chủ để xem lỗi:
  `& '.\MPT Call Dashboard.exe' --port 8787 2>&1 | Out-Host` rồi mở http://127.0.0.1:8787/.
- `MPT_DASHBOARD_DEBUG=1` → cửa sổ mở kèm DevTools.
- Icon dùng chung cho `.exe` và cửa sổ ứng dụng: `favicon.ico` ở thư mục gốc.
```

## Phát hành & cập nhật

```powershell
.\build\release.ps1 -Version 2.0.0   # ghi version.json, build, tạo dist\MPT-Call-Dashboard-2.0.0.zip
```

Zip không chứa `config\`, `data\`, `logs\` của máy build; script cũng tạo file `.sha256` cạnh zip.
Đăng **cả hai file** lên GitHub Releases bằng lệnh `gh release create` mà script in ra (repo phải public).

Khi mở app, `/api/update-check` so `version.json` với release mới nhất. Có bản mới thì thanh tiêu đề
hiện nút "Cập nhật lên x.y.z". Bấm nút + xác nhận: app tải zip, kiểm SHA256, giải nén, rồi
`apply-update.ps1` chờ app thoát, chép đè (giữ `config\`, `data\`, `logs\`, `.cache\`), tự mở lại.
Bản cũ được sao lưu ở `.update-backup\` và tự khôi phục nếu chép lỗi. Chỉ chạy được với bản `.exe`.
Bản Python (1.x) cập nhật lên 2.0.0 qua đúng cơ chế này: `apply-update.ps1` của gói mới xóa `_internal\`, `node.exe`,
`analytics-worker.js` sau khi chép thành công.

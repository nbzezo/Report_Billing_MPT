# Bàn giao — chuyển ứng dụng sang Rust

Đọc trước: [MAP.md](MAP.md) (kế hoạch + trạng thái), [DECISIONS.md](DECISIONS.md) (ADR-001…015).
Skill nạp tiếp: `rust-anything` (quy trình whole-app).

## Đang ở đâu
- Đợt 1 xong, chờ người dùng duyệt rồi gộp `feat/rust-port` vào `main` (ADR-014). Tiếp theo: đợt 2 (MPT).
- Cửa trước `mpt-dashboard` trả lời tại chỗ: file giao diện, API dữ liệu khi không đồng bộ, data-status, db-compact,
  maintenance. Còn chuyển tiếp sang Python: mọi thứ cần MPT (đồng bộ, profile, accounts, gateway, cid-events có sync), AI, rủi ro, cập nhật.
- Kiểm tra: `node rust/app-cases/replay.mjs <mpt-dashboard.exe> 20000` (46/46 gần nhất);
  phần phân tích với worker Node: `node rust/analytics-proto/bench/parity.js <thư mục có data/> <analytics-proto.exe> <profile> <from> <to>`.
- Biến môi trường: `MPT_RUST_OFF=report-bundle,report-cube,call-details,billing,data-status,calldata` (quay về Python),
  `MPT_AUTO_COMPACT=0`, `ANALYTICS_SNAPSHOTS=0`, `ANALYTICS_BUNDLE_CACHE=0`, `MPT_PYTHON`.

## Đợt 2 — việc kế tiếp
1. Profile store (đọc/ghi `config/profiles.json`, mã hóa `portable-gcm:` AES-256-GCM với `config/secret.key`, đọc blob cũ).
2. MptClient (đăng nhập, phiên, xuất CSV theo tài khoản/chiều gọi) + `_sync_calldata` + `ingest_csv` (giữ nguyên ghi
   sync_partitions/daily stats/revision).
3. Gateway map (`scripts/gateway_map.py`), sự kiện CID (`scripts/routing_events.py`).

## Lưu ý đã gặp
- Build: đặt `CARGO_TARGET_DIR` ngoài repo; exe đang chạy thì build vào thư mục target khác.
- Python `http.server` trả HTTP/1.0; bộ so dùng `redirect: 'manual'`.
- Tiến trình con phải gắn Job Object, nếu không bị kill đột ngột sẽ để lại Python mồ côi giữ pipe/cổng.
- Sắp lại DB ở chế độ WAL ghi hai lần (WAL + file): DB thật mất ~10 phút.
- Thông báo sắp lại DB: route `/api/maintenance` và `/api/db-compact` không qua khóa bảo trì (tránh khóa chết).

# Bàn giao — chuyển ứng dụng sang Rust

Đọc trước: [MAP.md](MAP.md) (kế hoạch + trạng thái), [DECISIONS.md](DECISIONS.md) (ADR-001…015).
Skill nạp tiếp: `rust-anything` (quy trình whole-app).

## Đang ở đâu (đợt 1)
- Nhánh `feat/rust-port`. Workspace `rust/`: `analytics-proto` (thư viện `analytics` + chương trình stdin/stdout),
  `app` (chương trình `mpt-dashboard`, cửa trước axum).
- Cửa trước hiện **chuyển tiếp mọi yêu cầu** sang `scripts/mpt_dashboard_server.py` (chạy nền, gắn Job Object).
- Bộ so hai máy chủ: `node rust/app-cases/replay.mjs <mpt-dashboard.exe> [số dòng]` — dựng dữ liệu mẫu tổng hợp
  (`make_fixture.py`, không có dữ liệu thật), chạy Python gốc và cửa trước trên hai bản chép, so 39 yêu cầu theo ADR-004.
  Kết quả gần nhất: 39/39 khớp (toàn bộ còn chuyển tiếp).
- Bộ so phần phân tích với worker Node: `node rust/analytics-proto/bench/parity.js <repo> <analytics-proto.exe> <profile> <from> <to>`
  (dùng DB thật; chỉ chạy trên máy người dùng, không commit kết quả).

## Việc kế tiếp của đợt 1 (theo thứ tự)
1. Phục vụ file giao diện tại chỗ (/, file tĩnh cho phép, 308, trang lỗi 404/403 giống từng byte của http.server).
2. Lớp lưu trữ Rust (đọc): analytics_revision, scope_summary, status, stream_csv (CSV giống từng byte), cleanup, compact (ADR-010/013).
3. API dữ liệu tại chỗ khi `sync` là none/0/false: report-bundle, report-cube, call-details, billing-report, billing-detail,
   calldata.csv, data-status, db-compact; export-progress cho job của Rust, job lạ thì chuyển tiếp. Có đồng bộ thì chuyển tiếp nguyên yêu cầu sang Python.
4. Phân tích gọi trong tiến trình qua `analytics::Worker` (ADR-012) + cache bundle trên đĩa + lưu sẵn theo cột (ADR-011).
5. `ORDER BY start_stamp, rowid` ở mọi truy vấn nạp (Python, JS worker, Rust) để thứ tự dòng trùng giờ cố định.

## Lưu ý đã gặp
- Build: đặt `CARGO_TARGET_DIR` ngoài repo.
- Python `http.server` trả HTTP/1.0; bộ so dùng `redirect: 'manual'`.
- Tiến trình con phải gắn Job Object, nếu không bị kill đột ngột sẽ để lại Python mồ côi.

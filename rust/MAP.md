# Bản đồ chuyển ứng dụng sang Rust

**Mục tiêu:** một file exe Rust làm mọi việc ứng dụng Python + Node đang làm, giao diện HTML/JS giữ nguyên ([ADR-001](DECISIONS.md), [ADR-002](DECISIONS.md)).
Phiên mới: đọc file này, rồi `HANDOFF.md` nếu có. Quyết định: [DECISIONS.md](DECISIONS.md). Thuật ngữ: [GLOSSARY.md](GLOSSARY.md).

## ADR
001 chuyển toàn bộ · 002 giữ HTML/JS · 003 phạm vi · 004 tiêu chuẩn giống · 005 tương thích dữ liệu · 006 cửa trước + chuyển tiếp ·
007 bốn điểm dừng · 008 AI gọi HTTP · 009 mã cũ vào legacy/ · 010 sắp lại SQLite · 011 lưu sẵn theo cột · 012 phân tích chung tiến trình ·
013 dọn DB tự động · 014 nhánh feat/rust-port · 015 nền tảng kỹ thuật ·
016 đọc xlsx bằng zip + quick-xml · 017 serde_json float_roundtrip ·
018 rủi ro: thứ tự cố định khi trùng giây · 019 lỗi Claude/Gemini tiếng Việt ·
020 đầu vào sai, không chuyển tiếp Python · 021 trình khởi chạy + Job Object · 022 ca cố định MPT_NOW ·
023 bỏ Python · 024 nạp lại CSV theo giây · 025 nhiều nhân CPU, không GPU

## Các phần (trạng thái: open / claimed by <phiên> <ngày> / done)

### Đợt 1 — cửa trước, lưu trữ, phân tích (xong, đã gộp vào main 2026-12-04)
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Ghi hành vi máy chủ | `scripts/mpt_dashboard_server.py` | **done** — `app-cases/replay.mjs` so trực tiếp Python ↔ Rust trên dữ liệu mẫu tổng hợp (46 ca) |
| Cửa trước axum, chuyển tiếp phần chưa chuyển, Job Object | — | **done** — `app/src/main.rs`, `backend.rs` |
| File giao diện (/, file tĩnh, 302/308/304, trang lỗi) | http.server | **done** — `app/src/static_files.rs` |
| Phân tích trong tiến trình (ADR-012) + cache bundle trên đĩa | `analytics-worker.js` | **done** — parity với Node: xem `bench/parity.js` |
| Lưu sẵn theo cột (ADR-011) | — | **done** — `analytics-proto/src/snapshot.rs` |
| Lưu trữ: analytics_revision, scope_summary, status, CSV, cleanup | `scripts/call_store.py` | **done** — `app/src/store.rs` |
| Sắp lại DB (ADR-010) + tự động có thông báo (ADR-013) | `call_store.compact` | **done** — `app/src/maintenance.rs`; DB thật: 606 s, 3,48 → 2,47 GB, thứ tự dòng không đổi |
| API dữ liệu khi không đồng bộ: report-bundle, report-cube, call-details, billing-*, calldata.csv, data-status, export-progress, db-compact | server | **done** — `app/src/api.rs` |
| Ingest CSV, sync_partitions, daily stats | `call_store.ingest_csv` | **done** (2026-12-04) — `app/src/ingest.rs`, `pycsv.rs`; replay 87/87 + trạng thái DB/cache giống hệt (mock MPT); cargo test/clippy sạch |

### Đợt 2 — kết nối MPT (xong, đã gộp vào main 2026-12-04; route ở `app/src/mpt_api.rs`)
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Profile + mã hóa mật khẩu (AES-GCM keyfile, đọc blob cũ) | server `ProfileStore`, `SecretProtector` | **done** (2026-12-04) — `app/src/profiles.rs`; replay 87/87 + trạng thái DB/cache giống hệt (mock MPT); cargo test/clippy sạch |
| MPT client: đăng nhập, xuất CDR theo tài khoản/chiều gọi, đồng bộ | server | **done** (2026-12-04) — `app/src/mpt.rs`, `sync.rs`; replay 87/87 + trạng thái DB/cache giống hệt (mock MPT); cargo test/clippy sạch |
| Gateway map + gateway-cids/sync/automap | `scripts/gateway_map.py` | **done** (2026-12-04) — `app/src/gateway.rs`; replay 87/87 + trạng thái DB/cache giống hệt (mock MPT); cargo test/clippy sạch |
| Sự kiện CID (routing reports) | `scripts/routing_events.py` | **done** (2026-12-04) — `app/src/cid_events.rs`; replay 87/87 + trạng thái DB/cache giống hệt (mock MPT); cargo test/clippy sạch |

### Đợt 3 — AI, rủi ro (xong, đã gộp vào main 2026-12-04; route ở `app/src/ai_api.rs`)
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| LLM: cấu hình, test, hỏi (Claude, Gemini, DeepSeek, OpenAI-compatible) | `scripts/llm_client.py`, `scripts/llm_providers/` | **done** (2026-12-04) — `app/src/llm.rs`, `prompts.rs` (sinh từ Python), `ai_api.rs`; replay 111/111 (mock AI), cargo test/clippy sạch |
| Phân tích rủi ro CID (pandas → Rust) | `scripts/risk_engine.py` | **done** (2026-12-04) — `app/src/risk.rs`; `risk_diff.py` 300+500 bộ ngẫu nhiên khớp tuyệt đối (ADR-018), replay 111/111 |

### Đợt 4 — trình khởi chạy, đóng gói, dọn mã cũ
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Trình khởi chạy: mutex, cửa sổ Edge `--app`, phát hiện đóng | `scripts/mpt_dashboard_app.py` | **done** (2026-12-04) — `app/src/launcher.rs` (ADR-021); thử exe thật: mở cửa sổ, lần hai không mở thêm, đóng cửa sổ thì exe thoát, kill exe thì Edge đóng |
| Tự cập nhật: update-check/apply, tương thích gói phát hành | server + `build/apply-update.ps1` | **done** (2026-12-04) — `app/src/update.rs`; update-check gọi GitHub thật; `apply-update.ps1` thử chuyển thư mục bản Python sang bản Rust (xóa `_internal`, `node.exe`; giữ `config`; mở lại). Chưa thử tải gói thật (chưa có bản phát hành 2.0.0) |
| Đóng gói, phát hành (thay `build/build.ps1`, `release.ps1`) | `build/` | **done** (2026-12-04) — `build.ps1` dùng cargo, gói 18 MB (exe 13,8 MB có icon); `release.ps1` không đổi |
| Gỡ chuyển tiếp Python khỏi đường chạy thường (ADR-020) | `backend.rs` | **done** (2026-12-04) — replay 120/120 với bản Rust chạy không có Python |
| Bộ ca cố định (ADR-022) | — | **done** (2026-12-04) — `app-cases/golden-20000.json.gz`, REPLAY_GOLDEN 120/120 |
| 4.0 Phân tích theo lần gọi `attemptStats` (JS + Rust + giao diện), xong rồi ghi lại bộ ca cố định — [PLAN-attempt-analysis.md](PLAN-attempt-analysis.md) | tính năng mới | **done** (2026-12-04, nhánh `feat/attempt-analysis`, đã gộp vào `main` và push) — node test 111/111, pytest 250, cargo test/clippy/fmt sạch; parity.js DB thật 15/15; replay 120/120 so với Python; ghi lại `golden-20000.json.gz`, REPLAY_GOLDEN 120/120 |
| Tag `last-python`, gỡ `backend.rs`/MPT_RUST_OFF, dời mã cũ vào `legacy/` (ADR-009) | — | **done** (2026-12-04, nhánh `feat/lift-python`, đã gộp vào `main` và push, ADR-023) — node test 111/111, test giao diện 117/117, cargo test/clippy/fmt sạch; replay 120/120 so với Python (lấy từ legacy/); ghi lại golden-20000.json.gz, REPLAY_GOLDEN 120/120; risk_diff 100/100; parity.js DB thật 15/15 |

## Câu hỏi mở
- Bộ ca cố định chưa chạy lại vào một ngày khác ngày ghi.
- Bộ ca cố định (ghi 06/12) đã lệch 23/120 ca từ trước ADR-025 (các tính năng giao diện/CID sau đó): cần ghi lại khi có Python tham chiếu.
- Thông báo sắp lại DB trên giao diện mới kiểm tra bằng mã, chưa xem trên trình duyệt.

## Ngoài phạm vi
- Viết lại giao diện bằng Rust (ADR-002).
- Script phụ: benchmark_queries, optimize_store, run-worktree; `dashboard-csv-worker.js` (ADR-003).

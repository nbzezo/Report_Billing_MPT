# Bản đồ chuyển ứng dụng sang Rust

**Mục tiêu:** một file exe Rust làm mọi việc ứng dụng Python + Node đang làm, giao diện HTML/JS giữ nguyên ([ADR-001](DECISIONS.md), [ADR-002](DECISIONS.md)).
Phiên mới: đọc file này, rồi `HANDOFF.md` nếu có. Quyết định: [DECISIONS.md](DECISIONS.md). Thuật ngữ: [GLOSSARY.md](GLOSSARY.md).

## ADR
001 chuyển toàn bộ · 002 giữ HTML/JS · 003 phạm vi · 004 tiêu chuẩn giống · 005 tương thích dữ liệu · 006 cửa trước + chuyển tiếp ·
007 bốn điểm dừng · 008 AI gọi HTTP · 009 mã cũ vào legacy/ · 010 sắp lại SQLite · 011 lưu sẵn theo cột · 012 phân tích chung tiến trình ·
013 dọn DB tự động · 014 nhánh feat/rust-port · 015 nền tảng kỹ thuật

## Các phần (trạng thái: open / claimed by <phiên> <ngày> / done)

### Đợt 1 — cửa trước, lưu trữ, phân tích
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Ghi hành vi máy chủ (ca kiểm tra theo API) | `scripts/mpt_dashboard_server.py` | open |
| Cửa trước axum: phục vụ file giao diện, chuyển tiếp sang Python | — | open |
| Phân tích: cube/bundle/detail/billing (worker Node) | `analytics-worker.js`, `dashboard-core.js` | **done** — `rust/analytics-proto`, parity 15/15 trên 3 profile (2026-12-04); còn: chuyển thành thư viện (ADR-012), cache bundle trên đĩa |
| Lưu sẵn theo cột (ADR-011) | — | open |
| Lưu trữ SQLite: schema, ingest, cleanup, compact (ADR-010, ADR-013), daily stats, revision, scope_summary, query_csv | `scripts/call_store.py` | open |
| API dữ liệu: report-bundle, report-cube, call-details, billing-*, calldata.csv, data-status, db-compact, export-progress | server | open |

### Đợt 2 — kết nối MPT
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Profile + mã hóa mật khẩu (AES-GCM keyfile, đọc blob cũ) | server `ProfileStore`, `SecretProtector` | open |
| MPT client: đăng nhập, xuất CDR theo tài khoản/chiều gọi, đồng bộ | server | open |
| Gateway map + gateway-cids/sync/automap | `scripts/gateway_map.py` | open |
| Sự kiện CID (routing reports) | `scripts/routing_events.py` | open |

### Đợt 3 — AI, rủi ro
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| LLM: cấu hình, test, hỏi (Claude, Gemini, DeepSeek, OpenAI-compatible) | `scripts/llm_client.py`, `scripts/llm_providers/` | open |
| Phân tích rủi ro CID (pandas → Rust) | `scripts/risk_engine.py` | open |

### Đợt 4 — trình khởi chạy, đóng gói, dọn mã cũ
| Phần | Nguồn cũ | Trạng thái |
|---|---|---|
| Trình khởi chạy: mutex, cửa sổ Edge `--app`, phát hiện đóng | `scripts/mpt_dashboard_app.py` | open |
| Tự cập nhật: update-check/apply, tương thích gói phát hành | server + `build/apply-update.ps1` | open |
| Đóng gói, phát hành (thay `build/build.ps1`, `release.ps1`) | `build/` | open |
| Tag `last-python`, dời mã cũ vào `legacy/` (ADR-009) | — | open |

## Câu hỏi mở
- (chưa có)

## Ngoài phạm vi
- Viết lại giao diện bằng Rust (ADR-002).
- Script phụ: benchmark_queries, optimize_store, run-worktree; `dashboard-csv-worker.js` (ADR-003).

# Bàn giao — chuyển ứng dụng sang Rust

Bắt đầu phiên mới:
1. Nạp skill `rust-anything`. Quy trình viết lại toàn ứng dụng nằm ở `C:\Users\tuand\.claude\skills\rust-anything\whole-app.md`.
2. Đọc [MAP.md](MAP.md) (trạng thái từng phần), [DECISIONS.md](DECISIONS.md) (ADR-001…015, không được làm trái) và [GLOSSARY.md](GLOSSARY.md).
3. Nhận một phần trong MAP.md (ghi `claimed by <phiên> <ngày>`), làm xong thì đổi thành `done` kèm kết quả kiểm tra.
4. Dừng báo cáo người dùng sau mỗi đợt (ADR-007). Được duyệt thì gộp `feat/rust-port` vào `main` (ADR-014).
5. Người dùng muốn trả lời từng câu hỏi qua hộp chọn (AskUserQuestion), không thích đọc một khối chữ dài.

## Trạng thái (04/12/2026)
- **Đợt 1 xong**, đã gộp vào `main` (chưa push). Nhánh làm việc: `feat/rust-port`.
- Workspace `rust/`:
  - `analytics-proto`: thư viện `analytics` (cube/bundle/detail/billing, bản lưu sẵn, cache bundle) và chương trình stdin/stdout cùng tên.
  - `app`: chương trình `mpt-dashboard`, là cửa trước axum.
- Cửa trước trả lời tại chỗ:
  - file giao diện;
  - report-bundle và calldata.csv khi `sync` là none/0/false;
  - report-cube, call-details, billing-report, billing-detail, data-status, export-progress (job của Rust);
  - db-compact, maintenance.
- **Mọi thứ khác chuyển tiếp sang `scripts/mpt_dashboard_server.py`.** Python chạy nền trên một cổng ngẫu nhiên, gắn Job Object; Python lại tự gọi worker Node cho các yêu cầu có đồng bộ.
- Bản chạy thử: `dist/rust/mpt-dashboard.exe --root . --port 8787` (thư mục `dist/` bị git bỏ qua). Log ở `logs/rust-front-door.log`.
  Cần `python` trong PATH, hoặc đặt `MPT_PYTHON`.
- Bản sao lưu DB trước lần sắp lại đầu tiên: `data/calls.sqlite3.truoc-rust.bak` (3,48 GB). Xóa khi người dùng xác nhận ổn.

## Mục tiêu theo đợt: bỏ dần tiến trình Python/Node (người dùng hỏi ngày 04/12)
| Sau đợt | Python còn làm | Worker Node |
|---|---|---|
| 1 (hiện tại) | đồng bộ MPT, profile, gateway, CID, AI, rủi ro, cập nhật | còn (Python gọi khi `sync=update/force/auto`), tốn vài GB RAM |
| 2 | AI, rủi ro, cập nhật | **hết**: Rust đồng bộ rồi tự tính |
| 3 | cập nhật | — |
| 4 | **không còn**: gỡ `backend.rs`, exe duy nhất ~15 MB | — |

Ưu tiên của người dùng: đợt 2 trước, vì bỏ được worker Node (tốn RAM nhất, và từng gây lỗi "Analytics worker đã dừng đột ngột").

## Trạng thái git lúc bàn giao
- Đã push toàn bộ ngày 04/12 (gồm bản sửa `--root` tuyệt đối `94a0a69`). Từ nay hỏi người dùng trước mỗi lần push.

## Làm việc trên cloud rồi đồng bộ về máy local
- **Cloud (Linux, không có `data/` và `config/` thật):**
  - Build và test bình thường: `cargo test --workspace`, `replay.mjs` (dùng dữ liệu mẫu tổng hợp, cần `python` có `cryptography` và `node`).
  - Không chạy được `parity.js` (cần DB thật).
  - Không kiểm tra được phần chỉ có trên Windows: Job Object, DPAPI, cửa sổ Edge, trình khởi chạy, đóng gói `.exe` (đợt 4).
    Phần Windows phải để trong `#[cfg(windows)]` và kiểm tra lại trên máy local.
- **Đồng bộ về máy local** (thư mục `C:\X1 Gen7 _ Document\Update Call Data - Copy`):
  `git fetch && git checkout feat/rust-port && git pull`. Sau đó build lại `mpt-dashboard`, chép vào `dist/rust/`,
  chạy `replay.mjs` và `parity.js` trên DB thật trước khi gộp vào `main`.

## Cách kiểm tra (luôn chạy trước khi commit)
| Lệnh | Kiểm tra gì |
|---|---|
| `node rust/app-cases/replay.mjs <mpt-dashboard.exe> 20000` | Dựng dữ liệu mẫu tổng hợp (`make_fixture.py`, không có dữ liệu thật), chạy máy chủ Python và cửa trước Rust trên hai bản chép, so 46 yêu cầu theo ADR-004. Phải 100%. |
| `node rust/analytics-proto/bench/parity.js <thư mục có data/> <analytics-proto.exe> <profile> <from> <to>` | Phần phân tích Rust so với `analytics-worker.js` thật (15 kịch bản). Chạy trên DB thật, chỉ trên máy người dùng. |
| `cargo test --release --workspace`, `cargo clippy --release --workspace` | Test Rust, không cảnh báo. |
| `python -m pytest -q tests`, `node --test tests/core.test.mjs` | Bản Python/JS vẫn đúng. |

- Build: luôn đặt `CARGO_TARGET_DIR` ngoài repo. Khi exe đang chạy thì build vào thư mục target khác.
- Biến môi trường:
  - `MPT_RUST_OFF=report-bundle,report-cube,call-details,billing,data-status,calldata`: các phần này quay về bản Python;
  - `MPT_AUTO_COMPACT=0`: tắt tự sắp lại DB;
  - `ANALYTICS_SNAPSHOTS=0`: tắt bản lưu sẵn;
  - `ANALYTICS_BUNDLE_CACHE=0`: tắt cache bundle;
  - `MPT_PYTHON`: đường dẫn python.

## Đợt 2 — kết nối MPT (việc kế tiếp)
Thứ tự đề xuất; mỗi phần chuyển xong thì bỏ chuyển tiếp cho route của nó và thêm ca vào `replay.mjs`.

**2.0 Mock MPT cho bộ so.** Không được gọi MPT thật khi kiểm tra.
- Viết `rust/app-cases/mock_mpt.mjs`: máy chủ HTTP giả lập trang đăng nhập, `/calldata/filter` (danh sách tài khoản), xuất CSV CDR, `/routing/monitoring`, `/routing/cids/<id>` (xlsx), `/routing/reports`.
- Lấy mẫu HTML/xlsx từ `tests/fixtures/` (`routing_monitoring.html`, `routing_export_6151.xlsx`) và từ các test Python có sẵn: `tests/test_dashboard.py` có nhiều trang giả của MptClient, `tests/test_gateway_map.py`.
- Trong `make_fixture.py`, cho profile mẫu trỏ domain vào mock (`http://127.0.0.1:<port>`). So **trạng thái DB sau đồng bộ** (dump các bảng `call_records`, `sync_partitions`, `call_daily_stats`, `data_revisions`, `ingestion_runs`, bỏ cột thời gian) giữa bản Python và bản Rust.

**2.1 Profile + mã hóa** (`mpt_dashboard_server.py`: `SecretProtector` dòng 70–171, `ProfileStore` dòng 344–482).
- `config/profiles.json` = `{"profiles": [...]}`. Mật khẩu ở trường `passwordEncrypted`, dạng `"portable-gcm:" + base64(nonce 12 byte || ciphertext+tag)`, AES-256-GCM, khóa = base64 32 byte trong `config/secret.key`.
- Blob cũ `dpapi:` / `dpapi-machine:`: chỉ đọc, bằng `CryptUnprotectData`, rồi tự chuyển sang dạng mới. Có migrate mật khẩu dạng chữ thường.
- Ghi file theo kiểu atomic (`_atomic_write_text`).
- File hỏng: báo đúng hai câu lỗi tiếng Việt (xem `_read_raw`), không ghi đè.
- Route: GET/POST/DELETE `/api/profiles`, GET/POST `/api/accounts` (`cached=1` đọc từ profile). POST profile **phải xác thực với MPT trước rồi mới lưu**.
- Crate: `aes-gcm`, `base64`, `getrandom`, `windows-sys` (DPAPI).

**2.2 MptClient** (dòng 639–797, `mpt_connection_error_message` dòng 326).
- Phiên cookie, đăng nhập lại khi gặp trang login, `post_multipart`, `get_accounts` (đọc HTML), `export_csv`.
- Giữ nguyên các câu lỗi tiếng Việt và cách phân loại lỗi trong `error_response` (dòng 986).
- reqwest cần bật tính năng `rustls`, `cookies`, `multipart` (reqwest 0.13 đã đổi tên tính năng TLS).

**2.3 Đồng bộ CDR**: `_sync_calldata` (1710–1841), `export_direction_aware` (1929), `merge_account_exports` (1952), `csv_has_native_direction` / `tag_csv_direction` / `merge_csv_exports` (1863–1928).
- Phía `call_store.py`: `mark_sync_started` / `mark_sync_failed` (452–481), `sync_plan` / `stale_days` / `needs_sync` (535–585), `ingest_csv` (613–759, gồm `normalize_row` và `ALIASES` ở đầu file), `_refresh_daily_stats` (397), tăng `data_revisions`, ghi `ingestion_runs`.
- Khóa đồng bộ theo profile (MPT giữ bộ lọc trong phiên nên phải chạy tuần tự), gộp các yêu cầu force trùng nhau, tiến độ export-progress (gộp với bản đồ tiến độ hiện có trong `app/src/api.rs`).
- Khi xong: report-bundle và calldata.csv với `sync=auto/update/force` chạy bằng Rust. Truyền `refreshFrom` / `refreshTo` vào phần phân tích để vá dataset (đã hỗ trợ trong `dataset::load`).
- **Chú ý:** đồng bộ ghi DB, nên phải giữ khóa đọc của `maintenance::gate` (không ghi trong lúc đang sắp lại DB).

**2.4 Gateway** (`scripts/gateway_map.py`, 559 dòng: đọc xlsx tự viết ở `read_xlsx_rows`, `GatewayMapStore`, `match_routings_to_accounts`, `rebuild_index`).
- Route: GET/POST `/api/gateway-map`, `/api/gateway-cids`, `/api/gateway-sync`, `/api/gateway-automap` (handler ở dòng 1217–1314).
- Bảng: `gateway_mappings`, `gateway_cids`. `built_at` thay đổi sẽ làm đổi `analytics_revision`.
- Crate: `zip` + `quick-xml`, hoặc `calamine`.

**2.5 Sự kiện CID** (`scripts/routing_events.py`, 314 dòng).
- Cache ở `.cache/cid-events/<profile>/<ngày>.json`, `_routings.json`, cửa sổ `WINDOW_DAYS`.
- Route: `/api/cid-events` (có và không có `sync=1`).

**2.6 Phần nhỏ còn lại**: GET/POST `/api/account-names` (`call_store` load/save_account_names), POST `/api/clientlog` (in ra stderr, trả 204).

## Đợt 3 — AI và phân tích rủi ro
**3.1 Cấu hình AI**: `LlmConfigStore` (dòng 484–634).
- Khóa API mã hóa bằng **cùng** `SecretProtector` và `config/secret.key`, lưu ở trường `apiKeyEncrypted`.
- Route: GET/POST `/api/llm-config`, POST `/api/llm-config/test`.

**3.2 Hỏi AI**: `/api/llm-ask` (dòng 1357–1419), `LLM_ASK_MAX_CHARS = 800000`, `scripts/llm_client.py` (`send_for_feature`, `test_provider`, các hàm trình bày markdown).
- Provider: `scripts/llm_providers/` gồm Anthropic, Gemini, DeepSeek, cổng OpenAI-compatible. Gọi thẳng HTTP API, không dùng SDK (ADR-008).
- Kiểm tra bằng mock máy chủ AI trong bộ so; xem `tests/test_llm_providers.py` để biết các ca biên.

**3.3 Phân tích rủi ro**: `/api/risk-analysis` (dòng 1449–1531, có cache 10 phút / 8 mục) và `scripts/risk_engine.py` (464 dòng, dùng pandas/numpy).
- Chuyển theo hành vi, không theo từng lời gọi pandas: rolling counts, quantile, backtest.
- **Hỏi người dùng trước** nếu số thực không thể giống hệt: cần một ADR mới cho phép sai số. ADR-004 hiện yêu cầu giống tuyệt đối.
- Ca kiểm tra: `tests/test_risk_engine.py`.

## Đợt 4 — trình khởi chạy, đóng gói, bỏ Python
**4.1 Trình khởi chạy**: `scripts/mpt_dashboard_app.py`, 274 dòng.
- Mutex chống mở hai lần; tìm Edge/Chrome; mở cửa sổ `--app` với `--user-data-dir data/edge`; kill cửa sổ cũ của cùng profile; phát hiện cửa sổ đóng rồi tắt máy chủ.
- `MPT_DASHBOARD_DEBUG=1` mở `?diag` và DevTools.
- Ứng dụng không có cửa sổ console (`#![windows_subsystem = "windows"]`), và không được làm nháy cửa sổ terminal khi gọi tiến trình con.

**4.2 Tự cập nhật**: `check_update` / `apply_update` (dòng 2062–2128), `build/apply-update.ps1`, `RELEASES_API` (GitHub releases).
- Bản Python đang chạy sẽ tải bản Rust đầu tiên qua chính cơ chế này.
- Gói zip phải chứa `MPT Call Dashboard/MPT Call Dashboard.exe` và `apply-update.ps1` (bản Python kiểm tra hai file này), nên **đặt tên exe Rust là `MPT Call Dashboard.exe`**.

**4.3 Đóng gói**: thay `build/build.ps1` (PyInstaller) và `release.ps1`.
- Gói = exe + `V2_0_Call_Dashboard_MPT.html` + `dashboard-core.js` + `dashboard.css` + `vendor/` + `favicon.ico` + `version.json`.
- Không còn `node.exe` và `_internal/` (bản cũ ~183 MB, bản mới khoảng 15 MB).

**4.4 Bỏ Python ("lift")**:
- Trước đó phải ghi lại đầu ra của `replay.mjs` thành ca kiểm tra cố định có ghim "hôm nay" (thêm biến môi trường kiểu `MPT_TODAY`), để vẫn kiểm tra được khi không còn bản Python tham chiếu.
- Gỡ `backend.rs` (chuyển tiếp) và `MPT_RUST_OFF`.
- Gắn tag `last-python`, dời `scripts/*.py`, `analytics-worker.js`, `dashboard-csv-worker.js`, các test Python và file PyInstaller vào `legacy/` (ADR-009).
- `dashboard-core.js` ở lại vì giao diện vẫn dùng (ADR-002); mọi sửa logic phải sửa cả bản Rust và chạy lại `parity.js`.

## Việc tồn đọng, cải tiến có thể làm
- Thông báo sắp lại DB (`.maintenance-banner`) mới kiểm tra bằng mã. Người dùng đang kiểm tra trên cửa sổ thật.
- Truy vấn lọc theo nhà mạng/chiều gọi phải quét cả profile (~4 s trên 2 triệu dòng, ngang Node). Có thể thêm index biểu thức
  `(profile_id, LOWER(TRIM(telco)), start_stamp)`, cần đo trước khi làm.
- Bản lưu sẵn của profile đã xóa chưa tự dọn (giới hạn 2 GB sẽ đẩy ra dần). Nên dọn khi xóa profile (đợt 2.1).
- Sắp lại DB ở chế độ WAL ghi hai lần: DB thật mất ~10 phút (agent đo được 139 s khi không có WAL). Có thể thử chuyển
  `journal_mode=DELETE` trong lúc sắp lại nếu không còn kết nối nào khác (sau khi bỏ Python).
- Các câu lỗi nội bộ của phần phân tích (khi worker báo lỗi) khác chữ với bản Node. Đây là khác biệt đã biết, không phải lỗi người dùng gặp.

## Lưu ý đã gặp
- Python `http.server` trả HTTP/1.0; `parse_qs` bỏ giá trị rỗng; JSON lỗi lấy câu chữ của Python, nên với JSON hỏng thì chuyển tiếp sang Python.
- `--root` phải đổi sang đường dẫn tuyệt đối trước khi truyền cho Python: worker Node ghép `require(path.join(root, ...))`,
  với root "." thành tên gói và thoát ngay ("Analytics worker đã dừng đột ngột"). Đã sửa ở `main.rs`.
- Tiến trình con phải gắn Job Object, nếu không, khi cửa trước bị kill đột ngột, Python mồ côi sẽ giữ pipe/cổng.
- Lớp khóa bảo trì không được chặn file giao diện, nếu không trang không tải được để hiện tiến độ (đã sửa ở `1f77aaa`).
- Các bẫy khi chuyển logic JS (đã xử lý trong `analytics-proto/src/js.rs`):
  - `toFixed` lấy số lớn hơn khi đúng nửa;
  - thứ tự khóa object (khóa dạng số đứng trước, vd giờ "10".."23");
  - `localeCompare` = ICU en-US;
  - `sum()` số thực của Rust bắt đầu từ -0.0;
  - V8 cộng dồn ngày 30/02 sang tháng sau.
- CSV xuất ra phải giống từng byte với `csv.writer` của Python: đặt ngoặc khi có `,` `"` `\n` `\r`; số thực in theo `repr` (xem `app/src/store.rs`).

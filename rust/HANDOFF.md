# Bàn giao — chuyển ứng dụng sang Rust

Bắt đầu phiên mới:
1. Nạp skill `rust-anything`. Quy trình viết lại toàn ứng dụng nằm ở `C:\Users\tuand\.claude\skills\rust-anything\whole-app.md`.
2. Đọc [MAP.md](MAP.md) (trạng thái từng phần), [DECISIONS.md](DECISIONS.md) (ADR-001…019, không được làm trái) và [GLOSSARY.md](GLOSSARY.md).
3. Nhận một phần trong MAP.md (ghi `claimed by <phiên> <ngày>`), làm xong thì đổi thành `done` kèm kết quả kiểm tra.
4. Dừng báo cáo người dùng sau mỗi đợt (ADR-007). Được duyệt thì gộp `feat/rust-port` vào `main` (ADR-014).
5. Người dùng muốn trả lời từng câu hỏi qua hộp chọn (AskUserQuestion), không thích đọc một khối chữ dài.

## Trạng thái (04/12/2026, cuối ngày)
- **Đợt 1, 2, 3 xong**, đã gộp vào `main`. **Việc kế tiếp: đợt 4** (mục "Đợt 4" bên dưới), làm trên `feat/rust-port`.
- Đợt 3 người dùng đồng ý gộp nhưng **chưa thử với AI thật** (Kiểm tra kết nối, hỏi AI, phân tích rủi ro): nhắc người dùng thử khi có dịp.
- Workspace `rust/`:
  - `analytics-proto`: thư viện `analytics` (cube/bundle/detail/billing, bản lưu sẵn, cache bundle) và chương trình stdin/stdout cùng tên.
  - `app`: chương trình `mpt-dashboard`, là cửa trước axum.
- Cửa trước trả lời tại chỗ:
  - file giao diện;
  - report-bundle và calldata.csv **mọi chế độ sync** (none/auto/update/force): Rust tự tải MPT, ghi DB, tính;
  - report-cube, call-details, billing-report, billing-detail, data-status, export-progress, db-compact, maintenance;
  - đợt 2 (`app/src/mpt_api.rs`): profiles (GET/POST/DELETE), accounts (GET/POST), account-names, clientlog, cid-events,
    gateway-map (GET/POST), gateway-cids, gateway-sync, gateway-automap;
  - đợt 3 (`app/src/ai_api.rs`): llm-config (GET/POST), llm-config/test, llm-ask, risk-analysis.
- **Python chỉ còn**: update-check, update-apply, và JSON hỏng/kiểu lạ (để giữ đúng câu lỗi của Python). Worker Node không còn chạy.
  Python vẫn tự chuyển đổi mật khẩu cũ lúc khởi động.
- Công tắc: `MPT_RUST_OFF=mpt` đưa toàn bộ phần đợt 2 (kể cả bundle/csv có đồng bộ) về Python; `MPT_RUST_OFF=ai` đưa phần đợt 3 về Python.
- Bản chạy thử: `dist/rust/mpt-dashboard.exe --root . --port 8787` (thư mục `dist/` bị git bỏ qua). Log ở `logs/rust-front-door.log`.
  Cần `python` trong PATH, hoặc đặt `MPT_PYTHON`. `dist/rust/` đang là bản build đợt 3.
  Phiên Claude chạy bản thử ở chế độ nền bị giới hạn 2 giờ, hết giờ thì tiến trình tự tắt (không phải lỗi ứng dụng).
- Bản sao lưu DB trước lần sắp lại đầu tiên: `data/calls.sqlite3.truoc-rust.bak` (3,48 GB). Xóa khi người dùng xác nhận ổn.

## Mục tiêu theo đợt: bỏ dần tiến trình Python/Node (người dùng hỏi ngày 04/12)
| Sau đợt | Python còn làm | Worker Node |
|---|---|---|
| 1 | đồng bộ MPT, profile, gateway, CID, AI, rủi ro, cập nhật | còn (Python gọi khi `sync=update/force/auto`), tốn vài GB RAM |
| 2 | AI, rủi ro, cập nhật | **hết**: Rust đồng bộ rồi tự tính |
| 3 (hiện tại) | cập nhật | — |
| 4 | **không còn**: gỡ `backend.rs`, exe duy nhất ~15 MB | — |

Ưu tiên của người dùng: đợt 2 trước, vì bỏ được worker Node (tốn RAM nhất, và từng gây lỗi "Analytics worker đã dừng đột ngột").

## Trạng thái git lúc bàn giao
- Đợt 1 đã push. Đợt 2 và 3 đã gộp vào `main` trên máy local, **chưa push** (`main` và `feat/rust-port` đều đi trước `origin`).
  Hỏi người dùng trước mỗi lần push.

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
| `node rust/app-cases/replay.mjs <mpt-dashboard.exe> 20000` | Dựng dữ liệu mẫu tổng hợp (`make_fixture.py`, không có dữ liệu thật), chạy máy chủ Python, cửa trước Rust và MPT giả lập (`mock_mpt.mjs`), so 87 ca theo ADR-004 rồi so trạng thái DB/cache (`dump_state.py`). Phải 100%. |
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

## Đợt 2 — kết nối MPT (xong, chờ duyệt)
- Bộ so: `app-cases/mock_mpt.mjs` (MPT giả lập: đăng nhập, tài khoản, xuất CSV có/không cột chiều gọi, monitoring,
  exportCid .xlsx, routing reports), `make_fixture.py` thêm 3 profile trỏ vào mock, `dump_state.py` so trạng thái DB + cache
  sau mọi ca. `replay.mjs` 87/87 (41 ca mới), 20 000 dòng. `REPLAY_DUMP=<thư mục>` ghi thân hai bên của ca lệch.
- Sửa kèm: bundle cache đọc lại số thực lệch 1 ulp (ADR-017); `call_store.query_csv` của Python khóa cache theo revision
  (Rust ghi DB mà Python không biết; risk-analysis vẫn ở Python).
- Khác biệt còn lại so với Python (đã biết, chưa có ca):
  - `profiles.json` hỏng: Python không trả lời (lỗi trong handler); Rust trả 502 kèm câu lỗi.
  - Gateway: lỗi mạng giữa chừng một routing ghi chữ `str(exc)` gần giống urllib, không giống từng chữ; zip hỏng khác chữ.
  - Các shortcut có ghi `shortcut:` trong mã: chữ số Unicode trong giờ/routing_id, số nguyên > 2^63 trong chữ ký UUID.
  - Python (risk-analysis) và Rust có thể đồng bộ cùng profile cùng lúc (hai khóa khác tiến trình). Hiếm; hết khi đợt 3 xong.
- Chưa kiểm tra với MPT thật: người dùng thử trên cửa sổ thật (thêm kết nối, Cập nhật báo cáo, Đồng bộ Gateway, sự kiện CID).
  `parity.js` không cần chạy lại (phân tích không đổi ngoài ADR-017).

## Đợt 3 — AI và phân tích rủi ro (xong, đã gộp vào main)
- `llm.rs`: cấu hình (cùng `config/secret.key`), 4 provider gọi thẳng HTTP; Claude/Gemini đọc `ANTHROPIC_BASE_URL` /
  `GOOGLE_GEMINI_BASE_URL` như SDK; lỗi theo ADR-019. `prompts.rs` sinh bằng `python rust/app-cases/gen_prompts.py`
  (sửa prompt thì sửa `llm_client.py` rồi sinh lại).
- `risk.rs`: đọc CSV như pandas 3 (suy kiểu cột: một CID rỗng làm cả cột thành số thực "912.0"; NaN giữ nguyên sau
  astype(str)), hai kiểu làm tròn (round Python cho số Python, round numpy cho np.float64), percentile theo `_lerp` của
  numpy, `0` nguyên khi mẫu số bằng 0 (backtest). Cuộc gọi cùng CID cùng giây: thứ tự cố định (ADR-018).
- Bộ so: `mock_ai.mjs` (trả lời có mã băm prompt: lệch một ký tự prompt là lệch kết quả), 24 ca mới trong `replay.mjs`
  (111/111), `risk_diff.py <exe> [số bộ] [hạt giống]` so phân tích rủi ro trên dữ liệu ngẫu nhiên qua `mpt-dashboard --risk-json`.
- Khác biệt đã biết: câu lỗi Claude/Gemini (ADR-019); đọc cấu hình AI lỗi lúc phân tích rủi ro thì Rust coi như chưa cấu
  hình (Python không trả lời); giờ trong CSV/sự kiện chỉ nhận dạng `YYYY-MM-DD HH:MM:SS` (pandas tự đoán thêm dạng khác).
- Chưa thử với AI thật: người dùng thử "Kiểm tra kết nối", hỏi AI, phân tích rủi ro trên cửa sổ thật.

## Đợt 4 — trình khởi chạy, đóng gói, bỏ Python (VIỆC KẾ TIẾP)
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
- serde_json phải bật `float_roundtrip` (ADR-017), nếu không số đọc lại từ JSON có thể lệch 1 ulp.
- CSV của MPT phải đọc bằng `app/src/pycsv.rs` (giống module csv của Python: `"b"c` -> `bc`, `
` lẻ là lỗi), không dùng crate csv.
- CSV xuất ra phải giống từng byte với `csv.writer` của Python: đặt ngoặc khi có `,` `"` `\n` `\r`; số thực in theo `repr` (xem `app/src/store.rs`).

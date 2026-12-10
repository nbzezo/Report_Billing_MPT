# Bàn giao — chuyển ứng dụng sang Rust

Bắt đầu phiên mới:
1. Nạp skill `rust-anything`. Quy trình viết lại toàn ứng dụng nằm ở `C:\Users\tuand\.claude\skills\rust-anything\whole-app.md`.
2. Đọc [MAP.md](MAP.md) (trạng thái từng phần), [DECISIONS.md](DECISIONS.md) (ADR-001…023, không được làm trái) và [GLOSSARY.md](GLOSSARY.md).
3. Nhận một phần trong MAP.md (ghi `claimed by <phiên> <ngày>`), làm xong thì đổi thành `done` kèm kết quả kiểm tra.
4. Dừng báo cáo người dùng sau mỗi đợt (ADR-007). Được duyệt thì gộp `feat/rust-port` vào `main` (ADR-014).
5. Người dùng muốn trả lời từng câu hỏi qua hộp chọn (AskUserQuestion), không thích đọc một khối chữ dài.

## Trạng thái (04/12/2026, tối)
- **Đợt 1, 2, 3 xong**, đã gộp vào `main`. **Đợt 4: xong 4.1–4.3 và bộ ca cố định**, đã lên `main` và push (04/12).
  **4.0 Phân tích theo lần gọi xong** trên nhánh `feat/attempt-analysis`, đã gộp vào `main` và push (04/12).
  **4.4 Bỏ Python xong**, đã gộp vào `main` và push cùng tag `last-python` (04/12, ADR-023): không còn đường chạy Python, mã cũ ở `legacy/`,
  tag `last-python`. **Chuyển sang Rust đã xong.** Việc còn lại: thử AI thật (đợt 3), phát hành 2.0.0.
- Đợt 3 người dùng đồng ý gộp nhưng **chưa thử với AI thật** (Kiểm tra kết nối, hỏi AI, phân tích rủi ro): nhắc người dùng thử khi có dịp.
- Workspace `rust/`:
  - `analytics-proto`: thư viện `analytics` (cube/bundle/detail/billing, bản lưu sẵn, cache bundle, `clock`) và chương trình stdin/stdout cùng tên.
  - `app`: chương trình `mpt-dashboard` = cả ứng dụng. Không có `--port` (bấm đúp `MPT Call Dashboard.exe`):
    chế độ ứng dụng (`launcher.rs`, ADR-021). Có `--port`: chỉ máy chủ.
- **Rust tự trả lời mọi yêu cầu** (ADR-020), kể cả update-check/apply (`update.rs`). Từ 4.4 không còn máy chủ
  Python chạy nền (`backend.rs`, `--python`, MPT_RUST_OFF đã gỡ).
- Gói thử: `.\build\build.ps1` -> `dist\MPT Call Dashboard\` (18 MB, không Python/Node). Thư mục `dist/` bị git bỏ qua.
  Phiên Claude chạy bản thử ở chế độ nền bị giới hạn 2 giờ, hết giờ thì tiến trình tự tắt (không phải lỗi ứng dụng).
- Exe là ứng dụng cửa sổ (`windows_subsystem`): chạy từ terminal thì không in gì ra màn hình.

## Mục tiêu theo đợt: bỏ dần tiến trình Python/Node (người dùng hỏi ngày 04/12)
| Sau đợt | Python còn làm | Worker Node |
|---|---|---|
| 1 | đồng bộ MPT, profile, gateway, CID, AI, rủi ro, cập nhật | còn (Python gọi khi `sync=update/force/auto`), tốn vài GB RAM |
| 2 | AI, rủi ro, cập nhật | **hết**: Rust đồng bộ rồi tự tính |
| 3 | cập nhật | — |
| 4.1–4.3 | không còn trong gói; chỉ chạy khi có `--python` (MPT_RUST_OFF) | — |
| 4.4 (hiện tại) | **không còn**: gỡ `backend.rs`, exe duy nhất 13,8 MB; mã cũ ở `legacy/` | — |

Ưu tiên của người dùng: đợt 2 trước, vì bỏ được worker Node (tốn RAM nhất, và từng gây lỗi "Analytics worker đã dừng đột ngột").

## Trạng thái git lúc bàn giao
- Đợt 1-3 và 4.1–4.3 đã lên `main` và đã push (04/12). `feat/rust-port` được đưa ngang `main` (chỉ trên máy).
  4.0 đã lên `main` và push. 4.4 đã lên `main` và push, tag `last-python` đã push. Hỏi người dùng trước mỗi lần push.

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
| `node rust/app-cases/replay.mjs <mpt-dashboard.exe> 20000` | Dựng dữ liệu mẫu tổng hợp (`make_fixture.py`, không có dữ liệu thật), chạy máy chủ Python (lấy từ `legacy/`), bản Rust (không có Python) và MPT/AI giả lập, so 119 ca theo ADR-004 rồi so trạng thái DB/cache (`dump_state.py`). Phải 100%. |
| `REPLAY_GOLDEN=rust/app-cases/golden-20000.json.gz node rust/app-cases/replay.mjs <exe>` | Chỉ chạy bản Rust, so với bộ ca cố định (ADR-022). Dùng sau khi bỏ Python. `REPLAY_RECORD=<file>` ghi lại bộ ca (khi mọi ca khớp Python). |
| `node rust/analytics-proto/bench/parity.js <thư mục có data/> <analytics-proto.exe> <profile> <from> <to>` | Phần phân tích Rust so với `legacy/analytics-worker.js` thật (15 kịch bản). Chạy trên DB thật, chỉ trên máy người dùng. |
| `cargo test --release --workspace`, `cargo clippy --release --workspace` | Test Rust, không cảnh báo. |
| `python -m pytest -q tests`, `node --test tests/core.test.mjs` | Giao diện (`tests/test_frontend.py`) và `dashboard-core.js` vẫn đúng. |

- Build: luôn đặt `CARGO_TARGET_DIR` ngoài repo. Khi exe đang chạy thì build vào thư mục target khác.
- Biến môi trường:
  - `MPT_AUTO_COMPACT=0`: tắt tự sắp lại DB;
  - `ANALYTICS_SNAPSHOTS=0`: tắt bản lưu sẵn;
  - `ANALYTICS_BUNDLE_CACHE=0`: tắt cache bundle;
  - `ANALYTICS_DATASETS`, `ANALYTICS_DATASET_ROWS`: số dataset và tổng số dòng giữ trong RAM (mặc định `--serve` 3 / 6 triệu, ứng dụng 1; ADR-025);
  - `MPT_PYTHON`: đường dẫn python cho bộ so `replay.mjs`.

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
  `GOOGLE_GEMINI_BASE_URL` như SDK; lỗi theo ADR-019. `prompts.rs` sinh một lần từ `llm_client.py`;
  từ 4.4 sửa trực tiếp `prompts.rs` (`gen_prompts.py` ở `legacy/rust-app-cases/`).
- `risk.rs`: đọc CSV như pandas 3 (suy kiểu cột: một CID rỗng làm cả cột thành số thực "912.0"; NaN giữ nguyên sau
  astype(str)), hai kiểu làm tròn (round Python cho số Python, round numpy cho np.float64), percentile theo `_lerp` của
  numpy, `0` nguyên khi mẫu số bằng 0 (backtest). Cuộc gọi cùng CID cùng giây: thứ tự cố định (ADR-018).
- Bộ so: `mock_ai.mjs` (trả lời có mã băm prompt: lệch một ký tự prompt là lệch kết quả), 24 ca mới trong `replay.mjs`
  (111/111), `risk_diff.py <exe> [số bộ] [hạt giống]` so phân tích rủi ro trên dữ liệu ngẫu nhiên qua `mpt-dashboard --risk-json`.
- Khác biệt đã biết: câu lỗi Claude/Gemini (ADR-019); đọc cấu hình AI lỗi lúc phân tích rủi ro thì Rust coi như chưa cấu
  hình (Python không trả lời); giờ trong CSV/sự kiện chỉ nhận dạng `YYYY-MM-DD HH:MM:SS` (pandas tự đoán thêm dạng khác).
- Chưa thử với AI thật: người dùng thử "Kiểm tra kết nối", hỏi AI, phân tích rủi ro trên cửa sổ thật.

## Đợt 4 — trình khởi chạy, đóng gói, bỏ Python
Người dùng chọn (04/12): câu lỗi riêng cho đầu vào sai (ADR-020); `apply-update.ps1` xóa file bản Python sau khi chép
thành công; phiên bản 2.0.0; **dừng trước 4.4** để người dùng thử exe thật.

**Xong (4.1–4.3):**
- `launcher.rs` (ADR-021): mutex cùng tên bản Python, tìm Edge/Chrome, `--app` + `--user-data-dir data\edge`, Job Object
  "đóng là kill" (biết cửa sổ đóng khi job hết tiến trình). `MPT_DASHBOARD_DEBUG=1` mở DevTools (bản Python cũng chỉ làm vậy,
  không có `?diag`). Hộp thoại lỗi bằng MessageBoxW.
- `update.rs`: update-check (GitHub, cache 6 giờ), update-apply (chỉ chế độ ứng dụng; tải zip + .sha256, kiểm, giải nén,
  chạy `apply-update.ps1` của gói mới, thoát sau 1 giây).
- `build/build.ps1` (cargo, exe đổi tên `MPT Call Dashboard.exe`, icon qua `app/build.rs` + embed-resource),
  `build/apply-update.ps1` (đóng Edge của hồ sơ, chép, xóa `_internal`/`node.exe`/`analytics-worker.js` khi thành công).
  `release.ps1` không đổi. `version.json` = 2.0.0.
- Đã thử trên máy: gói chạy được, lần hai không mở thêm, đóng cửa sổ thì exe thoát, kill exe thì Edge đóng; update-check
  gọi GitHub thật; mô phỏng cập nhật thư mục bản Python sang bản Rust bằng `apply-update.ps1`.
- **Chưa thử:** tải gói thật từ GitHub (chưa có bản phát hành 2.0.0), máy không có Edge, máy khác.

**4.0 Phân tích theo lần gọi** (tính năng mới, người dùng duyệt 04/12): kế hoạch chi tiết ở [PLAN-attempt-analysis.md](PLAN-attempt-analysis.md).
- Miền cube mới `attemptStats` (bản JS + bản Rust phải khớp), 3 thẻ mới ở tab Vận hành, đường "% gọi lại" trên biểu đồ ASR,
  cột SIP/Ý nghĩa cho bảng lý do Fail.
- **Phải xong trước 4.4**: cần `analytics-worker.js` và máy chủ Python làm tham chiếu cho `parity.js`/`replay.mjs`.
- Cube đổi nên bộ ca cố định phải **ghi lại** (`REPLAY_RECORD=rust/app-cases/golden-20000.json.gz`, khi mọi ca khớp Python),
  rồi chạy `REPLAY_GOLDEN` 120/120 trước khi sang 4.4.
- Ba câu hỏi mở cuối PLAN: hỏi người dùng (hộp chọn) trước khi làm phần liên quan.

**4.0 đã làm (04/12, nhánh `feat/attempt-analysis`, mỗi bước PLAN một commit):**
- Người dùng chọn (số đo DB thật trong PLAN): lần gọi **đánh số lại mỗi ngày** (khác PLAN gốc), gộp 5+, "gọi lại số không tồn
  tại" chỉ tính **cùng ngày**, RECOVERY_ON_TIMER_EXPIRE **giữ `Fail`** (đổi sau, việc riêng có ADR).
- `computeAttemptStats` (JS) và `cube/attempt.rs` (Rust), chỉ tính khi có section `time`. `stamp_cmp` tách khỏi
  `callback_stats` để dùng chung. Bản Rust có đường nhanh: dòng đã theo thứ tự giờ (ADR-010) thì đếm một lượt, còn lại gom +
  sắp như JS; test so hai đường. Đo 2,04 triệu dòng: 0,19–0,24 s (`callbackStats` 0,32–0,36 s); trước đường nhanh 0,84–1,63 s.
- Giao diện tab Vận hành: `chart_attempt_outcome`, `panel_wasted_retry`, `table_caller_first_attempt` (nhóm "hành vi gọi lại",
  không thuộc xem nhanh); đường "% gọi lại" trục phải trên biểu đồ ASR (lấy từ cube, không từ mẫu 5.000 dòng).
  Bảng số liệu dưới biểu đồ ASR là bảng tự sinh từ các đường vẽ nên "% gọi lại" thành series riêng, không thành cột.
- Bảng lý do Fail và bảng nguyên nhân theo nhà mạng có cột SIP + Ý nghĩa (`HANGUP_CAUSE_INFO`). SIP lấy đúng cột SIP của
  "Hangup Cause Code Table" FreeSWITCH (chiều FreeSWITCH gửi đi; vd RECOVERY_ON_TIMER_EXPIRE = 504, không phải 408); để trống
  khi bảng ghi "480*" hoặc không có mã. Cột `status_code` của DB thật luôn rỗng nên không đối chiếu được mã nhà mạng trả.
- AI: `attemptStats` vào ngữ cảnh tab `time` (bỏ `byHour`, `byDay` 50 ngày cuối, `byCaller` top 20, CID bị che như định danh khác).
- `BUNDLE_CACHE_VERSION` = 3 trong `analytics-worker.js`.
- Đã xem trên trình duyệt (dữ liệu mẫu tổng hợp, bản Rust): 3 thẻ có số liệu, đường "% gọi lại" theo ngày và theo giờ,
  cột SIP/Ý nghĩa, không lỗi console. **Chưa xem trên cửa sổ thật với DB thật.**
- Nhãn phạm vi chung của thẻ ("… · 5.000 cuộc gọi") vẫn ghi số dòng mẫu dù 3 thẻ mới tính trên cả dữ liệu (giống các thẻ
  dùng cube khác, chưa sửa).

**Người dùng thử** (trước 4.4): chạy `dist\MPT Call Dashboard\MPT Call Dashboard.exe` với `config/`, `data/` thật chép vào
cạnh exe (hoặc phát hành 2.0.0 rồi cập nhật từ bản 1.0.1). Lần đầu bản Rust tự sắp lại DB (ADR-013, ~10 phút DB thật).

**4.4 Bỏ Python đã làm (04/12, nhánh `feat/lift-python`, ADR-023).** Người dùng đã thử gói 2.0.0 và chọn giữ
`dashboard-csv-worker.js`. Kết quả: node test 111/111, test giao diện 117/117, cargo test/clippy/fmt sạch; replay 120/120 so với Python (lấy từ legacy/); ghi lại golden-20000.json.gz, REPLAY_GOLDEN 120/120; risk_diff 100/100; parity.js DB thật 15/15. Gói `build.ps1`: exe 13,75 MB + file giao diện.
Kế hoạch đã làm (giữ để tra):
- Gỡ `backend.rs`, `MPT_RUST_OFF`, `--python`, `Config.python` và các nhánh `s.off` trong `api.rs`/`main.rs`.
- Gắn tag `last-python` (trên commit trước khi dời), dời `scripts/*.py`, `analytics-worker.js`, `Run Dashboard.*`,
  `scripts/run-app.ps1`, test Python, `build/mpt_dashboard.spec`, `build/requirements-build.txt`, `requirements.txt` vào `legacy/` (ADR-009).
- `make_fixture.py`/`dump_state.py` còn dùng Python làm công cụ test: sửa `sys.path` sang `legacy/scripts`.
  Sau đó bộ so chính là `REPLAY_GOLDEN=...`; `replay.mjs` chế độ so Python chỉ chạy được khi checkout tag `last-python`.
- `dashboard-core.js` ở lại vì giao diện vẫn dùng (ADR-002); `dashboard-csv-worker.js` giao diện vẫn gọi (câu hỏi mở trong MAP.md).
- Cập nhật `build/README.md` (bỏ phần PyInstaller còn sót nếu có), `tests/test_dashboard.py` các test còn đọc file giao diện thì giữ.

## Việc tồn đọng, cải tiến có thể làm
- Thông báo sắp lại DB (`.maintenance-banner`) mới kiểm tra bằng mã. Người dùng đang kiểm tra trên cửa sổ thật.
- Các câu lỗi nội bộ của phần phân tích (khi worker báo lỗi) khác chữ với bản Node. Đây là khác biệt đã biết, không phải lỗi người dùng gặp.

Đã xử lý ngày 04/12 (đo trên bản sao DB thật, 2,04 triệu dòng một profile, SQLite 3.45):
- **Sắp lại DB không qua WAL**: `store.compact` chuyển `journal_mode=DELETE` trong lúc sắp lại (mọi kết nối khác đều
  đóng vì khóa bảo trì; còn kết nối khác thì SQLite giữ WAL), xong đặt lại WAL. Đo: WAL 317 s (chép 140, index 93,
  vacuum 84) -> DELETE 249 s (chép 159, index 46, vacuum 44). DB kết quả như nhau (2,46 GB).
- **Bản lưu sẵn của profile đã xóa**: xóa profile thì xóa bản lưu sẵn đã có từ đợt 2; thêm dọn lúc khởi động các file
  `data/snapshots/*.snap` của profile không còn trong `profiles.json` (`snapshot::retain`).
- **Index lọc nhà mạng: không thêm.** Truy vấn đã dùng `idx_calls_profile_time` (quét khoảng ngày, không quét cả profile).
  60 ngày: lọc nhà mạng lớn 2,25 s -> 1,76 s, nhỏ 2,0 s -> 0,8–1,07 s (không lọc: 1,64 s); 1 ngày: 0,07 s -> 0,04 s.
  Cái giá: DB +340 MB (2,46 -> 2,80 GB), mỗi lần ghi chậm thêm, ngược ADR-010 (đã bỏ index telco cũ). Lọc theo chiều gọi
  cùng dạng (`LOWER(TRIM(direction)) IN (...)`). Làm lại nếu người dùng thấy lọc 60 ngày chậm.

## Lưu ý đã gặp
- Python `http.server` trả HTTP/1.0; `parse_qs` bỏ giá trị rỗng. JSON hỏng: trước đây chuyển tiếp sang Python để giữ chữ lỗi,
  nay Rust trả câu lỗi riêng cùng mã HTTP (ADR-020).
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

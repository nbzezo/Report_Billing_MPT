# Quyết định chuyển ứng dụng sang Rust (ADR)

Nguồn sự thật cho toàn bộ đợt chuyển đổi. Không đánh số lại; quyết định đổi thì thêm ADR mới thay thế.

## ADR-001: Chuyển toàn bộ ứng dụng sang Rust, mã cũ chỉ để tham khảo
Status: accepted (2026-12-04)
Context: Ứng dụng gồm máy chủ Python (~4.500 dòng), worker phân tích Node, giao diện HTML/JS chạy trong cửa sổ Edge, đóng gói bằng PyInstaller + node.exe (~183 MB). Worker Node chạm trần 4 GB RAM với 2 triệu dòng.
Decision: Mọi phần chạy phía máy (máy chủ HTTP, lưu trữ, kết nối MPT, AI, phân tích rủi ro, trình khởi chạy, tự cập nhật, đóng gói) viết lại bằng Rust thành một file exe.
Consequences: Bản phát hành không cần Python/Node. Mã Python/Node giữ làm tham khảo tới khi chuyển xong (ADR-009).

## ADR-002: Giữ giao diện HTML/JS + Plotly
Status: accepted (2026-12-04)
Context: Giao diện 12.900 dòng HTML/JS; chỗ chậm nằm ở phía máy chủ, không phải trình duyệt.
Decision: Rust phục vụ nguyên các file giao diện và cung cấp API; giao diện vẫn mở trong cửa sổ Edge `--app`.
Consequences: `dashboard-core.js` vẫn tồn tại cho phần tính dự phòng trong trình duyệt, nên logic tính toán có hai bản (JS và Rust) — bộ so `rust/analytics-proto/bench/parity.js` giữ hai bên khớp nhau.

## ADR-003: Phạm vi — mọi tính năng người dùng thấy, bỏ script phụ
Status: accepted (2026-12-04)
Decision: Chuyển mọi API và tính năng. Bỏ `scripts/benchmark_queries.py`, `scripts/optimize_store.py`, `scripts/run-worktree.py` và đường tính dự phòng trong trình duyệt `dashboard-csv-worker.js`.
Consequences: Các script bỏ đi chỉ nằm trong `legacy/` sau khi chuyển xong.

## ADR-004: Tiêu chuẩn "giống bản cũ"
Status: accepted (2026-12-04)
Decision: Kết quả JSON so sau khi giải mã (bỏ qua khoảng trắng và thứ tự khóa object, nhưng thứ tự phần tử mảng phải giống); file CSV xuất ra giống từng byte; câu báo lỗi tiếng Việt giữ nguyên chữ; mã trạng thái HTTP giống.
Consequences: Số thực so đúng tuyệt đối (không dùng sai số cho phép).

## ADR-005: Tương thích dữ liệu — giữ nguyên hết
Status: accepted (2026-12-04)
Decision: Giữ `config/` (profile, `secret.key`, cấu hình AI), `data/calls.sqlite3` (schema hiện tại, chỉ được thêm), cổng 8787, mọi đường dẫn API, định dạng gói cập nhật. Chép thư mục là chạy.
Consequences: Bản Rust đầu tiên giao được qua cơ chế tự cập nhật của bản Python. Mật khẩu mã hóa (AES-256-GCM, keyfile) phải đọc được bằng crate Rust.

## ADR-006: Chuyển dần qua cửa trước Rust
Status: accepted (2026-12-04)
Decision: Máy chủ Rust nhận mọi yêu cầu; API nào chưa chuyển thì chuyển tiếp sang máy chủ Python chạy nền trên cổng riêng. Mỗi API chuyển xong phải khớp 100% các ca đã ghi. Chỉ bỏ Python khi mọi ca khớp.
Consequences: Trong lúc chuyển, bản phát hành vẫn cần Python. Mỗi API có công tắc quay về bản Python.

## ADR-007: Bốn điểm dừng
Status: accepted (2026-12-04)
Decision: Dừng báo cáo và chờ duyệt sau mỗi đợt: (1) cửa trước + lưu trữ SQLite + nối worker phân tích, (2) kết nối MPT + gateway + sự kiện CID, (3) AI + phân tích rủi ro, (4) trình khởi chạy + đóng gói + tự cập nhật + dời mã cũ.

## ADR-008: AI gọi thẳng HTTP API
Status: accepted (2026-12-04)
Decision: Không dùng SDK; gọi API của Anthropic, Gemini, DeepSeek và cổng OpenAI-compatible bằng HTTP như hai provider hiện đã làm.

## ADR-009: Mã cũ dời vào `legacy/`
Status: accepted (2026-12-04)
Decision: Khi chuyển xong: gắn tag git `last-python`, dời mã Python/Node vào `legacy/` để tham khảo; không đóng gói, không chạy.

## ADR-010: Sắp lại bảng SQLite (cách A)
Status: accepted (2026-12-04)
Context: Chỉ 16% trang của `call_records` nằm liền nhau; nạp 2 triệu dòng khi cache nguội mất 15,9 s. Index `idx_calls_profile_telco_time` (257 MB) không truy vấn nào dùng. Thứ tự các dòng trùng `start_stamp` phụ thuộc index planner chọn. Số đo: báo cáo nghiên cứu đĩa ngày 04/12/2026.
Decision: Lớp lưu trữ Rust có thao tác compact: dựng lại bảng theo `(profile_id, start_stamp, rowid)`, tạo lại index (trừ index telco), `VACUUM`. Mọi truy vấn nạp dùng `ORDER BY start_stamp, rowid`.
Consequences: Nạp khi cache nguội ~5 s; DB 3,48 → 2,41 GB. Compact chặn ghi ~2,5 phút, cần ~2,5 GB trống tạm.

## ADR-011: Lưu sẵn dữ liệu theo cột (cách B)
Status: accepted (2026-12-04)
Decision: Phần phân tích ghi bản dữ liệu theo cột của từng profile vào `data/snapshots/`, khóa theo (profile_id, `data_revisions.revision`, phiên bản định dạng), có checksum; tổng tối đa 2 GB, vượt thì xóa bản dùng lâu nhất; tự xóa bản của profile đã xóa. File hỏng hoặc khác phiên bản thì bỏ qua và nạp từ SQLite.
Consequences: Mở báo cáo khi dữ liệu không đổi ~0,3–0,6 s.

## ADR-012: Phân tích chạy chung tiến trình
Status: accepted (2026-12-04)
Decision: `rust/analytics-proto` thành thư viện gọi trực tiếp từ máy chủ Rust (giữ nguyên các lệnh cube/bundle/detail/billing/billingDetail/invalidate làm API nội bộ). Giải phóng RAM bằng cách bỏ dataset khi không dùng.
Consequences: Một file exe; không còn chuyển JSON giữa hai tiến trình.

## ADR-013: Dọn DB tự động, có thông báo
Status: accepted (2026-12-04)
Decision: Lần đầu chạy bản Rust tự sắp lại DB và hiện tiến độ trên giao diện; sau đó tự dọn khi trang trống > 10% hoặc mỗi tuần, vào lúc không đồng bộ. Giữ nút "Thu gọn DB".
Cập nhật 2026-12-06: "lúc không đồng bộ" = không có yêu cầu nào đang chạy và đã rảnh 15 phút (kiểm tra mỗi 5 phút), kể cả lần đầu; không chạy ngay lúc mở app. Đo trên bản sao DB thật 3,4 GB: sắp lại mất 4–11 phút và chặn mọi API. `/api/export-progress` không qua khóa bảo trì.

## ADR-014: Nhánh riêng, gộp sau mỗi đợt
Status: accepted (2026-12-04)
Decision: Làm trên nhánh `feat/rust-port`; sau mỗi đợt được duyệt thì gộp vào `main`. `main` luôn chạy được.

## ADR-015: Nền tảng kỹ thuật
Status: accepted (2026-12-04)
Decision: Windows x64; Rust stable (1.100); máy chủ HTTP axum + tokio; SQLite qua rusqlite (bundled); HTTP ra ngoài qua reqwest (rustls); mã hóa bằng crate `aes-gcm`; Excel qua calamine (đọc) và rust_xlsxwriter (ghi); Windows API qua crate `windows`. Đặt `CARGO_TARGET_DIR` ngoài repo khi build.
Consequences: Các lựa chọn này là mặc định thông dụng; đổi thì ghi ADR mới.

## ADR-016: Đọc .xlsx gateway bằng zip + quick-xml (không dùng calamine)
Status: accepted (2026-12-04)
Context: ADR-015 chọn calamine để đọc Excel. Nhưng `gateway_map.read_xlsx_rows` trả nguyên chữ thô của ô (`<v>` của ô số, kể cả CID dạng số dài), còn calamine đổi ô số thành f64 nên chữ in ra khác (vd "8.4912345678E10").
Decision: Đọc .xlsx như ElementTree của bản Python: crate `zip` (chỉ tính năng deflate, không kéo zstd/C) + `quick-xml` (NsReader, đúng namespace SpreadsheetML), lấy `.text` thô, shared string và inlineStr.
Consequences: Thay thế phần "Excel qua calamine (đọc)" của ADR-015 cho file CID gateway. Câu lỗi khi file zip hỏng khác chữ bản Python (chỉ hiện trong danh sách lỗi từng routing).

## ADR-017: serde_json phải bật `float_roundtrip`
Status: accepted (2026-12-04)
Context: Bộ phân tích đọc lại kết quả bundle đã lưu trên đĩa bằng serde_json. Bộ đọc số thực mặc định của serde_json không luôn làm tròn đúng, nên số đọc lại có thể lệch 1 ulp (vd 0.23076923076923078 thành 0.2307692307692308). Bộ so đợt 2 bắt được khi mở lại báo cáo lần hai.
Decision: Mọi crate trong workspace dùng serde_json với `features = ["preserve_order", "float_roundtrip"]`.
Consequences: Số đọc từ JSON giống hệt số đã ghi (ADR-004).

## ADR-018: Phân tích rủi ro — cuộc gọi cùng giây xếp theo thứ tự cố định
Status: accepted (2026-12-04)
Context: `risk_engine.py` sắp xếp bằng `sort_values` của pandas (quicksort không ổn định, cài đặt phụ thuộc CPU). Kiểm tra trên numpy 2.4: kể cả dữ liệu đã sắp sẵn, các dòng cùng mốc giờ bị đảo thứ tự. Khi một CID có 2+ cuộc cùng giây (khoảng 1,4% nhóm CID-giây trong 7 ngày trên DB thật), chính bản Python không cho kết quả cố định (chủ yếu ở backtest call_fail).
Decision: Bản Rust sắp xếp ổn định (cùng mốc giờ giữ thứ tự đọc từ DB: `ORDER BY start_stamp, rowid`; sự kiện giữ thứ tự cache). Được phép khác Python ở các ca có cuộc gọi/sự kiện cùng CID cùng giây; mọi ca khác phải giống tuyệt đối (ADR-004), kể cả cách làm tròn (round của numpy khác round của Python, phải dùng đúng loại cho từng số).
Consequences: Bộ so dùng dữ liệu không có cuộc gọi cùng CID cùng giây (hoặc các dòng trùng giống hệt nhau).

## ADR-019: Lỗi Claude/Gemini dùng câu tiếng Việt thống nhất
Status: accepted (2026-12-04)
Context: Bản Python gọi Claude/Gemini qua SDK, câu lỗi là chữ tiếng Anh của SDK. Bản Rust gọi thẳng HTTP (ADR-008), không có SDK.
Decision: Lỗi của Claude và Gemini theo cùng mẫu với DeepSeek/Cổng LLM: "{nhãn} trả lỗi HTTP {mã}: {300 ký tự đầu của thân}", "Không kết nối được {nhãn}: {lý do}". Địa chỉ API lấy từ `ANTHROPIC_BASE_URL` / `GOOGLE_GEMINI_BASE_URL` nếu có (giống SDK), mặc định api.anthropic.com / generativelanguage.googleapis.com.
Consequences: Bộ so chỉ so mã trạng thái (không so chữ) ở ca lỗi của Claude/Gemini. Câu lỗi kiểm tra đầu vào (thiếu key/model) vẫn giống hệt.

## ADR-020: Đầu vào sai có câu lỗi riêng của bản Rust; Rust không còn chuyển tiếp sang Python
Status: accepted (2026-12-04)
Context: Tới đợt 3, cửa trước Rust còn chuyển sang Python các yêu cầu có JSON hỏng/không phải object, số nguyên sai (offset/limit), kiểu lạ (account-names), HEAD, phương thức lạ và đường dẫn không có route, để giữ đúng chữ lỗi tiếng Anh của Python (json.loads, int(), AttributeError). Gói phát hành không còn Python.
Decision: Rust tự trả lời mọi yêu cầu. Cùng mã HTTP như Python (mã lỗi của từng handler, 413 khi quá 2 MB); câu lỗi tiếng Việt riêng cho JSON hỏng, JSON không phải object, offset/limit sai, names sai kiểu. Câu lỗi Python vốn đã tiếng Việt (Content-Type, quá 2 MB) giữ nguyên chữ. HEAD = GET bỏ thân (Python trả cả file ngoài danh sách cho phép qua HEAD: bản Rust trả 404). Đường dẫn/phương thức không có route: trang lỗi của http.server (404, 501). Máy chủ Python chỉ chạy khi có `--python`/MPT_PYTHON, cho MPT_RUST_OFF tới khi gỡ ở 4.4.
Consequences: Bộ so chỉ so mã trạng thái và có trường error ở các ca này (`errorShape`).

## ADR-021: Trình khởi chạy trong cùng exe, trình duyệt trong Job Object
Status: accepted (2026-12-04)
Context: `mpt_dashboard_app.py` gọi PowerShell (Get-CimInstance) để biết cửa sổ Edge còn mở (mỗi 8 giây) và để đóng Edge khi thoát. Cửa sổ có thể nháy console khi gọi tiến trình con; Edge còn lại khi ứng dụng bị kill.
Decision: Không có `--port` = chế độ ứng dụng (thư mục gốc = thư mục exe, cổng ngẫu nhiên, mutex cùng tên bản Python, `windows_subsystem = "windows"`). Edge/Chrome chạy trong Job Object "đóng là kill": cửa sổ còn mở khi job còn tiến trình; ứng dụng thoát (kể cả bị kill, kể cả lúc cập nhật) thì Windows đóng Edge. PowerShell chỉ dùng khi hồ sơ `data\edge` đang bị trình duyệt ngoài job giữ (Edge nhận URL rồi tiến trình mới thoát ngay): đóng nó và mở lại một lần. `apply-update.ps1` mới đóng Edge của hồ sơ trước khi mở bản mới (bản Python thoát lúc cập nhật mà không đóng Edge).
Consequences: Không gọi PowerShell trong lúc chạy bình thường.

## ADR-022: Bộ ca cố định ghim giờ bằng MPT_NOW
Status: accepted (2026-12-04)
Context: Sau khi bỏ Python, `replay.mjs` mất bản tham chiếu. Kết quả phụ thuộc ngày giờ (cửa sổ 60 ngày, ngày chưa trọn, cảnh báo hôm nay).
Decision: Mọi chỗ đọc giờ trong Rust đi qua `analytics::clock::now()`; `MPT_NOW=YYYY-MM-DDTHH:MM:SS` đặt giờ lúc khởi động rồi chạy tiếp theo thời gian thật (đóng băng hẳn làm sai logic "đồng bộ cách đây > 0 giây"). `make_fixture.py` ghim giờ cả trong call_store/ProfileStore. `REPLAY_RECORD` ghi kết quả bản Rust (sau chuẩn hóa) khi mọi ca khớp Python; `REPLAY_GOLDEN` chạy riêng bản Rust với cùng MPT_NOW, số dòng, múi giờ. JSON nhỏ lưu nguyên, lớn lưu băm dạng chuẩn; cổng máy chủ giả lập thay bằng chữ cố định.
Consequences: Bộ ca `app-cases/golden-20000.json.gz` ghi trên Windows giờ Việt Nam; chạy nơi khác thì đặt TZ theo bộ ca (Linux). Ghi lại khi đổi hành vi có chủ ý (`replay.mjs` dựng máy chủ Python từ `legacy/`, hoặc sửa tay có duyệt).

## ADR-023: Bỏ Python (4.4): giữ dashboard-csv-worker.js, bộ so lấy Python từ legacy/
Status: accepted (2026-12-04)
Context: ADR-003 định bỏ `dashboard-csv-worker.js`, nhưng giao diện vẫn gọi nó để đọc CSV tải tay và dựng cube ngoài luồng UI. Bộ so (`replay.mjs`, `parity.js`, `make_fixture.py`, `risk_diff.py`) cần mã Python/Node làm tham chiếu. `tests/test_dashboard.py` trộn test máy chủ Python với test giao diện.
Decision: Người dùng chọn giữ `dashboard-csv-worker.js` (vẫn đóng gói); bỏ thì làm việc riêng có sửa giao diện. Gỡ `backend.rs`, `--python`, MPT_PYTHON, MPT_RUST_OFF. Tag `last-python` trên commit cuối còn bố cục cũ; mã Python/Node, test Python, file đóng gói PyInstaller dời vào `legacy/` (ADR-009). Bộ so đọc thẳng từ `legacy/` (replay dựng lại bố cục cũ trong thư mục tạm), không cần checkout tag. Test giao diện tách sang `tests/test_frontend.py`; khẳng định về máy chủ đọc mã Rust thay cho mã Python.
Consequences: Gói phát hành chỉ có exe Rust + file giao diện. Bộ so vẫn cần Python (`legacy/requirements.txt`) và Node. `prompts.rs` thành bản gốc (sửa trực tiếp). `legacy/tests` chỉ chạy được ở tag `last-python`.

## ADR-024: Nạp lại CSV chỉ ghi những giây có dữ liệu khác
Status: accepted (2026-12-06)
Context: `ingest_csv` xoá cả khoảng ngày rồi chèn lại mọi dòng, kể cả khi gần như không đổi. Trên DB thật 3,5 GB, nạp lại 679k dòng mất 220–245 s (xoá 69 s, chèn 119 s) và giữ khóa ghi suốt thời gian đó. Thứ tự đọc là `ORDER BY start_stamp, rowid`, và thứ tự cuộc gọi cùng giây ảnh hưởng phân tích rủi ro (ADR-018).
Decision: Đọc các dòng đang có trong khoảng theo (start_stamp, rowid), so từng giây với dòng mới. Một giây được giữ nguyên (cả rowid) khi các dòng trong phạm vi đang nạp giống hệt dòng mới, cùng thứ tự, và nằm sau mọi dòng ngoài phạm vi. Giây khác thì xoá các dòng trong phạm vi rồi chèn lại như cũ. CSV có uuid trùng thì ghi lại cả khoảng. Kết quả (nội dung + thứ tự đọc) giống hệt cách cũ; test `reingest_writes_only_changed_seconds` so với nạp mới từ đầu.
Consequences: Dòng không đổi giữ `ingested_at` cũ. Vì vậy `updatedAt` của data-status lấy thêm `finished_at` của lần nạp cuối có ghi dòng mà `to_day` còn trong dữ liệu. `call_daily_stats` chỉ tính lại các ngày có dòng bị ghi; `updated_at` của ngày không đổi giữ giá trị cũ, và chỉ data-status đọc cột này (lấy MAX).

## ADR-025: Phân tích tận dụng nhiều nhân CPU; không dùng GPU cho tính toán
Status: accepted (2026-12-10)
Context: Đánh giá phần cứng ([docs/hardware-gpu-evaluation.md](../docs/hardware-gpu-evaluation.md)). Đo trên 1 triệu dòng tổng hợp, 4 vCPU: dựng cube (26 phần) mất 0,55–0,69 s và chạy lần lượt trên một luồng. Nạp dataset mất 2,9 s khi chưa có snapshot, 1,45 s khi có. Worker chỉ giữ 1 dataset sau một khoá chung (ADR-012), nên ở chế độ `--serve` hai người xem hai phạm vi khác nhau phải chờ nhau, và mỗi lần đổi người lại nạp lại dataset (~1,4 s mỗi lần). GPU không hợp: phép tính nhỏ so với chi phí chép dữ liệu sang GPU, cộng số thực song song làm lệch kết quả (trái ADR-004), nhiều logic theo chuỗi/ICU của JS, và máy chạy exe portable thường chỉ có GPU tích hợp.
Decision:
1. `cube::build` chạy mỗi phần trên một luồng (`std::thread::scope`, không thêm thư viện). Thuật toán trong từng phần giữ nguyên tuần tự; kết quả chèn theo đúng thứ tự cũ. `operationalAlerts` chạy sau overview, columnHealth, dailyPrefixStats.
2. `Worker` bỏ khoá chung: danh sách dataset dùng gần nhất trước, mỗi dataset một khoá riêng. Cùng dataset thì lần lượt (dùng chung cache cube/cước), khác dataset thì song song. Giới hạn: `--serve` giữ 3 dataset, tổng tối đa 6 triệu dòng; ứng dụng một người giữ 1 dataset như ADR-012. `ANALYTICS_DATASETS`, `ANALYTICS_DATASET_ROWS` ghi đè cả hai chế độ. Dataset đang dùng luôn được giữ; dataset bị bỏ khi còn yêu cầu đang dùng thì giải phóng khi yêu cầu đó xong.
3. File tạm của snapshot và cache bundle mang số thứ tự riêng mỗi lần ghi, vì nhiều luồng có thể ghi cùng một file cache.
4. Không dùng GPU cho tính toán. GPU chỉ dùng qua AI chạy cục bộ (Ollama/LM Studio…) bằng provider "Cổng LLM" có sẵn, không sửa mã.
Consequences: Kết quả giống từng byte bản trước: 15 kịch bản cube so trực tiếp; 21 thân trả về của `replay.mjs` (bundle, cube, chi tiết) so giữa hai bản. Cube mọi phần 0,55–0,69 s → 0,22–0,35 s. `--serve`, hai phạm vi xen kẽ: ~1,4 s → ~0,1 s mỗi lần; 4 yêu cầu cùng lúc: 5,0 s → 0,3 s. Mỗi cube tạo tối đa ~28 luồng ngắn hạn. `--serve` tốn thêm RAM (~330 MB / 1 triệu dòng, đo trên dữ liệu tổng hợp). Ở chế độ ứng dụng, hai yêu cầu khác dataset đến cùng lúc có thể tạm giữ 2 dataset trong RAM (trước đây xếp hàng).

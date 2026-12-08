# Plan nâng điểm Jev chấm (07/12/2026)

Jev (`jev-1.14.0`, TypeSafe System One) chấm 9 tiêu chí, thang 0–4 quy ra 10. Jev không đọc mã: nó chấm trên
bằng chứng trong `docs/jev/evidence.json`. Muốn điểm tăng thật thì phải sửa sản phẩm rồi cập nhật bằng chứng
cho trung thực. Chạy lại: `python -I docs/jev/jev_score.py` (cần biến môi trường `TYPESAFE_API_KEY`).

## Điểm hiện tại

Sau khi sửa 3 test hỏng (clippy, lỗi tải CSV không hiện, trạng thái rỗng tab CID). Kết quả thô ở `docs/jev/jev_result.json`.

| Nhóm | Tiêu chí | Điểm | Mức Jev chọn | Mục tiêu |
|---|---|---|---|---|
| UI/UX 5,3 | `ux_terminology` | 2,5 | Nhiều card còn thuật ngữ, mã nội bộ | 7,5 |
| | `ux_focus` | 4,3 | Trùng lặp rõ, có thu gọn | 7,5 |
| | `ux_design_system` | 9,8 | Đủ: tài liệu, axe, 2 theme, 3 độ rộng | giữ |
| | `ux_standalone` | 4,4 | Có tiêu đề + ngày; thiếu cách đọc, bộ lọc, CSV | 7,5 |
| Logic 3,7 | `logic_definitions` | 2,5 | Nhiều định nghĩa cạnh tranh | 7,5 |
| | `logic_bugs` | 1,1 | 23 lỗi còn tồn (Jev nghiêng "lỗi nặng ở số chính", độ chắc 0,65) | 7,5 |
| | `logic_verification` | 7,7 | Test rộng, đều đạt | 9 |
| Dữ liệu 4,9 | `data_completeness` | 5,3 | Một số báo cáo dùng mẫu, phần lớn có báo | 7,5 |
| | `data_integrity` | 4,5 | Tổng đúng; vài phép ghép phụ đáng ngờ | 7,5 |

Danh sách 23 lỗi còn tồn nằm trong `evidence.json` (`open_findings_verification`). Chi tiết vị trí trong mã:
`docs/report-evaluation-2026-12.md` mục 2.3 và 3.2 (số dòng có thể đã lệch).

## Thứ tự làm

Xếp theo điểm tăng trên công sức bỏ ra. Mỗi giai đoạn xong thì cập nhật `evidence.json` rồi chấm lại.

### Giai đoạn 1: dọn 23 lỗi logic (`logic_bugs`, `data_integrity`)

Tăng điểm nhiều nhất. Mỗi lỗi sửa kèm 1 test trong `tests/core.test.mjs`, hoặc `tests/test_frontend.py` nếu lỗi nằm ở HTML.
Lỗi nằm ở hàm có bản Rust thì sửa cả hai và giữ test parity.

**1a. Sửa nhanh, mỗi cái vài dòng**

| Lỗi | Cách sửa |
|---|---|
| `normalizeParticipationTelco` dùng `includes('MOBI')` | Xét VIETNAMOBILE và GMOBILE trước MOBI, hoặc dùng bộ chuẩn hóa nhà mạng sẵn có |
| Histogram billsec gồm billsec = 0 | Lọc `v > 0` và ghi rõ "chỉ cuộc đã nghe máy" |
| Gauge hiện 0% đỏ khi mẫu số = 0 | `computeASRExcludingFail` trả `NaN` khi mẫu số 0, để nhánh "không có dữ liệu" chạy |
| Nhãn "Số lần gọi trước khi kết nối" lệch 1 | Đổi nhãn thành "Kết nối ở lần gọi thứ" |
| Cột "% total" chia cho số Lỗi | Đổi tiêu đề cột thành "% trong nhóm Lỗi" |
| Bóng không giới hạn kích thước | Dùng `sizeref` hoặc chặn trên, ví dụ 40 px |
| Phút theo tài khoản gộp nhầm tên trùng | Lấy `account_id` làm trục, nhãn hiển thị qua `ticktext` |
| "Xuất tất cả PNG" sót 6 biểu đồ | Lấy danh sách từ DOM (mọi `.js-plotly-plot` trong tab) thay cho danh sách viết tay |
| `chart_rn_histogram` vẽ trục rỗng | Gọi `showNoData` khi `vals` rỗng |
| Bảng cước trộn dòng tài khoản và nhà mạng | Tách thành 2 bảng, mỗi bảng có dòng tổng |
| "Vì sao thất bại?" chỉ đếm nhóm Lỗi | Thêm CID bị khóa và số không tồn tại, hoặc đổi tiêu đề trong finder cho khớp |
| "Tỷ lệ số đích theo Telco" đếm cuộc | Đếm số đích riêng (Set), sửa cả JS và `cube/basic.rs` |

**1b. Sửa vừa, cần nghĩ về định nghĩa**

| Lỗi | Cách sửa |
|---|---|
| Kênh khuyến nghị "≈ peak × 1,2" bỏ cuộc đang đổ chuông | Luôn tính trên phạm vi "chiếm kênh" (gồm đổ chuông), không theo phạm vi đang chọn |
| Khung giờ vàng không lọc ô ít mẫu | Ô dưới 30 cuộc tô xám, hover ghi "ít mẫu" |
| Heatmap lượng gọi cộng dồn theo Thứ | Chia cho số lần mỗi Thứ xuất hiện trong khoảng lọc |
| Bộ đếm `order` của RN dùng chung mọi tài khoản | Đếm riêng theo `account_id` |
| Khả dụng CID: tử số và mẫu số khác đơn vị | Cả hai cùng đếm CID riêng biệt; gộp các khoảng khóa theo CID trước khi trừ |
| MTTR thiên lệch người sống sót, hàng Tổng là p50 | Dùng trung vị Kaplan–Meier (đã có biểu đồ KM); hàng Tổng cùng công thức với các hàng |
| Ghép trạng thái khóa theo `cid\|telco`, bỏ qua routing | Thêm routing vào khóa ghép; "số đã chết" chỉ tính khóa mở quá N giờ |
| Hàng đợi việc CID đếm thừa | Lọc cuộc gọi theo nhà mạng của khoảng khóa; gộp các routing khóa song song thành 1 lần tái khóa |
| "Áp lực CID theo Gateway" thực ra chia theo nhà mạng | Đổi tên cho đúng, hoặc bỏ (đã trùng biểu đồ kho CID) |

**1c. Ẩn 3 panel dựa trên giả thuyết đã bác bỏ**

`chart_cid_load_risk`, `panel_cid_precursors` và `panel_cid_signals` (bản gộp) đã bị bác bỏ trong
`docs/cid-lifecycle-analysis.md` mục 4. Ẩn khỏi giao diện khách, hoặc thêm dòng cảnh báo rõ ràng.

**Xong khi:** `open_findings_verification.still_present` rỗng và mọi bộ test đạt. Kỳ vọng `logic_bugs` lên
khoảng 7–8, `data_integrity` lên khoảng 6–7.

### Giai đoạn 2: một định nghĩa cho mỗi chỉ số (`logic_definitions`)

- Chốt 2 chỉ số cho khách:
  - **Tỷ lệ nghe máy** = nghe máy / tổng cuộc.
  - **Tỷ lệ nghe máy khi đổ chuông** = nghe máy / (nghe máy + không nghe).
- Bỏ "kết nối trừ lỗi" và cách tính `billsec > 0 / tổng` ở khung giờ vàng, phễu, sức khỏe đầu số.
  Mọi báo cáo gọi chung một hàm trong `dashboard-core.js`, kèm bản Rust tương ứng.
- Chốt một cách cộng phút: tổng billsec của mọi cuộc, như cước. Báo cáo đầu số và Gateway đang chỉ cộng cuộc
  Connected thì chuyển sang cách này, hoặc ghi rõ "chỉ cuộc nghe máy" ngay trên card.
- Làm trang **Chú giải** (mở từ nút (i) của từng card): công thức, mẫu số, ví dụ.
- Test: một test so cùng một chỉ số giữa mọi card dùng nó, trên `sample.csv`.

Kỳ vọng `logic_definitions` lên khoảng 7–8.

**Đã làm (07/12):** "nghe máy" = billsec > 0, xét trước mã lỗi (JS, Rust, SQL); bỏ chỉ số "kết nối trừ lỗi"; đổi tên
thống nhất; trang Chú giải (`METRIC_GLOSSARY` trong `dashboard-core.js`, nút "Chú giải" trên từng card); test khớp
chỉ số giữa các card trong `tests/core.test.mjs`. Jev chấm `logic_definitions` 8,3.

### Giai đoạn 3: lời lẽ cho khách và đọc riêng từng biểu đồ (`ux_terminology`, `ux_standalone`)

- Bảng dịch hiển thị trong `UI_LABELS`:
  - mã nguyên nhân kết thúc → tiếng Việt (NORMAL_CLEARING → "Kết thúc bình thường"…);
  - mã đầu số nội bộ (`vbn_mobi`, `_024`) → tên đầu số;
  - ASR, billsec, CCU, Erlang, RN/CF, MTTR, Reactive → từ tiếng Việt, thuật ngữ gốc đưa vào chú giải.
  - Đây là bảng nhãn hiển thị, **không** thay chữ lúc chạy trên dữ liệu.
- Tiêu đề câu hỏi giữ ở trên, tiêu đề gốc (có đơn vị và cảnh báo) chuyển xuống thành phụ đề, thay vì bị ghi đè.
- Mỗi card có 1 dòng "Cách đọc".
- Dòng phạm vi ghi đủ bộ lọc tài khoản và nhà mạng.
- Nút "Tải CSV" trong mục "Bảng số liệu" của mỗi card.
- Test: `test_frontend.py` chặn mã nguyên nhân và thuật ngữ tiếng Anh trong tiêu đề card; snap kiểm từng card có
  phụ đề, cách đọc và nút CSV.

Kỳ vọng `ux_terminology` khoảng 7, `ux_standalone` khoảng 7–8.

Đã làm (07/12): bảng nhãn hiển thị `PREFIX_LABELS`/`prefixLabel` và `hangupLabel` trong `dashboard-core.js` (mã gốc chỉ còn
trong tooltip và chữ xám bên cạnh); thay ASR, billsec, CCU/Peak, Erlang, RN/CF, Block/Reactive, Telco, Account… bằng tiếng Việt
trên tiêu đề, trục, chú thích, cột bảng và ghi chú; 87/87 card có tiêu đề câu hỏi và dòng "Cách đọc" (`REPORT_HOW_TO_READ`), nút
Chú giải trên mọi card; dòng phạm vi ghi giờ trong ngày, tài khoản và mọi bộ lọc đang áp dụng; nút "Tải CSV" trong Bảng số liệu
(xuất đủ mọi dòng, không cắt 250) và trên mọi card bảng. Test: `test_frontend.py` thêm 2 test, `tests/ui/report-logic.mjs` kiểm
trên trang thật mọi card có Cách đọc, Chú giải, Tải CSV và tiêu đề/trục/chú thích không còn thuật ngữ. Jev chấm: `ux_terminology`
8,2, `ux_standalone` 9,1 (kết quả cũ lưu ở `docs/jev/jev_result_before_phase3.json`).

### Giai đoạn 4: gọn bộ báo cáo (`ux_focus`)

- Làm theo `docs/report-evaluation-2026-12.md` mục 5.1: gộp các cụm trùng (4 card CCU → 1; 3 card hồi phục CID
  → Kaplan–Meier + bảng; 3 card thời lượng đầu số → 1 bảng; donut và gauge trùng KPI → bỏ…).
- Mục 5.2: chế độ "khách hàng" ẩn nhóm Gateway, RN/CF, chất lượng dữ liệu, rủi ro tự động; quản trị viên vẫn thấy.
  Dùng phân quyền người dùng sẵn có (`users.sqlite3`).
- Mục tiêu: khoảng 30 card cho khách, không còn cụm trùng.

Kỳ vọng `ux_focus` khoảng 7–8.

Đã làm (07/12): danh sách `INTERNAL_REPORTS` (53 card nội bộ hoặc trùng cụm) và chế độ khách hàng: khách thấy 34 card thay vì 87
(Tổng quan 3, Chất lượng 6, Vận hành 8, Dữ liệu & Tài khoản 3, Vòng đời CID 8, Cước 6). Mỗi cụm trùng giữ 1 card có sẵn, chưa dựng
card gộp mới. Người dùng không phải quản trị ở chế độ máy chủ luôn ở chế độ khách hàng (đọc `/api/me`); quản trị và bản desktop bật
tắt bằng mục menu "Xem như khách hàng". Card ẩn cũng không hiện trong ô tìm báo cáo và không tính vào "Hiển thị thêm". Test:
`test_frontend.py` thêm 1 test, `tests/ui/report-logic.mjs` kiểm số card, không lộ card nội bộ, tìm báo cáo, bật/tắt và khoá người dùng
thường. Jev chấm: `ux_focus` 9,5 (kết quả cũ ở `docs/jev/jev_result_before_phase4.json`).

Đổi sau (07/12, theo yêu cầu): admin và người dùng thường đều xem đủ báo cáo; "Xem như khách hàng" thành công tắc ai cũng tự bật/tắt,
không còn khoá theo quyền. Người dùng thường đọc được tên tài khoản (`GET /api/account-names`), chỉ admin lưu; nút "Thu gọn DB"
chỉ hiện với admin.

### Giai đoạn 5: tính trên toàn bộ dữ liệu (`data_completeness`)

- Chuyển các báo cáo trong `SAMPLE_BASED_REPORTS` sang tính trong cube (`buildCube` và `rust/analytics-proto`),
  để không còn trần 50.000 dòng cho số liệu tổng hợp.
- Bảng chi tiết theo từng cuộc vẫn có thể phân trang.
- Test parity JS ↔ Rust cho từng báo cáo mới chuyển, chạy trên `golden-20000.json.gz`.

Kỳ vọng `data_completeness` khoảng 8, `logic_verification` khoảng 9.

Đã làm (07/12): hàm mới `computeCallDistributions` (`dashboard-core.js`) và bản Rust `cube/dist.rs` tính trên mọi dòng đã lọc: chiều gọi,
nghe máy theo ngày/giờ, phân bố thời lượng tính cước theo từng giây (1–600, đếm riêng cuộc dài hơn 600 giây), phễu, cuộc ngắn theo ngưỡng
và theo tài khoản, phân vị đổ chuông theo nhà mạng, tổ hợp nguyên nhân lỗi, bảng lý do Fail (số tài khoản và số đích riêng). `byPrefix` thêm
`connectedBillsec`. 14 card chuyển sang đọc cube; `SAMPLE_BASED_REPORTS` còn 8 card: 7 card nội bộ (chuỗi lỗi, khoảng dùng lại số RN/CF, đồ thị
chấm từng cuộc, số nguồn riêng theo 10 phút) và bảng dữ liệu thô phân trang. Test: core thêm 2 test (biên và "cube = toàn bộ dòng"),
parity JS ↔ Rust trên 3 ngày dữ liệu thật (~880.000 dòng) 15/15 giống hệt (thay cho chạy trên `golden-20000.json.gz`), kiểm card trong
trang thật: số trên phễu, histogram, chiều gọi bằng đúng cube. Bộ ca cố định `rust/app-cases/golden-20000.json.gz` (ghi 06/12, trước giai đoạn 1) lệch 18/120 ca do các thay đổi có chủ đích, nên đã
ghi lại: chạy bản Rust song song với máy chủ Python cũ trên 20.000 dòng, 120/120 khớp (cả trạng thái DB/cache) rồi mới ghi. Ca duy nhất
lệch lúc đầu là prompt nhận xét báo cáo: bản Python trong `legacy/scripts/llm_client.py` còn chữ "kết nối", đã đổi thành "nghe máy" như
bản Rust. `REPLAY_GOLDEN` với bộ mới: 120/120.
Jev chấm: `data_completeness` 7,3 (chưa tới 8 vì còn 8 card tính trên mẫu), `logic_verification` 8,9.
Kết quả cũ ở `docs/jev/jev_result_before_phase5.json`.

## Ước lượng điểm sau từng giai đoạn

Đây là ước lượng của tôi, không phải Jev chấm. Mỗi giai đoạn xong thì chấm lại để thay bằng số thật.

| Sau giai đoạn | UI/UX | Logic | Dữ liệu |
|---|---|---|---|
| Hiện tại | 5,3 | 3,7 | 4,9 |
| 1 | 5,3 | 5,5 | 6,0 |
| **1 (Jev chấm thật, 07/12)** | **5,6** | **6,1** | **6,4** |
| 2 | 5,5 | 7,3 | 6,0 |
| **2 (Jev chấm thật, 07/12)** | **6,8** | **8,2** | **6,5** |
| 3 | 7,0 | 7,3 | 6,0 |
| **3 (Jev chấm thật, 07/12)** | **8,0** | **8,4** | **6,7** |
| 4 | 7,8 | 7,3 | 6,0 |
| **4 (Jev chấm thật, 07/12)** | **9,1** | **8,4** | **6,8** |
| 5 | 7,8 | 7,8 | 7,8 |
| **5 (Jev chấm thật, 07/12)** | **9,0** | **8,5** | **7,8** |

## Lưu ý khi chấm lại

- `evidence.json` phải phản ánh đúng mã hiện tại. Trước khi chấm, kiểm lại danh sách lỗi còn tồn bằng cách đọc mã,
  không chép từ báo cáo tự khai.
- Không sửa tiêu chí (`criteria`) trong `jev_score.py` giữa các lần chấm, nếu không thì điểm không so được với nhau.
- Đọc thêm phân phối xác suất trong `jev_result.json`, không chỉ điểm trung bình: độ chắc dưới 0,6
  (như `data_integrity`) nghĩa là bằng chứng chưa đủ rõ.

# Đánh giá các báo cáo của Call Dashboard MPT (05/12/2026)

Đối tượng đọc báo cáo: **khách hàng thuê đầu số** (doanh nghiệp telesale/CSKH), không phải chuyên gia vận hành.

Đánh giá 87 card trên 6 tab theo 5 tiêu chí:

1. Dễ hiểu không?
2. Có cần thiết không?
3. Logic có đúng không?
4. Loại biểu đồ có hợp không?
5. Đọc riêng từng biểu đồ được không?

**Cách làm:**
- Đọc mã: `V2_0_Call_Dashboard_MPT.html`, `dashboard-core.js` và phần Rust tương ứng.
- Chạy dashboard với dữ liệu giả lập (`tests/ui/fixtures/sample.csv`, 8.000 cuộc, 6 tài khoản) rồi chụp từng tab.
- Ảnh trong `tests/ui/baseline/` có từ 13/10 và đã cũ nên không dùng.
- Dữ liệu giả lập không có gọi lại, RN và lịch sử khóa CID. Vì vậy tab CID và phần gọi lại chỉ đánh giá được qua mã.

Ký hiệu trong bảng:
- Tiêu chí 1: Tốt / TB / Kém.
- Tiêu chí 2: Cao / TB / Thấp / **NB** (chỉ nên dùng nội bộ).
- Tiêu chí 3: Đúng / **Lỗi** / Nghi (nghi ngờ, chưa chứng minh).
- Tiêu chí 4: Hợp / Đổi→… (nên đổi sang loại biểu đồ khác).
- Tiêu chí 5: Được / 1 phần / Không.

---

## 1. Kết luận nhanh

| Tiêu chí | Đánh giá chung | Vấn đề chính |
|---|---|---|
| 1. Dễ hiểu | **Trung bình – yếu** | Khoảng 1/3 card đã có tiêu đề dạng câu hỏi dễ hiểu. Phần còn lại vẫn dùng thuật ngữ kỹ thuật hoặc tiếng Anh: ASR, billsec, CID, hangup_cause, CCU, Erlang, RN/CF, MTTR, Reactive, "Consecutive Fail Streak", "% total". Mã nguyên nhân (NORMAL_CLEARING…) và mã đầu số nội bộ (`vbn_mobi`, `_024`) hiện nguyên văn. Biểu đồ không có dòng "cách đọc". |
| 2. Cần thiết | **Quá nhiều, trùng lặp** | 87 card, ước tính chỉ khoảng 30 card thật sự cần cho khách hàng. Có nhiều cụm trùng nhau: 4 card về cuộc gọi đồng thời, 3 định nghĩa "gọi lại", 3 card thời gian hồi phục CID, 3 card tín hiệu trước khóa. Khoảng 20 card chỉ phục vụ vận hành nội bộ (Gateway, RN/CF, chất lượng dữ liệu, ánh xạ). |
| 3. Logic | **Có lỗi đáng kể** | Có 4 cách hiểu "kết nối" và 2 cách tính "phút" khác nhau giữa các báo cáo. Một số biểu đồ chỉ tính trên 50.000 dòng đầu mà không báo. Xem 8 lỗi đã kiểm lại ở mục 3. |
| 4. Loại biểu đồ | **Phần lớn hợp lý** | Nên đổi: radar, donut trùng với KPI, bóng kích thước không giới hạn, heatmap đếm số tuyệt đối, đường "gai" khi xem CCU nhiều ngày, histogram bị cột 0 lấn át, trục y 0–100 cho số liệu khoảng 1–4%. |
| 5. Đọc riêng | **Một phần** | **Có:** tiêu đề và phạm vi ngày nằm ngay trong hình (tải PNG từ thanh công cụ Plotly vẫn đủ nghĩa), mục "Bảng số liệu" ở mỗi biểu đồ, ô "Tìm báo cáo" (Ctrl K) nhảy tới từng card. **Thiếu:** dòng giải thích cách đọc, xuất CSV cho từng biểu đồ, nút "Giải thích bằng AI" cho từng card (hiện chỉ có ở danh sách cảnh báo), chế độ phóng to hoặc mở riêng một báo cáo. Dòng phạm vi chỉ ghi ngày và số cuộc, không ghi bộ lọc tài khoản/nhà mạng đang dùng. |

---

## 2. Vấn đề xuyên suốt

### 2.1 Định nghĩa không thống nhất (ảnh hưởng tiêu chí 1 và 3)

Khách hàng thấy nhiều con số "kết nối" khác nhau cho cùng một phạm vi, mà không có chỗ nào giải thích:

| Tên hiển thị | Công thức | Ví dụ trên dữ liệu mẫu |
|---|---|---|
| Tỷ lệ kết nối | Connected / tổng cuộc | 54,5% |
| ASR hợp lệ / "Tỷ lệ trả lời" | Connected / (Connected + Không nghe) | 70,1% |
| Kết nối trừ lỗi | công thức khác nữa | 58,9% |
| Khung giờ vàng, phễu, sức khỏe đầu số | billsec > 0 / tổng cuộc | — |

Nguyên nhân gốc:
- `classifyCall` (`dashboard-core.js:271`) xếp cuộc gọi vào nhóm Lỗi hoặc CID bị khóa **trước** khi xét billsec. Một cuộc có billsec > 0 nhưng mang mã lỗi vẫn bị tính là "Lỗi".
- Trong khi đó, tổng phút, phút theo tài khoản và tiền cước cộng billsec của **mọi** cuộc.
- Các báo cáo thời lượng theo đầu số và theo Gateway chỉ cộng cuộc Connected.

Hệ quả: tổng phút ở mỗi báo cáo một khác.

Nhãn "Lỗi ngoài hệ thống" khó hiểu. Thực chất nhóm này là số không tồn tại hoặc sai định dạng, nên đặt tên theo đúng nghĩa đó.

**Đề xuất:**
- Chốt 2 chỉ số cho khách hàng:
  - **Tỷ lệ nghe máy** = nghe máy / tổng cuộc.
  - **Tỷ lệ nghe máy khi đổ chuông** = nghe máy / (nghe máy + không nghe).
- Dùng một định nghĩa "nghe máy" duy nhất cho mọi báo cáo.
- Làm một trang chú giải chung.

### 2.2 Tính trên mẫu mà không báo

Luồng chính chỉ giữ 50.000 dòng đầu (`MAIN_ROW_CAP`, `V2…html:9885`; `dashboard-csv-worker.js:110`). Chú thích trong mã thừa nhận rằng các biểu đồ vẽ theo từng cuộc chỉ dựa trên phần đầu dữ liệu.

Khi báo cáo vượt 50.000 dòng, các biểu đồ sau thiếu dữ liệu nhưng không hiện cảnh báo:
- phút theo tài khoản;
- heatmap lỗi, bảng lỗi, chuỗi lỗi;
- thời lượng theo đầu số;
- ASR theo ngày, phễu, cuộc gọi ngắn;
- RN/CF.

Dòng phạm vi trên các card này cũng ghi số cuộc của mẫu. Trong khi đó KPI, phút theo ngày, khung giờ vàng, CCU và gọi lại tính trên toàn bộ dữ liệu (qua cube).

Hệ quả: hai card đặt cạnh nhau có thể lệch nhau. Tab CID có cảnh báo về mẫu (`cidSampleWarning`), các tab khác thì không.

### 2.3 Tiêu chí 5: thiếu gì để đọc riêng từng biểu đồ

- **Tiêu đề bị ghi đè.** Danh sách tiêu đề dạng câu hỏi (`REPORT_CARD_TITLES`) thay hẳn tiêu đề gốc nên làm mất đơn vị và chú thích:
  - donut mất "(%)";
  - gauge mất chữ ASR;
  - biểu đồ CCU mất câu "Peak X lúc …" và cảnh báo "peak có thể cao hơn";
  - biểu đồ khả dụng CID mất cảnh báo "mẫu số là cận dưới".

  Nên giữ câu hỏi làm tiêu đề, còn tiêu đề gốc chuyển xuống thành phụ đề.
- **Không có dòng "cách đọc"** (1 câu) dưới mỗi biểu đồ. Nút (i) chỉ có ở KPI.
- **Không xuất CSV được cho từng biểu đồ.** Mục "Bảng số liệu" chỉ để xem, tối đa 250 dòng.
- **Nút "Xuất tất cả PNG"** (`V2…html:9173`) bỏ sót conn_donut, stack_prefix_pct, minutes_day, hangup_heatmap và 2 biểu đồ chuỗi lỗi.
- **Khi không có dữ liệu**, chart_rn_histogram vẫn vẽ trục rỗng từ −1 đến 6, không hiện thông báo trống.

---

## 3. Lỗi logic ưu tiên sửa

### 3.1 Đã kiểm lại trực tiếp trong mã — **đã sửa cả 8 (05/12/2026)**

Cách sửa, tóm tắt:
1. `computeBilling` và `billing.rs` trả thêm nhóm `prefixes`. Tiền của nhóm tính từ tổng giây của nhóm, nên khớp KPI. Biểu đồ đọc nhóm này.
2. Sắp xếp theo tỷ lệ lỗi giảm dần.
3. Đổi cửa sổ/phạm vi gọi lại và phạm vi CCU sẽ dựng lại cube (`refreshCubeForConfig`).
4. Heatmap chỉ lấy nhóm lỗi; màu = % số cuộc lỗi của từng nhà mạng, thang neo 0–100.
5. Số chuỗi dài đúng k = (số dòng có `call_fail` = k) − (số dòng có `call_fail` = k+1).
6. Dòng phạm vi ghi tổng thật. Card vẽ từ dòng ghi thêm "tính trên mẫu N / Tổng" (danh sách `SAMPLE_BASED_REPORTS`).
7. Timeline nhận `cidWindowBounds()`; mốc truyền vào không được sớm hơn sự kiện cuối.
8. TYPE_A → "tải", TYPE_B → "lỗi".

| # | Báo cáo | Lỗi | Vị trí | Hệ quả khách thấy |
|---|---|---|---|---|
| 1 | Cước theo đầu số | Worker Rust trả `report` không kèm `detail` (`to_json(t,false)`), nhưng biểu đồ chỉ đọc `res.detail` | `rust/analytics-proto/src/worker.rs:171`, `V2…html:5778, 11704` | Ở chế độ chính (app Rust), biểu đồ luôn báo "chưa có cuộc tính cước" |
| 2 | Gateway nào có rủi ro cao? | Mã sắp xếp theo `connectRate` giảm dần, trong khi mô tả ghi "theo tỷ lệ lỗi giảm dần" | `V2…html:8217-8218` so với `:882` | Gateway rủi ro nhất nằm **cuối** bảng |
| 3 | Mẫu gọi lại | Khi đổi Khoảng retry hoặc Phạm vi, chỉ vẽ lại từ `cube.retryPattern` đã tính sẵn với cấu hình cũ | `V2…html:1990, 2014-2019` | Phụ đề ghi "15 phút" nhưng số liệu vẫn là của 5 phút |
| 4 | Lỗi tập trung ở đâu? (heatmap) | Đếm **mọi** cuộc, kể cả NORMAL_CLEARING; màu theo số tuyệt đối | `V2…html:1657-1663` | Một dải NORMAL_CLEARING (kết thúc bình thường) chiếm hết màu, các lỗi thật nhìn như nhau (thấy rõ trong ảnh chụp) |
| 5 | Phân phối chuỗi lỗi | `call_fail` là bộ đếm chạy 1, 2, …, L, nhưng histogram lấy mọi giá trị | `V2…html:1590`, `:11010-11013` | Cột k thực chất là số chuỗi có độ dài ≥ k, không phải phân phối độ dài |
| 6 | Các biểu đồ tính trên `filtered` | Trần 50.000 dòng, không báo cho người xem | `V2…html:9882-9885`; `dashboard-csv-worker.js:110` | Xem mục 2.2 |
| 7 | Toàn bộ tab CID | Timeline lấy mốc "bây giờ" là sự kiện cuối cùng (`maxTs`), không phải thời điểm hiện tại hay cuối khoảng lọc | `V2…html:6252, 6377`; `dashboard-core.js:3504` | Tuổi khóa, nhãn ">24h/>48h", dữ liệu Kaplan–Meier và cột "Đã khóa" của hàng đợi việc bị tính ngắn đi. Lỗi nặng nhất khi lọc một tài khoản. Các card dùng `cidWindowBounds()` thì lại đúng, nên các card mâu thuẫn nhau |
| 8 | Báo cáo rủi ro CID | Nhãn bị đảo: TYPE_B (nhạy lỗi) hiện "Trung bình - tải", còn TYPE_A (nhạy tải) hiện "ngẫu nhiên" | `V2…html:12672-12673`, `rust/app/src/risk.rs:735-737` | Khuyến nghị sai loại rủi ro |

### 3.2 Phát hiện khi đọc mã, chưa kiểm lại từng dòng (nên xác nhận trước khi sửa)

**Tổng quan / Chất lượng**
- Phút theo tài khoản gộp nhầm khi 2 tài khoản trùng tên hoặc tên bị cắt ở 28 ký tự (`V2…html:4097-4127`).
- Bảng "Vì sao thất bại?" chỉ tính nhóm Lỗi, bỏ qua CID bị khóa và số không tồn tại (`:3204`).
- table_hangup_breakdown: cột "% total" thực ra chia cho tổng số Lỗi (`:3167`).
- "Tỷ lệ số đích theo Telco" đếm số **cuộc**, không đếm số đích riêng biệt (`dashboard-core.js:2385`).
- Biểu đồ bóng không giới hạn kích thước: bóng `sqrt(n)` có thể rộng 224 px (`:3774`).
- Gauge hiện "0%" màu đỏ thay vì "không có dữ liệu" khi mẫu số = 0 (`dashboard-core.js:837`).

**Vận hành**
- Số kênh khuyến nghị "≈ peak × 1,2" được tính theo phạm vi mặc định `answered`, bỏ qua các cuộc đang đổ chuông, nên khách dễ thuê thiếu kênh (`V2…html:7597, 7848`).
- Nhãn lệch 1: "Số lần gọi **trước** khi kết nối" nhưng giá trị là số thứ tự lần gọi (`dashboard-core.js:2922`).
- Khung giờ vàng không lọc ô ít mẫu, nên ô 1–2 cuộc thành 0% hoặc 100% (`dashboard-core.js:2475`).
- Heatmap lượng gọi cộng dồn thô theo Thứ, không chia cho số lần mỗi thứ xuất hiện trong khoảng lọc (`:2430`).
- `normalizeParticipationTelco` dùng `includes('MOBI')`, nên Vietnamobile và Gmobile bị tính vào MobiFone (`V2…html:3515`).
- Histogram billsec tính cả cuộc billsec = 0, nên cột 0 lấn át cả biểu đồ (thấy trong ảnh chụp) (`:3612`).

**Dữ liệu & Tài khoản / Cước**
- Radar chuẩn hóa min–max trong nhóm 5 tài khoản: 54,1% với 54,6% thành 0 với 100. Trục "Ít Fail" lại dùng thang tuyệt đối (`V2…html:2031-2055`).
- Cước theo đầu số cộng tiền đã làm tròn của từng cuộc, nên lệch so với KPI tổng (`:11711`).
- Bảng "Cước theo tài khoản và nhà mạng" trộn dòng Account và Telco trong cùng một bảng. Cộng cả cột sẽ ra gấp đôi.
- Chỉ có một đơn giá chung, không có giá theo nhà mạng, không có VAT. Đây là thiếu tính năng chứ không phải lỗi.
- RN: biến `order` đếm chung mọi tài khoản, nên RN của tài khoản A phụ thuộc lưu lượng của tài khoản khác (`:10969-11020`).

**Vòng đời CID**
- Khả dụng: tử số đếm theo khoảng khóa CID × routing, mẫu số đếm CID riêng biệt, nên có thể tụt sai về 0% (`dashboard-core.js:3625-3637`).
- MTTR chỉ tính trung bình trên các ca đã mở lại (thiên lệch người sống sót). Hàng Tổng lại là p50 (`:4637`).
- Ghép cuộc gọi với trạng thái khóa theo `cid|telco`, bỏ qua routing (`:3927`). "Số đã chết" gồm cả khóa mới vài phút.
- Hàng đợi việc CID đếm cuộc gọi sau khóa trên mọi nhà mạng, và đếm tái khóa cả các routing khóa song song (`:4753-4772`).
- "Áp lực CID theo Gateway" thực chất chia theo nhà mạng và đếm sự kiện Block thô, nên lệch với biểu đồ kho CID.
- `chart_cid_load_risk`, `panel_cid_precursors` và `panel_cid_signals` (bản gộp mọi tài khoản) dựa trên các giả thuyết **đã bị bác bỏ** trong `docs/cid-lifecycle-analysis.md` mục 4.1–4.3.
- HTML: `table_data_quality` (`:1036`) không đóng thẻ, có thẻ `</div>` thừa ở `:1445`.

---

## 4. Đánh giá từng báo cáo

### Tổng quan (6 card + khối KPI)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| KPI "Tổng quan cuộc gọi" | thẻ số + thanh trạng thái | TB | Cao | Lỗi (2.1) | Hợp | Được | 3 con số kết nối khác nhau. "Chuỗi lỗi", "Trung vị RN", "Số đích lặp" không có ý nghĩa với khách |
| Điểm cần chú ý | panel văn bản | Tốt | Cao | Đúng | Hợp | Được | Card tốt nhất: có phạm vi, kỳ so sánh, đường dẫn tới chi tiết |
| Cuộc gọi đang kết nối ra sao? | donut 6 lát | TB | Thấp | Đúng | Đổi→bỏ (trùng thanh trạng thái KPI) | 1 phần | |
| Tỷ lệ trả lời đạt bao nhiêu? | bullet | Kém | Thấp | Nghi (mẫu số 0) | Hợp | 1 phần | Trùng KPI "ASR hợp lệ". Mục tiêu 40% không biết lấy từ đâu |
| Dữ liệu có đủ hai chiều gọi không? | donut 2 lát | TB | Thấp | Đúng | Hợp | Được | Là kiểm tra dữ liệu, không phải báo cáo cho khách |
| Lưu lượng phút gọi biến động ra sao? | cột chồng + đường | Tốt | Cao | Đúng | Hợp | Được | Nhãn số xoay dọc trong cột gây rối, nên bỏ |
| Tài khoản nào dùng nhiều phút nhất? | thanh ngang | Tốt | Cao | Lỗi (mẫu 50k, trùng tên) | Hợp | Được | |

### Chất lượng (12)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| Trạng thái theo đầu số ra sao? | cột chồng 100% | Kém | Cao | Đúng | Đổi→thanh ngang 100% | 1 phần | Nhãn là mã nội bộ `vbn_mobi`, `_024` |
| Nhà mạng nào kết nối tốt nhất? | cột chồng 100% | TB | Cao | Đúng | Hợp | Được | Nên ghi số cuộc của mỗi cột |
| Lỗi tập trung ở đâu? | heatmap | Kém | TB | **Lỗi #4** | Đổi→heatmap %, chỉ cuộc lỗi | 1 phần | Mã nguyên nhân tiếng Anh |
| Vì sao cuộc gọi thất bại? | bảng | TB | Cao | Nghi (thiếu nhóm) | Hợp | Được | |
| Nguyên nhân kết thúc theo nhà mạng/đầu số | bảng | Kém | Thấp | Nghi (% total) | Hợp | 1 phần | Trùng khoảng 80% với bảng trên |
| Phân phối chuỗi lỗi | histogram | Kém | Thấp | **Lỗi #5** | Đổi→cột theo độ dài chuỗi | 1 phần | Tiêu đề tiếng Anh |
| Chuỗi lỗi theo thời gian | đường / tài khoản | TB | TB | Đúng | Đổi→heatmap tài khoản × giờ | 1 phần | |
| Số đích bất thường nổi bật | bảng | TB | TB | Nghi (cột không cộng ra tổng) | Hợp | Được | |
| Tỷ lệ số đích theo Telco | pie | TB | Thấp | Nghi (đếm cuộc) | Đổi→gộp vào biểu đồ nhà mạng | 1 phần | |
| Thời lượng TB theo đầu số | thanh ngang | TB | TB | Nghi (dòng n=0) | Hợp | Được | Gộp với 2 card dưới thành **một bảng đầu số** |
| Tỷ trọng thời lượng theo đầu số | thanh ngang | TB | TB | Nghi (lệch tổng phút) | Hợp | Được | |
| Thời lượng TB và tỷ lệ kết nối | bóng | Kém | Thấp | Nghi (kích thước bóng) | Đổi→bảng | 1 phần | |

### Vận hành (24)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| ASR và kết nối thay đổi thế nào? | đường + 2 KPI | TB | Cao | Nghi (mẫu 50k) | Hợp | Được | Trục y bị phóng to nên dao động nhỏ trông như tụt mạnh |
| Khung giờ nào hiệu quả nhất? | heatmap Thứ × Giờ | TB | Cao | Nghi (ô ít mẫu) | Hợp | 1 phần | Thang màu 0–100 làm các ô 40–60% gần cùng màu |
| Phễu chất lượng cuộc gọi | funnel | Tốt | Cao | Đúng | Hợp | Được | Ngưỡng 30s khác ngưỡng 10s của báo cáo cuộc ngắn |
| Tải đồng thời đạt đỉnh khi nào? | đường bậc | TB | TB | Nghi (mất phụ đề) | Đổi→cột đỉnh theo ngày | 1 phần | Xem nhiều ngày thành vệt gai |
| Sức khỏe đầu số theo ngày | đường | TB | TB | Đúng | Hợp | 1 phần | "Đầu số" thực chất là mã nhóm tiền tố |
| Khung giờ có tỷ lệ kết nối cao nhất | thanh ngang | Tốt | Cao | Đúng | Hợp | Được | Lọc tối thiểu 30 cuộc, làm đúng |
| Heatmap thời gian (số cuộc) | heatmap | TB | Thấp | Nghi (cộng dồn) | Gộp vào khung giờ vàng | 1 phần | |
| So sánh nhiều account theo ngày | đường / tài khoản | Kém | TB | Đúng | Đổi→top N hoặc small multiples | 1 phần | Chú thích đè lên nhãn trục ngày (thấy trong ảnh chụp) |
| Cuộc gọi đồng thời theo nhà mạng | vùng chồng | TB | Thấp | Đúng | Trùng card tải đồng thời | 1 phần | |
| CCU theo Telco — peak vs TB | thanh nhóm | Kém | TB | Đúng | Hợp | 1 phần | "CCU TB 0,43" chia cho cả 288 giờ nên vô nghĩa với khách |
| Báo cáo CCU theo Telco | bảng | Kém | Cao | Nghi (kênh khuyến nghị) | Hợp | 1 phần | "Erlang" không được giải thích |
| Thời gian đổ chuông theo nhà mạng | cột P50/P90/P95 | TB | TB | Nghi (tên nhà mạng thô) | Hợp | 1 phần | |
| Hiệu quả gọi lại sau Lỗi/Không nghe | KPI + 4 biểu đồ | TB | Cao | **Lỗi #3** | Hợp | Được | Có CSV riêng |
| Phân bố cuộc gọi lại | histogram | TB | Thấp | Nghi (lệch 1) | Bỏ | 1 phần | Định nghĩa "gọi lại" thứ 3 |
| Số đích bị gọi lặp | bảng | TB | TB | Nghi (lệch 1) | Hợp | 1 phần | |
| Kết quả theo lần gọi thứ mấy | cột chồng 100% | Tốt | Cao | Đúng | Hợp | Được | Báo cáo gọi lại tốt nhất |
| Gọi lại số không tồn tại | thẻ số | Tốt | Cao | Đúng | Hợp | Được | Có kèm hướng xử lý |
| Kết nối lần đầu theo CID | bảng | TB | TB | Đúng | Hợp | 1 phần | |
| Tỷ lệ cuộc gọi ngắn | cột | TB | TB | Đúng | Đổi→trục y theo dữ liệu; nói rõ các cột lồng nhau | 1 phần | Trục 0–100 cho giá trị 0,2–4% |
| Cuộc gọi ngắn theo tài khoản | thanh ngang | TB | Cao | Đúng | Đổi→trục theo dữ liệu | 1 phần | Tối thiểu 5 cuộc là quá ít |
| Billsec và tổng thời lượng | scatter | Kém | Thấp | Đúng | Bỏ (trùng thời gian đổ chuông) | 1 phần | |
| Phân phối thời lượng tính cước | histogram | TB | TB | Nghi (gồm billsec=0) | Hợp sau khi lọc | 1 phần | |
| Sức khỏe đầu số — Bất thường | bảng + AI | TB | Cao | Đúng | Hợp | Được | |
| Đầu số tham gia theo nhà mạng / 10 phút | heatmap | Kém | Thấp | Nghi (gộp sai nhà mạng) | Bỏ hoặc chuyển sang tab CID | 1 phần | Tên nhà mạng khác các card khác (VINA/MOBI) |

### Dữ liệu & Tài khoản (18)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| Điểm nào cần xử lý trước? | danh sách cảnh báo + AI | TB | Cao | Đúng | Hợp | Được | Còn chữ "Connect rate", "pp" |
| Chất lượng data đầu vào | thẻ + bảng | Kém | NB | Nghi | Hợp | 1 phần | |
| Gateway nào có rủi ro cao? | bảng | Kém | NB | **Lỗi #2** | Hợp | Được | |
| Phân bố cuộc gọi theo Gateway | thanh + điểm, trục kép | TB | NB | Đúng | Đổi→bỏ trục kép | 1 phần | Trùng bảng trên |
| Thời lượng theo Gateway (biểu đồ + bảng) | thanh / bảng | TB | NB | Đúng | Hợp | Được | Gộp 2 card thành 1 |
| Nguyên nhân kết thúc theo Gateway (biểu đồ + bảng) | cột 100% / bảng | Kém | NB | Đúng | Gom nhóm nhỏ thành "Khác" | 1 phần | id ghi "pie" nhưng thực tế là cột |
| Lỗi Gateway theo thời gian | đường / 15 phút | TB | NB | Nghi (không có mẫu tối thiểu) | Đổi→heatmap | 1 phần | |
| Tài khoản nào hoạt động hiệu quả? | thanh + điểm | TB | Cao | Đúng | Bỏ trục x2 | Được | |
| Chỉ số từng tài khoản ra sao? | bảng | TB | Cao | Nghi (định nghĩa phút) | Hợp | Được | Gộp với card trên |
| So sánh KPI (Radar) | radar | Kém | Thấp | Nghi (chuẩn hóa) | Đổi→bảng tô màu | 1 phần | Chỉ có 5/6 tài khoản |
| Gateway theo tài khoản | bảng | TB | NB | Đúng | Hợp | Được | |
| Đối chiếu chặn nhà mạng ↔ Lỗi | bảng | Kém | NB | Đúng | Hợp | 1 phần | |
| Phân phối Random Number | histogram | Kém | NB | Nghi | Gộp vào bảng RN | Không | Trống vẫn vẽ trục, không có thanh công cụ |
| RN & CF theo account_id | bảng | Kém | NB | Nghi | — | 1 phần | Tên cột thô (account_id, out_number) |
| Báo cáo Random Number | bảng | TB | NB | Nghi | Hợp | Được | Có CSV |
| Bảng dữ liệu chi tiết | bảng | TB | TB | Đúng | Hợp | Được | Tiêu đề vẫn ghi "mẫu 20 bản ghi đầu" |

### Cước phí (7)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| Cấu hình tính cước | form | TB | Cao | Đúng | — | Được | Chỉ có 1 đơn giá, không có VAT |
| Kết quả tính cước | KPI + công thức | Tốt | Cao | Đúng | Hợp | Được | Có hiện từng bước tính, có CSV |
| Chi phí biến động theo kỳ | cột + dự báo | Tốt | Cao | Đúng | Hợp | Được | Hover ghi "123,00 cuộc" |
| Chi phí theo nhà mạng | tròn ≤5 lát | Tốt | TB | Nghi (thông báo khi chưa có giá) | Hợp | Được | |
| Chi phí theo đầu số | cột | Kém | TB | **Lỗi #1** | Hợp | 1 phần | Nhãn là mã nội bộ |
| Cước theo kỳ | bảng + dòng tổng | Tốt | Cao | Đúng | Hợp | Được | |
| Cước theo tài khoản và nhà mạng | bảng trộn | TB | Cao | Đúng (trình bày dễ hiểu sai) | Tách thành 2 bảng | 1 phần | Không có dòng tổng |

### Vòng đời CID (20)

| Card | Loại | 1 | 2 | 3 | 4 | 5 | Ghi chú |
|---|---|---|---|---|---|---|---|
| Lịch sử khóa số tháng | 4 ô số | TB | Cao | Đúng | Hợp | 1 phần | "Routing lẻ" là thuật ngữ nội bộ |
| CID khả dụng thay đổi thế nào? | đường bậc | TB | Cao | **Lỗi** (đơn vị, #7) | Hợp | 1 phần | |
| CID phục hồi nhanh đến đâu? | Kaplan–Meier | Kém | Cao | Đúng | Thêm vạch 24h/48h | Được | Nên là biểu đồ hồi phục chính |
| Thời gian hồi phục theo nhà mạng | bảng | TB | TB | Nghi (MTTR) | Hợp | 1 phần | |
| Thời gian hồi phục (histogram) | histogram | TB | Thấp | Nghi (bỏ ca chưa mở lại) | Bỏ | 1 phần | |
| Tái khóa sau Reactive | bảng | Kém | TB | Đúng | Hợp | 1 phần | |
| Tỷ lệ hoạt động từng CID | bảng | TB | Cao | Đúng | Hợp | Được | |
| Gateway nào chịu áp lực CID lớn? | cột chồng | TB | Thấp | Nghi (sai tiêu đề) | Bỏ (trùng kho CID) | Không | |
| Kho CID theo ngày | cột ± + đường | TB | Cao | Đúng | Hợp | 1 phần | |
| Đợt khóa dồn dập | bảng | TB | NB | Đúng | Hợp | Được | |
| Cuộc gọi vào số đang khóa | bảng 3 dòng | TB | Cao | Nghi (ghép bỏ qua routing) | Gộp với tổn thất | 1 phần | |
| Tổn thất do gọi vào số đã chết | thẻ số | Tốt | Cao | Nghi | Hợp | Được | |
| Tải mỗi CID/ngày vs rủi ro khóa | cột nhóm | Kém | NB | Giả thuyết đã bác bỏ | Ẩn | 1 phần | |
| Mẫu hành vi trước khi khóa | kết luận + bảng | TB | TB | Nghi (gộp mọi tài khoản) | Gộp | 1 phần | |
| Mức cảnh báo theo tài khoản | bảng | TB | Cao | Nghi (đa phép thử) | Hợp | Được | |
| Khả năng cảnh báo sớm | kết luận + bảng | Kém | NB | Giả thuyết đã bác bỏ | Ẩn | 1 phần | |
| Báo cáo rủi ro CID/Gateway | thẻ + bảng + AI | Kém | NB | **Lỗi #8** | Đổi | 1 phần | |
| Việc CID nào cần làm trước? | bảng | Tốt | Cao | Nghi (thổi phồng số liệu) | Hợp | Được | Báo cáo hành động tốt nhất |
| So sánh Gateway / Tài khoản | 2 bảng | TB | TB | Nghi | Hợp | 1 phần | |
| Gán Gateway ↔ account | form | Kém | Không phải báo cáo | — | Chuyển sang Cài đặt | — | |

---

## 5. Đề xuất bộ báo cáo cho khách hàng

### 5.1 Gộp hoặc bỏ

| Gộp hoặc bỏ | Giữ lại |
|---|---|
| Donut kết nối + gauge (trùng KPI) | Thanh trạng thái trong KPI |
| 3 card thời lượng theo đầu số | 1 bảng đầu số: số cuộc, % nghe máy, thời lượng TB, phút, % phút |
| 2 bảng nguyên nhân lỗi | "Vì sao cuộc gọi thất bại?", có đủ CID bị khóa và số sai |
| 4 card CCU | 1 card: đỉnh theo ngày, số kênh khuyến nghị theo "chiếm kênh", bảng nằm trong mục số liệu |
| time_heatmap + golden_hours | Khung giờ vàng: màu theo tỷ lệ, hover cho lượng gọi, ẩn ô dưới N cuộc |
| callback_dist, billsec_duration_gap, participation heatmap | Bỏ |
| short_call_rate + duration_hist | 1 histogram chỉ cuộc đã nghe máy, có vạch ngưỡng |
| Biểu đồ + bảng tài khoản, radar | 1 card tài khoản, bỏ radar |
| 3 card hồi phục CID | Kaplan–Meier + bảng theo nhà mạng |
| waste + loss | 1 card "Gọi vào số đang khóa & tổn thất" |
| pressure + inventory_trend | inventory_trend |
| signals + precursors + signals_account | Bảng theo từng tài khoản |

### 5.2 Chỉ để nội bộ (ẩn với khách hàng)

- Nhóm Gateway (9 card).
- RN/CF (3 card).
- Chất lượng dữ liệu, chiều gọi.
- Đợt khóa dồn dập.
- Tải vs rủi ro, khả năng cảnh báo sớm, báo cáo rủi ro tự động.
- Gán Gateway (chuyển sang Cài đặt).

### 5.3 Việc chung

1. **Chốt định nghĩa và làm trang chú giải.** Dùng một định nghĩa "nghe máy" duy nhất. Thay mã nguyên nhân và mã đầu số bằng tên tiếng Việt. Thêm 1 câu "cách đọc" dưới mỗi biểu đồ.
2. **Báo rõ khi tính trên mẫu.** Thêm cảnh báo khi vượt 50.000 dòng, hoặc chuyển các biểu đồ này sang tính trên cube.
3. **Đọc riêng từng biểu đồ.** Mỗi card cần:
   - tiêu đề câu hỏi kèm phụ đề kỹ thuật;
   - dòng phạm vi ghi đủ bộ lọc;
   - nút xuất CSV từ "Bảng số liệu";
   - nút "Giải thích bằng AI" gửi đúng dữ liệu của card đó;
   - nút phóng to.
4. **Sửa trước 8 lỗi ở mục 3.1**, rồi đến các lỗi ở mục 3.2 sau khi đã xác nhận.

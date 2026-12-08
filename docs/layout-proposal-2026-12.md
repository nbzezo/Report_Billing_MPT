# Đề xuất sắp xếp lại bố cục dashboard (08/12/2026)

Người đọc: **cả quản lý/khách hàng** (xem nhanh, kết luận, xu hướng) **và vận hành/kỹ thuật** (đào sâu, lọc, tra từng tài khoản/gateway/CID).

**Cách làm:**
1. Nghiên cứu trên web, kiểm chứng chéo: 22 nguồn, 25 nhận định đã kiểm, 24 được xác nhận, 1 bị bác.
2. Đối chiếu với ảnh chụp các tab ngày 07/12 (`tests/ui/out/`) và mã hiện tại.
3. Không lặp lại việc đã có trong `report-evaluation-2026-12.md` (gộp/bỏ card, định nghĩa chỉ số) và `ui-guidelines.md` (token, thuật ngữ). Tài liệu này chỉ bàn **bố cục, hình thức và cách trình bày**.

Ký hiệu độ tin cậy: **[KC]** có nguồn đã kiểm chứng; **[SL]** là suy luận hoặc thông lệ, chưa có nguồn kiểm chứng.

---

## 1. Kết luận nhanh: 7 thay đổi đáng làm nhất

| # | Thay đổi | Tác dụng | Công sức |
|---|---|---|---|
| 1 | **Chuẩn hóa khung card**: tiêu đề → dòng phạm vi → biểu đồ → một hàng chân (Cách đọc · Chú giải · Bảng số liệu) | Hết cảnh mỗi card một kiểu, card ngắn lại 60–90 px | Nhỏ (CSS + hàm dựng card) |
| 2 | **KPI có so sánh**: mỗi ô có mức đổi so với kỳ trước và sparkline | Con số có ý nghĩa ngay, không phải mở tab khác **[KC]** | Vừa |
| 3 | **Tab Tổng quan theo thứ tự "chú ý → xu hướng → nơi có vấn đề"**, bỏ donut/bullet trùng KPI | Quản lý đọc xong trong một màn hình rưỡi | Vừa |
| 4 | **Lưới 12 cột, 3 cỡ card, cùng hàng thì cùng cao** | Hết khoảng trắng lệch (card bullet, tab Chất lượng) | Nhỏ |
| 5 | **Sắp lại menu theo câu hỏi + nhóm "Chẩn đoán kỹ thuật" riêng** | Khách hàng không lạc vào Gateway, RN/CF | Vừa |
| 6 | **Chữ biểu đồ tối thiểu 12–13 px** (hiện có chỗ 10–11 px), số không thừa thập phân | Đọc được ở 1024 px và khi in **[KC]** | Nhỏ |
| 7 | **Màu tiết chế**: xám làm nền, chỉ tô màu nhấn chỗ cần chú ý; thang heatmap theo dải dữ liệu thực | Mắt đi thẳng tới điểm bất thường **[KC]** | Vừa |

---

## 2. Nguyên tắc rút ra từ nghiên cứu

| Nguyên tắc | Nội dung áp dụng | Nguồn | Tin cậy |
|---|---|---|---|
| Tổng quan trước, lọc/phóng to sau, chi tiết khi cần | Tab đầu nói "cái gì cần chú ý". Tab sau để đào sâu. Mỗi biểu đồ tổng quan dẫn được sang chi tiết. **Không giấu thông tin quan trọng sau hover/click.** | Shneiderman 1996; Few 2007; IBM Design Language | [KC] cao |
| 7 tác vụ: overview, zoom, filter, details, relate, history, extract | *Relate*: bấm một tài khoản thì lọc theo tài khoản đó. *History*: hoàn tác hoặc lưu bộ lọc. *Extract*: xuất CSV kèm bộ lọc đang dùng. | Shneiderman 1996 | [KC] vừa |
| KPI phải có bối cảnh | 1–2 phép so sánh (mục tiêu, kỳ trước) và 2–5 dải định tính. Bullet graph tốt hơn gauge tròn vì độ dài đọc chính xác hơn góc. | Few, *Bullet Graph Design Spec* | [KC] cao |
| Chọn biểu đồ theo kiểu quan hệ | 7 loại: so sánh, chuỗi thời gian, xếp hạng, thành phần–tổng thể, độ lệch, phân phối, tương quan. Chuỗi thời gian dùng đường, trục thời gian nằm ngang. | Few 2004 | [KC] cao |
| Màu có lý do | Xám cho bối cảnh, một màu nhấn. ≤ 4–5 màu phân loại mỗi biểu đồ, áp theo thứ tự cố định. Cùng chỉ số thì cùng màu ở mọi tab. Pie ≤ 5 lát. | IBM; ONS; UK Analysis Function; Carbon | [KC] cao |
| Màu trạng thái cố định | Đỏ = lỗi, cam = cảnh báo nặng, vàng = cảnh báo, xanh lá = ổn. Không dùng các màu này cho dữ liệu phân loại thường. | Carbon | [KC] vừa |
| Không truyền nghĩa chỉ bằng màu | Cảnh báo cần cả màu, chữ và biểu tượng. Đồ họa tương phản ≥ 3:1, chữ ≥ 4,5:1. Ưu tiên nhãn trực tiếp hơn chú giải (legend). | WCAG 1.4.1/1.4.3/1.4.11 qua UK Analysis Function | [KC] cao |
| Tiêu đề nói dữ liệu, phạm vi, thời gian | Tiêu đề kết luận phải sinh từ dữ liệu, vì dashboard live có bộ lọc thay đổi. | UK checklist; IBM; hướng dẫn EU | [KC] cao |
| Hệ chữ và lưới cố định | Tham khảo ONS: tiêu đề 20 px, phụ đề 16 px, chữ biểu đồ ≥ 14 px (12 px cho small multiples). Lưới một chiều, xám nhạt, nằm sau dữ liệu. Trục phân loại không có vạch chia. | ONS Service Manual | [KC] vừa |
| Dark mode đảo thang tuần tự | Nền sáng: đậm nhất = lớn nhất. Nền tối: sáng nhất = lớn nhất. | Carbon | [KC] vừa |

**Bị bác (0-3):** "dashboard phải gói trong một màn hình". Dashboard nhiều tab vẫn hợp lệ, miễn là tab đầu làm tốt vai trò tổng quan.

**Chưa có nguồn kiểm chứng:** IBCS (ký hiệu AC/PY/PL, thang đo đồng nhất), vị trí bộ lọc, khi nào dùng bảng hay biểu đồ, kích thước lưới. Các đề xuất về những mảng này bên dưới đều ghi [SL].

---

## 3. Đối chiếu với dashboard hiện tại

### 3.1 Khung card: chưa thống nhất (ưu tiên cao nhất, dễ sửa)

| Hiện tại (ảnh 07/12) | Vấn đề |
|---|---|
| "Điểm cần chú ý" (Tổng quan) và "Tỷ lệ nghe máy thay đổi thế nào?" (Vận hành) đặt **"Cách đọc" phía trên tiêu đề** | Các card khác đặt "Cách đọc" dưới biểu đồ. Mắt phải đọc chú thích trước khi biết card nói gì. |
| Card thu gọn ("Chỉ số từng tài khoản ra sao?", "Cuộc gọi lỗi kỹ thuật…") đặt **dòng phạm vi trên tiêu đề** | Ngược với card mở. |
| "Điểm cần chú ý" ghi phạm vi **hai lần** (trái: `01/10 – 12/10 · tất cả tài khoản…`; phải: `01/10/2026 → 12/10/2026 · 6 tài khoản…`) | Thừa, hai định dạng ngày khác nhau. |
| Chân card có 3 tầng: "Cách đọc" (đoạn văn) → "Chú giải" (một nút nằm riêng một hàng, căn phải) → "Bảng số liệu" | Mỗi card tốn thêm khoảng 60–90 px. |
| Tiêu đề kép: tiêu đề câu hỏi + phụ đề kỹ thuật + dòng chú thích kỹ thuật, ví dụ "Cột = Tỷ lệ nghe máy • Hình thoi = …" | Ba dòng chữ trước khi tới dữ liệu. |

**Đề xuất khung chuẩn** [KC cho thành phần, SL cho thứ tự cụ thể]:

```
┌──────────────────────────────────────────────────────────┐
│ Tiêu đề câu hỏi (16–17 px, đậm)               [⋯] [⤢]  │
│ Phụ đề kỹ thuật · 01/10–12/10 · 6 TK · Gọi ra · 8.000 cuộc │  ← 1 dòng, 12–13 px, xám
│ (tùy chọn) Câu kết luận sinh tự động, ví dụ             │
│ "Viettel thấp nhất: 52,1%, kém TB 2,4 điểm"             │
│                                                          │
│                [ BIỂU ĐỒ – nhãn trực tiếp ]              │
│                                                          │
│ ⓘ Cách đọc   ·   Chú giải   ·   ▸ Bảng số liệu (6)  ⤓CSV │  ← 1 hàng
└──────────────────────────────────────────────────────────┘
```

- "Cách đọc" thành nút (popover hoặc mở rộng tại chỗ), không hiện sẵn cả đoạn. Card nào cũng có "Cách đọc" nên hiện sẵn chỉ tốn chỗ.
- Nút "Chú giải" chuyển vào chung hàng chân.
- `[⋯]` gom: tải PNG, xuất CSV, "Giải thích bằng AI", phóng to. Đây là các mục báo cáo đánh giá ghi là còn thiếu.
- Gom một hàm dựng khung để mọi card, kể cả card thu gọn, đi cùng một đường.

### 3.2 Lưới và kích thước

- Tab Chất lượng: hai card nửa cột cao lệch nhau, card trái cao hơn khoảng 40 px. Tab Tổng quan: card bullet "Tỷ lệ nghe máy khi đổ chuông" trống khoảng 40% chiều cao.
- **Đề xuất [SL]:** lưới 12 cột, chỉ 3 cỡ card: `full` (12), `half` (6), `third` (4). Card cùng hàng dùng `align-items: stretch`; vùng vẽ có chiều cao cố định theo cỡ, ví dụ full 360 px, half 320 px, third 240 px. Chân card neo đáy. Phần chiều cao này liên quan tới 3 lớp kiểm soát cỡ card đã ghi trong bộ nhớ dự án (CSS `!important` / `normalizeChartHeight` / span lưới / margin Plotly), nên phải sửa ở **một** nơi.
- Ô KPI "Trung vị RN: —" và "Chuỗi lỗi dài nhất: 0" chiếm chỗ ngang hàng với chỉ số chính, dù hiện không có dữ liệu. Nên ẩn ô khi không có dữ liệu, hoặc chuyển sang nhóm Chẩn đoán kỹ thuật.

### 3.3 Hàng KPI Tổng quan

Hiện có 4 KPI chính, thanh trạng thái và 6 KPI phụ. Thiết kế đã gọn, nhưng **không ô nào có so sánh**. Trong khi đó tab Vận hành đã tính mức đổi ("▲ 0,3 điểm %") và Tổng quan đã có vùng `overviewComparison`.

**Đề xuất [KC]:**

```
┌ Tỷ lệ nghe máy ──────────┐
│ 54,5%        ▼ 0,8 điểm  │  ← mức đổi so với kỳ trước, màu theo TỐT/XẤU, không theo lên/xuống
│ ▁▂▃▂▃▅▃▂▂▁▂  (sparkline 12 ngày, điểm cuối tô đậm)
│ mục tiêu 55% ▏            │  ← nếu có cấu hình mục tiêu
└──────────────────────────┘
```

- Màu mức đổi theo **ý nghĩa**: tỷ lệ lỗi tăng là đỏ, tỷ lệ nghe máy tăng là xanh. Đi kèm mũi tên và chữ, không chỉ màu (WCAG 1.4.1).
- Khi kỳ trước thiếu dữ liệu, ghi "chưa đủ kỳ trước", không để trống.
- Sparkline không có trục và lưới, chỉ một nét xám, điểm cuối mang màu nhấn (nguyên tắc data-ink của Tufte/Few) [SL cho chi tiết].

### 3.4 Thứ tự nội dung tab Tổng quan

Hiện tại: KPI → Điểm cần chú ý → donut trạng thái (trùng thanh KPI) → bullet nghe máy khi đổ chuông (trùng KPI) → donut chiều gọi (kiểm tra chất lượng dữ liệu) → phút theo ngày → phút theo tài khoản.

**Đề xuất** (bám "chú ý → xu hướng → ở đâu"):

| Hàng | Nội dung | Cỡ |
|---|---|---|
| 1 | KPI có so sánh (3.3) | full |
| 2 | **Cần chú ý**: chỉ các mục Theo dõi/Nghiêm trọng, mỗi mục một dòng có nút dẫn tới card liên quan | full |
| 3 | **Xu hướng**: tỷ lệ nghe máy và số cuộc theo ngày (đường, cùng trục x) · phút theo ngày | half · half |
| 4 | **Ở đâu**: bảng tài khoản (cuộc, % nghe máy kèm thanh trong ô, Δ so với kỳ trước, sparkline) · sức khỏe CID | 8 · 4 |

- Bỏ khỏi Tổng quan: donut trạng thái, bullet (đã có trong KPI), donut chiều gọi (chuyển sang Chẩn đoán kỹ thuật vì đây là kiểm tra dữ liệu).
- "Vấn đề tập trung ở đâu?" hiện là danh sách chữ thuần. Nên đổi thành bảng có cột so sánh: cùng không gian nhưng đọc được xếp hạng [SL].

### 3.5 Menu và nhóm tab

Tên tab hiện chưa khớp nội dung. "Vận hành" chứa các báo cáo theo thời gian. "Dữ liệu & Tài khoản" chứa danh sách cảnh báo, Gateway và tài khoản. Danh sách cảnh báo lại trùng với Tổng quan.

**Đề xuất [SL, dựa trên nguyên tắc tổng quan → chi tiết đã KC]:**

```
Báo cáo
  Tổng quan                 ← quản lý/khách hàng
  Chất lượng kết nối        (nhà mạng, đầu số, nguyên nhân lỗi)
  Theo thời gian            (ngày, khung giờ vàng, đồng thời, phễu)
  Tài khoản                 (bảng tài khoản, so sánh, cảnh báo đầy đủ)
  Cước phí
  Vòng đời CID
Chẩn đoán kỹ thuật          ← vận hành; có thể ẩn với tài khoản khách hàng
  Gateway & tuyến
  RN / chuỗi lỗi
  Chất lượng dữ liệu        (chiều gọi, số đích lỗi/lặp, mẫu 50.000 dòng)
Hệ thống
  Cài đặt
```

Sidebar đã chia hai nhóm "Báo cáo / Hệ thống", nên chỉ cần thêm một nhóm. Chế độ nhiều người dùng đã có phân quyền theo người dùng, nên có thể ẩn nhóm "Chẩn đoán kỹ thuật" theo vai trò.

### 3.6 Từng biểu đồ: lệch nguyên tắc

| Card | Hiện tại | Đề xuất | Căn cứ |
|---|---|---|---|
| Tỷ lệ nghe máy thay đổi thế nào? | Hai trục y: trái 50–80%, phải "% gọi lại" 0–100% | Tách "% gọi lại" thành biểu đồ nhỏ bên dưới, dùng chung trục x | [SL] trục kép dễ đọc nhầm |
| Phút gọi theo ngày | Mỗi đoạn cột có nhãn xoay dọc kiểu "1.197,0" | Bỏ nhãn trong cột, chỉ ghi tổng trên đỉnh, không thập phân | data-ink [KC] |
| Khung giờ vàng (heatmap) | Giờ 0–6 và 21–23 trống, chiếm khoảng 40% chiều ngang | Cắt về khung giờ có dữ liệu | data-ink [KC] |
| Lỗi tập trung ở đâu? (heatmap 2×3) | Thang 0–100%, mọi ô cùng một sắc đỏ, không phân biệt được | Thang theo dải thực (min–max), ghi số trong ô; chỉ 6 ô thì dùng bảng có tô nền | [KC] màu có lý do |
| Trạng thái theo đầu số / nhà mạng | Cột 100% xếp chồng, chú giải 5 mục phía trên, thứ tự chú giải khác thứ tự chồng | Thanh ngang sắp theo % nghe máy, nhãn trực tiếp; chú giải cùng thứ tự với chồng cột | [KC] nhãn trực tiếp, xếp hạng |
| Tài khoản nào hiệu quả? | Hai trục x (trên/dưới, cùng 0–100%) có nhãn khác nhau; màu cột nhạt dần theo hạng mà không mang nghĩa | Một trục; cột một màu, chỉ tô nhấn tài khoản dưới trung bình; hình thoi có nhãn trực tiếp | [KC] màu có lý do |
| Đồng thời theo thời gian | Đường "gai" dày đặc khi xem nhiều ngày | Đỉnh theo ngày (cột hoặc đường) và vạch khuyến nghị số kênh; chi tiết theo phút để khi phóng to | đã nêu trong báo cáo đánh giá |
| Màu trạng thái trên KPI | "CID bị khóa" và "Lỗi" là hai sắc đỏ gần nhau; "Lỗi ngoài hệ thống" màu tím | Đỏ chỉ cho Lỗi. CID bị khóa: đỏ sẫm, hoặc cùng tông đỏ có hoa văn. Lỗi ngoài hệ thống: xám ấm | [KC] màu trạng thái, ≤ 5 màu |
| Danh sách cảnh báo (Dữ liệu & TK) | 4 dòng "Ổn" cao bằng dòng cảnh báo | Gom thành một dòng "4 kiểm tra ổn ▸" | tổng quan trước [KC] |

### 3.7 Chữ và số

- Chữ biểu đồ mặc định 12 px (`V2_0_Call_Dashboard_MPT.html:3005`). Có chỗ 10–11 px: nhãn trục nguyên nhân `:1787`, chú thích mục tiêu `:3981`, nhãn đường `:3979`. ONS đặt tối thiểu 14 px. Nên **nâng mặc định lên 13 px và cấm dưới 12 px**, kiểm bằng test giống cách đã cấm token màu.
- Trục số chưa có dấu chấm phân cách (2000, 3500), trong khi KPI ghi 8.000. Đặt `separators:',.'` trong theme Plotly chung để khớp `UIFormat`.
- Thập phân: phút và cuộc hiển thị số nguyên; phần trăm 1 chữ số.

---

## 4. Lộ trình gợi ý

| Đợt | Nội dung | Phạm vi mã | Kiểm tra |
|---|---|---|---|
| **A. Khung và lưới** | 3.1, 3.2, 3.7 | `dashboard.css`, hàm dựng card, theme Plotly | `node tests/ui/snap.mjs` (light + dark), axe |
| **B. Tổng quan** | 3.3, 3.4: KPI có so sánh và sparkline, sắp lại hàng, bỏ card trùng | Tab Tổng quan, `overviewComparison` | Thêm test UI so sánh KPI |
| **C. Menu** | 3.5: đổi tên tab, thêm nhóm Chẩn đoán kỹ thuật, ẩn theo vai trò | `tabsBar`, `data-tab`, `users.rs` | Test lọc theo người dùng |
| **D. Từng biểu đồ** | 3.6 | Từng hàm vẽ | Baseline ảnh |

Đợt A độc lập và có tác dụng thấy ngay trên mọi tab, nên làm trước.

**Đợt A đã làm (08/12/2026):**
- `reportHeadingAnchor` đặt phạm vi và Cách đọc ngay dưới tiêu đề; bảng thu gọn hiện phạm vi trong summary.
- Card biểu đồ có `.report-foot` (Cách đọc · Chú giải) neo đáy.
- `#reportGrid` dùng `align-items:stretch`.
- Chữ biểu đồ mặc định 13 px, sàn 12 px (`MIN_CHART_FONT`); trục tách nghìn (`separatethousands`); nhãn trong cột dưới 11 px tự ẩn (`uniformtext`).
- Bỏ số trong từng đoạn cột phút theo ngày.
- Kiểm tra mới trong `tests/ui/report-logic.mjs`.

Đã biết: khi mở "Bảng số liệu" ở một card nửa cột, card cạnh nó cao theo và hàng chân của card đó xuống đáy.

**Đợt B đã làm (08/12/2026):**
- 4 ô KPI chính có sparkline theo ngày (`renderKpiTrends`, lấy `callDistOf().byDay` và `minutesPerDay`).
- Mức đổi so với kỳ trước (`setKpiDeltas`) thay cho hàng so sánh riêng. Tỷ lệ tăng tô xanh, giảm tô đỏ; tổng cuộc và phút trung tính. Luôn kèm mũi tên và chữ.
- "Vấn đề tập trung ở đâu?" thành bảng: cuộc, % nghe máy có thanh, lỗi, Δ nghe máy so với kỳ trước.
- Tổng quan: `REPORT_LAYOUT.overview` = Điểm cần chú ý → phút theo ngày · phút theo tài khoản. Donut, bullet và chiều gọi chuyển xuống "Hiển thị thêm". `REPORT_ORDER_VERSION` đã tăng.
- Sửa lỗi có sẵn: khi mở bằng `?csv=`, card của tab đầu bị ẩn sau trạng thái rỗng lúc khởi động. `syncGlobalEmptyState` nay hiện lại card qua `applyTabCardVisibility`.

Chưa làm: sparkline theo từng tài khoản trong bảng (cần thêm phép tính theo ngày cho từng tài khoản). Đợt B và C chỉ đổi nơi đặt card, không đổi công thức trong `dashboard-core.js`.

**Đợt C đã làm (08/12/2026), chưa có phân quyền theo vai trò:**
- Đổi tên tab theo câu hỏi: Chất lượng kết nối, Theo thời gian, Tài khoản. Tên trong ô tìm báo cáo và trong báo cáo vận hành xuất ra cũng đổi theo.
- Thêm nhóm sidebar "Chẩn đoán kỹ thuật" với tab mới `diag` ("Gateway, RN & dữ liệu"). Tab này gồm ba nhóm: Gateway & tuyến (gồm cả Gateway theo tài khoản và đối soát khoá), Số ngẫu nhiên (RN), Chất lượng dữ liệu.
- Tab Tài khoản còn: Cần xử lý → Hiệu suất tài khoản → Tra cứu cuộc gọi.
- `diag` dùng chung phần cube `advanced` và `renderAdvancedTab` (`TAB_RENDER_ALIAS`), nên không tính thêm lần nào.
- Tab `diag` mặc định hiện 4 card xem nhanh, một card mỗi nhóm. Nút "Hiển thị thêm" không còn đếm card đang ẩn vì chưa gán Gateway.
- Chế độ "Xem như khách hàng" ẩn cả nhóm này, vì mọi card trong đó là card nội bộ. `REPORT_ORDER_VERSION` đã tăng.

Chưa làm: ẩn nhóm "Chẩn đoán kỹ thuật" theo vai trò người dùng (`users.rs`). Biểu đồ chuỗi lỗi vẫn ở tab Chất lượng kết nối, vì nó do `renderQualityTab` vẽ.

**Đợt D đã làm (08/12/2026), theo bảng 3.6:**
- Tỷ lệ nghe máy theo thời gian: "% gọi lại" chuyển sang ô nhỏ bên dưới, dùng chung trục ngày/giờ; bỏ trục y bên phải.
- Phút gọi theo ngày: đã làm ở đợt A.
- Khung giờ vàng: trục giờ chỉ trải trên các giờ có ô đủ 30 cuộc.
- Lỗi tập trung ở đâu: thang từ 0 tới giá trị lớn nhất (làm tròn lên 10%), có số % trong từng ô, bỏ tên trục y vốn đè lên nhãn.
- Trạng thái theo đầu số / nhà mạng: thanh ngang sắp theo % nghe máy giảm dần (riêng đầu số: 08/12 trả lại cột đứng như bản cũ và mã gốc `_092`, `vbn_vt`… theo yêu cầu). Nghe máy đứng đầu thanh, chú giải cùng thứ tự với các đoạn. Chiều cao theo số thanh (`stackBarHeight`, `data-plot-height`).
- Tài khoản nào hiệu quả: một trục; cột một màu, cột cam là tài khoản dưới trung bình. Bỏ tên trục x vốn đè lên dòng Cách đọc.
- Đồng thời: khi xem nhiều ngày, mỗi cột là đỉnh của một ngày (kèm giờ đạt đỉnh); xem một ngày vẫn là đường theo từng thời điểm.
- Màu trạng thái: đỏ chỉ dành cho Lỗi. CID bị khóa dùng đỏ sẫm, Lỗi ngoài hệ thống dùng xám ấm (nâu), ở cả hai theme (`--mac-st-cidblocked`, `--mac-st-nonsystem`).
- Danh sách cảnh báo: các kiểm tra "Ổn" gom thành một dòng thu gọn "Ổn · N kiểm tra không có vấn đề" (`alertItemsHtml`).
- Kiểm tra mới trong `tests/ui/report-logic.mjs`: trục giờ được cắt, dòng "Ổn" được gom.

Chưa làm: hình thoi trên biểu đồ tài khoản chưa có nhãn trực tiếp (chỉ có khi rê chuột), và chưa có vạch khuyến nghị số kênh trên biểu đồ đồng thời (chưa có công thức số kênh trong cube).

---

## 5. Giới hạn

- Phần lớn bằng chứng là hướng dẫn chuyên gia và style guide chính thức (Few, Shneiderman, IBM Carbon, ONS, UK Analysis Function), không phải thí nghiệm có đối chứng.
- Các con số cụ thể (4 hay 5 màu, 14 px, mã hex) là quy ước riêng của từng hệ thống. Nên chọn một hệ thống và theo nhất quán.
- Ảnh đối chiếu dùng dữ liệu giả lập 8.000 cuộc, 6 tài khoản, nên không có gọi lại, RN và lịch sử khóa CID. Tab CID chưa được đối chiếu bố cục.

## Nguồn

- Shneiderman, B. (1996). *The Eyes Have It*: <https://webspace.science.uu.nl/~telea001/uploads/VACourse/Shneiderman96.pdf>
- Few, S. (2007). *Why Most Dashboards Fail*: <https://blogs.ischool.berkeley.edu/i247s13/files/2013/02/WhyMostDashboardsFail.pdf>
- Few, S. (2004). *Eenie, Meenie, Minie, Moe: Selecting the Right Graph*: <https://online225.psych.wisc.edu/wp-content/uploads/225-Master/225-UnitPages/Unit-12/Few_PerceptualEdge_2004.pdf>
- Few, S. *Bullet Graph Design Specification*: <https://www.telerik.com/docs/default-source/blogs-docs/bullet_graph_design_spec-pdf>
- IBM Design Language – Data visualization basics: <https://www.ibm.com/design/language/data-visualization/design/basics/>
- Carbon – Color palettes: <https://carbondesignsystem.com/data-visualization/color-palettes/>
- ONS Service Manual – Colours: <https://service-manual.ons.gov.uk/data-visualisation/colours/using-colours-in-charts>; Typography: <https://service-manual.ons.gov.uk/data-visualisation/build-specifications/typography>; Chart elements: <https://service-manual.ons.gov.uk/data-visualisation/build-specifications/chart-elements>
- UK Analysis Function – Colours in charts: <https://analysisfunction.civilservice.gov.uk/policy-store/data-visualisation-colours-in-charts>; Charts checklist: <https://analysisfunction.civilservice.gov.uk/policy-store/charts-a-checklist>

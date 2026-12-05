# Review UI/UX và phương án giao diện lai macOS — MPT Call Dashboard

Ngày 04/12/2026. Nguồn: chạy `tests/ui/snap.mjs` (8.000 cuộc gọi giả lập, 7 tab, 1440/1024/600 px, sáng + "tối"), axe WCAG 2.1 AA, đọc `dashboard.css` + `V2_0_Call_Dashboard_MPT.html`, đối chiếu bộ quy tắc ui-ux-pro-max (style *Apple Native Experience*, *Data-Dense Dashboard*) và Apple Human Interface Guidelines (macOS).

Mockup hướng thiết kế: [`docs/macos-mockup.html`](macos-mockup.html) (mở trực tiếp bằng trình duyệt, có nút đổi sáng/tối). Ảnh: [sáng](macos-mockup-light.png), [tối](macos-mockup-dark.png).

---

## 1. Hiện trạng: điểm tốt cần giữ

- axe: **0 lỗi** trên cả 10 màn hình/trạng thái. Bàn phím, focus, `aria-*` đã được làm kỹ từ đợt UX-00 → UX-35.
- Kiến trúc thông tin đúng: sidebar theo nhóm báo cáo, một hành động chính **Cập nhật**, bộ lọc thành chip, card có tiêu đề dạng câu hỏi ("Nhà mạng nào kết nối tốt nhất?"), dòng phụ `ngày · số cuộc`.
- Định dạng số vi-VN thống nhất qua `UIFormat`, có skeleton và empty state.

→ Phần cần đổi chủ yếu là **ngôn ngữ hình ảnh và khung cửa sổ**, không phải luồng nghiệp vụ.

## 2. Vấn đề tìm thấy (xếp theo mức độ)

| # | Mức | Vấn đề | Bằng chứng |
|---|---|---|---|
| 1 | Cao | **Không có chế độ tối thật.** `body.adw.dark` có 0 rule, không chỗ nào bật class `dark`. Không theo `prefers-color-scheme`. Lựa chọn "Tối" trong Cài đặt chỉ đổi bảng màu biểu đồ. `docs/ui-guidelines.md` mô tả sai điều này. | Ảnh `dark-*.png` giống hệt `light-*.png` |
| 2 | Cao | **Khung cửa sổ tốn 137 px chiều cao** (headerbar 76 + filterbar 61). macOS gộp tiêu đề, bộ lọc, tìm kiếm và hành động vào **một toolbar thống nhất ~52 px**. | `light-overview.png` |
| 3 | Cao | **Nợ CSS lớn, khó đổi giao diện:** 180 token đặt tên theo giá trị hex (`--ux-color-2563eb`), 1.117 rule `body.adw …` ghi đè lớp cũ, 24 `style=""` inline, bán kính bo góc lẫn lộn 3/4/6/7/8/9/10/12/14 px. | `dashboard.css` |
| 4 | TB | **Trộn 5 họ font:** Inter, Ubuntu Sans, Georgia (số KPI, tiêu đề empty state), Gilroy (không có file), Segoe UI. | `dashboard.css:181,1144,1165,1598` |
| 5 | TB | **Chevron của nút lọc là ký tự "v"** lệch xuống dưới đường chữ, trông như lỗi. | thanh lọc mọi tab |
| 6 | TB | **Tiêu đề viết HOA toàn bộ** ("BẢNG ĐIỀU KHIỂN CUỘC GỌI MPT", "TỔNG QUAN CUỘC GỌI", "TÀI KHOẢN CẦN TẢI"). macOS dùng sentence case, chữ HOA làm tiếng Việt có dấu khó đọc. | header, KPI, popover |
| 7 | TB | **Nút ☰ hamburger** là mẫu của web/mobile. Trên desktop là nút "…" (More) ở toolbar hoặc menu. | header |
| 8 | TB | **Cài đặt** lồng 3 lớp: card trong main → danh mục → panel có `▼ Giao diện` → hộp xám rỗng 80 px. Phải bấm **Lưu giao diện**. macOS: Settings dạng sidebar + nhóm form, **áp dụng ngay**. | `light-settings.png` |
| 9 | TB | **Card rỗng chiếm chỗ:** tab Dữ liệu & Tài khoản có card "Tổng quan vận hành", "Hiệu suất Account" chỉ có tiêu đề. | `light-advanced.png` |
| 10 | Thấp | Nút kéo (⋮⋮) luôn hiện ở góc mọi card → nhiễu. macOS chỉ hiện điều khiển phụ khi hover. | mọi card |
| 11 | Thấp | Chú thích dưới sidebar ("Đang hiển thị 4/12 báo cáo • Các báo cáo còn lại ở nút…") là thông tin trạng thái đặt sai chỗ. | sidebar |
| 12 | Thấp | Biểu đồ: heatmap giờ để trống vùng 0–7h không chú thích; biểu đồ tải đồng thời quá dày (1.731 điểm) nên khó đọc; màu trạng thái chưa có biến thể tối. | `light-time-1024.png` |
| 13 | Thấp | Màu cam Ubuntu `#C2410C` dùng cho cả nút chính, mục chọn, link, ô chọn trong Settings → không còn phân biệt "hành động" với "đang chọn". | toàn app |

## 3. Nguyên tắc "lai macOS" áp dụng cho app này

App chạy trên **Windows** (cửa sổ Edge/Chrome `--app` trong bản Rust). Vì vậy "lai" nghĩa là:

- **Lấy từ macOS:** bố cục cửa sổ (sidebar + toolbar thống nhất + nội dung), hệ màu ngữ nghĩa (label/secondaryLabel/separator/accent), thang chữ, điều khiển (segmented control, switch, search field, popover có mũi tên, sheet), vật liệu sidebar mờ (vibrancy), tự theo chế độ sáng/tối của hệ điều hành.
- **Giữ của Windows / không giả mạo:**
  - **Không vẽ nút đèn giao thông (đỏ/vàng/xanh).** Thanh tiêu đề Windows vẫn có nút đóng/thu nhỏ thật; vẽ thêm bộ nút giả sẽ gây bấm nhầm.
  - Phím tắt hiển thị **Ctrl** (không phải ⌘).
  - **Font:** SF Pro và SF Symbols chỉ được cấp phép dùng trên nền tảng Apple, không được đóng gói vào app Windows. Dùng **font hệ thống** (`--font-ui`: SF trên macOS, Segoe UI Variable trên Windows), đúng nguyên tắc macOS "dùng font của hệ thống", không phải tải hay đóng gói file. Icon giữ cơ chế `mask` + `currentColor` sẵn có.
- **Giữ ràng buộc dự án:** offline, vanilla JS, Plotly 2.24.2, không đổi id DOM, chữ tối thiểu 12 px (macOS dùng caption 10–11 px, ở đây **không** theo), KPI không đổi.

## 4. Đặc tả hệ thống thiết kế

### 4.1 Màu ngữ nghĩa (token mới, alias cũ trỏ sang)

| Token | Sáng | Tối | Ghi chú / tương đương macOS |
|---|---|---|---|
| `--window` | `#F5F5F7` | `#1E1E1E` | windowBackgroundColor |
| `--sidebar` | `rgba(236,236,240,.78)` + `backdrop-filter: blur(20px) saturate(180%)` | `rgba(44,44,46,.72)` | vibrancy sidebar; có fallback màu đặc khi `prefers-reduced-transparency` |
| `--surface` | `#FFFFFF` | `#2A2A2C` | controlBackground / card |
| `--surface-2` | `#F2F2F7` | `#323234` | grouped secondary, hàng xen kẽ |
| `--label` | `#1D1D1F` | `#F5F5F7` | labelColor |
| `--label-2` | `#636366` (≥ 5:1 cả trên nền sidebar) | `#AEAEB2` | secondaryLabel. `#6E6E73` chỉ đạt 4,34:1 trên `#EDEDF0`; không dùng `#8E8E93` cho chữ |
| `--separator` | `rgba(0,0,0,.10)` | `rgba(255,255,255,.12)` | separatorColor |
| `--accent` | `#0071E3` (chữ trắng 4,7:1) | `#0A84FF` | controlAccent, cho nút chính và mục chọn |
| `--link` | `#0066CC` | `#409CFF` | linkColor |
| `--focus` | `rgba(0,113,227,.45)`, vòng 3 px | `rgba(10,132,255,.55)` | focus ring kiểu macOS |

Màu trạng thái lấy theo màu hệ thống Apple. **Màu nền/biểu đồ** dùng bản sáng, **chữ** dùng bản tương phản cao:

| Trạng thái | Fill sáng | Chữ sáng | Fill/chữ tối |
|---|---|---|---|
| Kết nối (`--st-connected`) | `#34C759` | `#1F7F38` (`#248A3D` chỉ 4,4:1) | `#30D158` |
| Không nghe (`--st-noanswer`) | `#FF9500` | `#C93400` | `#FF9F0A` |
| Hủy (`--st-cancelled`) | `#8E8E93` | `#636366` | `#98989D` |
| CID bị khóa | `#FF2D55` | `#D30F45` | `#FF375F` |
| Lỗi ngoài hệ thống | `#AF52DE` | `#8944AB` | `#BF5AF2` |
| Lỗi (`--st-fail`) | `#FF3B30` | `#D70015` | `#FF453A` |

Màu cam MPT `#E95420` chỉ còn ở **logo**, không dùng cho điều khiển.

### 4.2 Chữ (font hệ thống, thang theo macOS, tối thiểu 12 px)

| Vai trò | Cỡ/độ đậm | Dùng cho |
|---|---|---|
| Large Title | 26/700 | số KPI chính |
| Title 2 | 17/600 | tiêu đề trang/khu vực |
| Headline | 13/600 | tiêu đề card, mục sidebar đang chọn |
| Body | 13/400 | nội dung, nút, ô nhập |
| Callout/Subhead | 12/400 | dòng phụ, nhãn KPI, chú thích |
| Số liệu | `font-variant-numeric: tabular-nums` | mọi bảng/KPI |

Sentence case cho mọi tiêu đề. Bỏ Georgia, Gilroy, Ubuntu Sans.

### 4.3 Hình khối, khoảng cách, chuyển động

- Lưới 4 px. Bán kính chỉ có 3 mức: **6 px** (nút, ô nhập, mục sidebar), **10 px** (card, popover), **12 px** (sheet/dialog).
- Card: nền `--surface`, viền `0.5px` `--separator`, bóng `0 1px 2px rgba(0,0,0,.06)`. Không dùng bóng lớn.
- Nút: cao 28 px (vùng bấm thực ≥ 32 px với padding), primary = nền accent, secondary = nền trắng + viền, borderless cho hành động phụ trong toolbar.
- Chuyển động 150–250 ms `ease-out`. Popover/sheet trượt + mờ dần. Tôn trọng `prefers-reduced-motion` và `prefers-reduced-transparency`.

### 4.4 Bố cục cửa sổ

```
┌───────────────────────────────────────────────────────────────────────────┐
│ ▣ Cuộc gọi MPT     [01/10 – 12/10 ▾] [Tài khoản: Tất cả ▾] [Lọc ▾]  🔍 Tìm…  [⟳ Cập nhật ▾] ✦ … │ ← toolbar 52 px
├──────────────┬────────────────────────────────────────────────────────────┤
│ BÁO CÁO      │ Tổng quan                         Billing 01 · 8.000 cuộc   │ ← Title 2
│ ⌂ Tổng quan  │ ┌──────────┬──────────┬──────────┬──────────┐             │
│ ◔ Chất lượng │ │ Tổng cuộc│ Kết nối  │ ASR      │ Phút gọi │  KPI card   │
│ ◷ Vận hành   │ └──────────┴──────────┴──────────┴──────────┘             │
│ ▤ Dữ liệu    │ ┌─ Điểm cần chú ý ──────┐ ┌─ Sức khỏe CID ─────┐           │
│ ¤ Cước phí   │ │                        │ │                    │           │
│ ≡ Vòng đời   │ └────────────────────────┘ └────────────────────┘           │
│ HỆ THỐNG     │                                                            │
│ ⚙ Cài đặt    │                                                            │
│ ───────────  │                                                            │
│ ● Billing 01 │ ← chọn kết nối chuyển xuống chân sidebar                   │
└──────────────┴────────────────────────────────────────────────────────────┘
  sidebar 220 px, mờ           nội dung tối đa 1280 px, lề 24 px
```

- **Gộp headerbar + filterbar** thành một toolbar. Ô "Kết nối" chuyển xuống chân sidebar (giống ô chọn tài khoản trong Mail/Xcode), vì nó ít đổi.
- Nút **…** thay ☰. Nút ✦ (Trợ lý AI) mở **inspector** bên phải, như panel Inspector của Pages/Xcode.
- Sidebar có **tiêu đề nhóm** (BÁO CÁO / HỆ THỐNG, 11 px → giữ 12 px, `--label-2`). Mục chọn có nền accent, chữ trắng.
- Tiêu đề trang (Title 2) nằm đầu vùng nội dung, kèm tóm tắt phạm vi bên phải. Bỏ dòng chú thích ở chân sidebar.
- Điều khiển chuyển chế độ xem ("Theo ngày/giờ") đổi từ `<select>` sang **segmented control**.
- Card: nút kéo và menu card chỉ hiện khi hover/focus.
- **Cài đặt** theo kiểu System Settings: danh mục bên trái, bên phải là **nhóm form dạng hàng** (nhãn trái, điều khiển phải), checkbox bật/tắt đổi thành **switch**, **áp dụng ngay** (bỏ nút Lưu cho phần Giao diện; giữ nút Lưu cho form kết nối có mật khẩu).
- **Giao diện**: lựa chọn **Tự động / Sáng / Tối** (Tự động theo hệ điều hành), tách khỏi lựa chọn bảng màu biểu đồ.
- Dialog (tải, xác nhận) dùng **sheet** trượt xuống từ dưới toolbar.

### 4.5 Biểu đồ (Plotly)

- Một template Plotly đọc token CSS (`getComputedStyle`), dựng lại khi đổi sáng/tối: nền trong suốt, lưới `--separator`, chữ `--label-2` 12 px Inter, màu trạng thái theo bảng 4.1.
- Heatmap: hiện đủ 0–23h, ô không có dữ liệu tô `--surface-2` và ghi chú "không có cuộc gọi".
- Tải đồng thời: mặc định gộp theo 15 phút (đường + vùng max mờ), cho phép xem chi tiết.

## 5. Lộ trình triển khai

Mỗi đợt là một commit `ui(MAC-xx): …`, chạy `node --test tests/core.test.mjs` và `node tests/ui/snap.mjs --theme=light|dark`, KPI phải khớp `baseline/kpi.json`, axe 0 lỗi.

| Đợt | Nội dung | Phạm vi file | Rủi ro | Phụ thuộc |
|---|---|---|---|---|
| **MAC-01** Nền token ✅ | Thêm token mục 4.1–4.3, cho alias cũ (`--bg`, `--surface`, `--text`, `--accent`, `--st-*`…) trỏ sang. Font hệ thống thay Gilroy. | `dashboard.css` | Thấp | — |
| **MAC-02** Chế độ tối thật ✅ | `<html data-appearance>` đặt trước lần vẽ đầu (script trong `<head>`), theo `prefers-color-scheme` hoặc lựa chọn Tự động/Sáng/Tối lưu `localStorage['mpt.appearance']`. Không dùng class `.dark` vì toàn bộ lớp giao diện cũ viết `body.adw:not(.dark)`. | CSS, Cài đặt › Giao diện | Trung bình | 01 |
| **MAC-03** Khung cửa sổ ✅ | Toolbar thống nhất 52 px (bộ lọc trong `.hb-filters`), sidebar có nhóm + ô kết nối ở chân, nút …, chevron SVG, sentence case. Dưới 900 px bộ lọc xuống dòng thứ hai. | HTML header/sidebar, CSS | Trung bình (id DOM giữ nguyên, chỉ dời vị trí) | 01 |
| **MAC-04** Bộ điều khiển ✅ | Segmented control (`adwSegmented()`: Chế độ hiển thị, ASR theo ngày/giờ, Nhóm cước theo, CCU theo nhà mạng), switch trong Cài đặt, popover có mũi tên, dialog thành sheet trượt từ dưới toolbar, bảng xen kẽ màu hàng. Button/search field đã làm ở MAC-01/03. | CSS + vài chỗ HTML | Thấp | 01 |
| **MAC-05** Trang ✅ | Settings kiểu System Settings: nhóm hàng, Giao diện áp dụng **và lưu** ngay (trước đây nút "Lưu giao diện" không lưu gì), màu tùy chỉnh chỉ hiện khi bật. Tiêu đề nhóm báo cáo thành tiêu đề mục thay vì card rỗng. Nút kéo card chỉ hiện khi hover/focus. KPI Overview giữ nguyên (đã đúng từ MAC-01). | HTML/JS giao diện | Trung bình | 03, 04 |
| **MAC-06** Biểu đồ ✅ | `adwDarkPlot()` trong lớp bọc Plotly đổi màu ghi cứng cho nền sáng sang nền tối; `CHART_SCALES` có thang tối; ô trống heatmap tô `--surface-2`; tải đồng thời vẽ 600 mốc bao trên thay vì 1.800. Chưa làm: gộp 15 phút + vùng max cho tải đồng thời. | JS vẽ biểu đồ | Trung bình (kiểm memory *chart-sizing-authorities*) | 02 |
| **MAC-07** Dọn nợ CSS ✅ | Bỏ hết token `--ux-color-<hex>`: màu biểu đồ thành token theo vai trò (`--chart-cat-*`, `--chart-bright/pastel/deep-*`, `--chart-volume-*`, `--chart-fail-*`, `--chart-connect-*`, `--chart-rank-*`, `--chart-p50/p90/p95`…, giữ nguyên giá trị); màu giao diện ghi cứng chuyển sang `--text*`/`--surface*`/`--border`/`--st-*`/`--accent*`; in/PDF dùng `--paper-*`, toast dùng `--toast-*`. Xóa 41 khai báo biến chết và dòng `:root` cũ. Style inline 24 → 8 (còn lại là độ rộng động, nền chú giải, markup tiêu đề Plotly), thay bằng class `tone-bad/warn/good/dim`, `cell-strong`. **Chưa làm:** gộp toàn bộ ~1.200 rule `body.adw` với rule cũ (rủi ro cao, không kiểm hết được bằng oracle computed style).

Thứ tự đề xuất: 01 → 02 → 03 → 04 → 05 → 06 → 07. Riêng 01+02+03 đã tạo ra ~80% khác biệt nhìn thấy được.

## 6. Quyết định cần anh chốt

1. Màu nhấn: **xanh hệ thống Apple `#0071E3`** (đúng chất macOS) hay giữ **cam MPT** làm accent trên nền macOS?
2. Chuyển ô **Kết nối** xuống chân sidebar: đồng ý không?
3. Phần **Giao diện** áp dụng ngay, bỏ nút Lưu: đồng ý không? (đã làm ở MAC-05)

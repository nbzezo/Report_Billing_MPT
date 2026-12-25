# Quy ước giao diện MPT Call Dashboard

Tài liệu này là điểm tham chiếu ngắn cho mọi thay đổi UI sau đợt cải tổ UX-00 → UX-35. Logic nghiệp vụ vẫn nằm trong `dashboard-core.js`; giao diện không được tự tạo một công thức KPI thứ hai.

## Token

- Dùng token trong `dashboard.css`, không thêm mã màu trực tiếp nếu đã có token tương ứng.
- Nền dùng `--bg`, `--surface`, `--surface-2`; chữ dùng `--text`, `--text-2`; đường phân cách dùng `--border`/`--divider`.
- Hệ màu theo macOS (xem `docs/macos-redesign-plan.md` §4): `--accent` `#0071E3` cho hành động và mục chọn, `--accent-text` cho chữ/link (không dùng `--accent` làm màu chữ: trượt AA ở chế độ tối), `--brand` (cam MPT) chỉ cho logo. Font: `--font-ui` (font hệ thống).
- Tên token theo vai trò, không theo mã màu (không tạo lại kiểu `--ux-color-<hex>`; test chặn). Biểu đồ: `--chart-cat-1..8` (phân loại), `--chart-bright/pastel/deep-1..10` (bộ màu trong Cài đặt), `--chart-volume-0..3`, `--chart-fail-0..1`, `--chart-connect-0..1`, `--chart-rank-1..4`, `--chart-p50/p90/p95`; đọc bằng `uiColor('--chart-…')` lúc vẽ.
- Bản in/PDF dùng `--paper-*` (luôn nền trắng, không theo chế độ tối); toast dùng `--toast-*`.
- Ô bảng/số liệu tô theo ý nghĩa bằng class `tone-bad`, `tone-warn`, `tone-good`, `tone-dim` (+ `cell-strong` cho chữ đậm), không viết `style="color:…"` trong chuỗi HTML. Chỉ để style inline cho giá trị động (độ rộng thanh, màu chú giải theo dữ liệu).
- Trạng thái nghiệp vụ dùng `--st-connected`, `--st-noanswer`, `--st-cancelled`, `--st-fail`. Không dùng màu phân loại để thay cho ý nghĩa tốt/xấu.
- Cỡ chữ tối thiểu 12 px. Các phần tử tương tác phải có `:focus-visible` và vùng bấm tối thiểu phù hợp màn hình cảm ứng.

## Thành phần và bố cục

- Một màn hình chỉ có một hành động chính nổi bật. Trên Dashboard đó là **Cập nhật**.
- Bộ lọc thường dùng nằm trên thanh lọc; bộ lọc ít dùng nằm trong **Bộ lọc khác**. Bộ lọc đã áp dụng phải hiện thành chip và có thể xóa.
- Mỗi tab mở mặc định 4–6 báo cáo quyết định. Phần còn lại dùng `report-more-toggle` với nhãn **Hiển thị thêm N báo cáo**.
- Ngoại lệ: tab **Chất lượng kết nối** hiện đủ 13 báo cáo, chia 4 nhóm (`ADVANCED_TIER_GROUPS`, `tab:'quality'`) có lối tắt ở đầu tab. Phạm vi dữ liệu ghi một lần ở đầu tab; đầu thẻ (`quality-card`) chỉ có câu hỏi và một câu phụ (`setReportSub`); Cách đọc, bảng số liệu, CSV, PNG, Chú giải nằm trong nút "…". Biểu đồ đặt chiều cao tối thiểu bằng `plotBaseHeight`, thẻ cùng hàng tự cao bằng nhau và nối liền.
- Ngoại lệ: tab **Theo thời gian** chia 5 chủ đề (`TIME_THEMES`), mỗi lúc hiện một chủ đề nên không có "Hiển thị thêm". Dải đầu tab (`.time-nav`) ghi con số chính của từng chủ đề, mỗi chủ đề mở đầu bằng một câu kết luận (`TIME_THEME_TEXT`, lấy số từ `setTimeFact` do chính hàm vẽ điền). Báo cáo trùng nội dung nằm chung thẻ và khai ở `REPORT_CARD_ALIAS` để ô tìm báo cáo vẫn mở được theo tên cũ. Bộ chọn áp dụng cho cả chủ đề nằm ở đầu chủ đề (`data-time-controls`). Không dùng hai trục đứng trên một biểu đồ: tách thành các ô chồng nhau, chung trục ngang.
- Card báo cáo dùng tiêu đề là câu hỏi/kết luận ngắn và dòng phụ `ngày · số cuộc gọi`. Card rỗng phải nêu nguyên nhân và hành động tiếp theo.
- Nút hành động chính và các nút mở bộ lọc có biểu tượng: thêm class `btn-ico` (hoặc `btn-ico-inline` khi nhãn cần cắt bằng `text-overflow`) rồi khai báo `--btn-ico` trong `dashboard.css`. Icon vẽ bằng `mask` + `currentColor` nên nhãn do JS đặt lại bằng `textContent` không xóa mất icon.
- Khối chủ đề `body.adw:not(.dark)` có độ ưu tiên cao hơn phần Responsive. Khi đổi kích thước theo breakpoint, khai báo lại ở cuối `dashboard.css`, nếu không breakpoint sẽ bị chủ đề ghi đè.
- Chế độ tối dùng `html[data-appearance=dark]` (đặt bởi script trong `<head>`), **không** dùng class `.dark` trên body. Token tối nằm trong khối MAC-02 cuối `dashboard.css`; màu mới phải có giá trị cho cả hai chế độ.
- Dùng skeleton khi đọc lại dữ liệu đã lưu hoặc lọc; modal tiến độ chỉ dành cho quá trình tải/cập nhật có thể hủy.
- Bộ lọc nằm trên toolbar (`.hb-filters`); ô Kết nối ở chân sidebar. Ở 600 px, bộ lọc mở thành sheet và sidebar thành thanh điều hướng ngang. Không được tạo tràn ngang tài liệu.
- Tiêu đề viết sentence case, không `text-transform: uppercase`.
- `<select>` 2–4 lựa chọn đổi chế độ xem dùng segmented control: gọi `adwSegmented(select)`. Select vẫn nằm trong DOM (id, `.value`, listener `change` giữ nguyên); đổi `.value` bằng mã thì phải tự phát `change` để nút cập nhật.
- Bật/tắt trong Cài đặt là switch (checkbox gốc được vẽ lại bằng CSS). Cài đặt Giao diện áp dụng và lưu ngay (`mpt.appearance`, `mpt.chartColors`), không có nút Lưu; form có mật khẩu vẫn giữ nút Lưu.
- Điều khiển phụ của card (nút kéo) chỉ hiện khi hover/focus, luôn hiện trên màn hình cảm ứng. Tiêu đề nhóm báo cáo là tiêu đề mục, không phải card.
- Biểu đồ: lớp bọc `Plotly.react/newPlot` áp theme từ token. Ở chế độ tối, `adwDarkPlot()` tự đổi lưới, chữ xám đậm, nền trắng và nét quá tối (độ sáng < 0,18) sang màu hợp nền tối, nên biểu đồ mới không cần nhánh tối riêng. Thang heatmap dùng token một màu `--seq-0…5` (xanh) hoặc `--seqn-0…5` (xám), có giá trị riêng cho nền tối; ô trống của heatmap tô `--surface-2`.

## Thuật ngữ

- Dùng nhãn từ `UI_LABELS`; không viết biến thể riêng của trạng thái cuộc gọi.
- **Kết nối MPT**: cấu hình domain và thông tin đăng nhập.
- **Tài khoản cần tải**: phạm vi đồng bộ từ MPT.
- **Tài khoản đang xem**: phạm vi lọc trên dữ liệu đã tải. Hai phạm vi luôn độc lập.
- **Cập nhật**: tải dữ liệu từ MPT. Đổi bộ lọc chỉ đọc dữ liệu đã lưu.
- Số, phần trăm, thời lượng, tiền và ngày phải đi qua `UIFormat`.

## Accessibility và kiểm thử

- Popover/dialog/sheet mở bằng bàn phím, đóng bằng `Esc`, giữ focus bên trong khi phù hợp và trả focus về trigger.
- Không truyền nghĩa chỉ bằng màu. Icon trang trí dùng `aria-hidden="true"`; nút icon phải có tên truy cập.
- Trước khi merge, chạy:

```powershell
python -m unittest discover -s tests -v
node --test tests/core.test.mjs
node tests/ui/snap.mjs
```

`snap.mjs` đối chiếu KPI với `tests/ui/baseline/kpi.json`, chụp 7 màn hình và 1440/1024/600 px, chạy axe WCAG 2.1 A/AA. Chạy cả `--theme=light` và `--theme=dark` (mặc định chỉ light).

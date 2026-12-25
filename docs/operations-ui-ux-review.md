# Rà soát UI/UX báo cáo vận hành — 14/12/2026

Áp dụng [UI UX Pro Max](https://github.com/nextlevelbuilder/ui-ux-pro-max-skill/blob/main/.claude/skills/ui-ux-pro-max/SKILL.md). Tra cứu `error summary validation` và `dashboard data table navigation` trong bộ dữ liệu của skill; đối chiếu hướng dẫn accessibility, interaction và responsive trong quick reference. Giữ hệ thiết kế hiện có của dashboard.

## Vấn đề đã sửa

- Nút In/PDF trong iframe dùng onclick nhưng iframe chặn script: đưa thao tác in ra dashboard, ẩn nút không hoạt động trong khung xem; tệp HTML độc lập vẫn có nút in.
- Báo cáo dài thiếu điều hướng: thêm mục lục liên kết tới từng phần; bảng số liệu cuộn ngang được bằng bàn phím.
- Ngày không hợp lệ chỉ có thông báo chung: đánh dấu ô lỗi, thêm thông báo tồn tại trên trang, đưa focus vào thông báo sau khi tạo thất bại, có liên kết về các ô cần sửa.
- Sau một lần tạo thất bại, bản thành công trước đó bị khóa xuất: khôi phục thao tác xuất/in và ghi rõ đang giữ bản cũ.
- Đổi lựa chọn chưa tạo lại chưa rõ trạng thái: hiển thị thông báo phân biệt lựa chọn mới và bản đã tạo.
- Tiêu đề phần ở chế độ tối thiếu tương phản: dùng nền và chữ theo token; khi in chuyển nền sáng, chữ tối.
- Màn hình nhỏ: thu gọn các cột điều khiển, vùng chạm 44 px, giữ cuộn bảng/biểu đồ bên trong báo cáo.

## Kiểm chứng

- `python -m unittest discover -s tests -v`: 122 kiểm thử đạt.
- `node tests/ui/operations-report.mjs`: đạt; kỳ tùy chọn, biểu đồ so sánh, nội dung xuất khớp bản xem, đổi đối tượng xem.
- `node tests/ui/operations-cid.mjs`: đạt; lịch sử CID, độ phủ, bản xem/xuất.
- `node tests/ui/operations-ux.mjs`: đạt assertions; 2 theme × 6 độ rộng (320, 390, 600, 768, 1024, 1440 px), không tràn ngang trang hoặc iframe, nhập sai ngày, lỗi tạo báo cáo, nút in gọi đúng khung xem và giữ bản thành công trước đó.
- Axe trên form báo cáo: không có vi phạm WCAG 2 A/AA được công cụ phát hiện trong các cấu hình đã chạy. Bản HTML được kiểm tra nhãn SVG, đích mục lục và tương phản tiêu đề (>= 4.5:1). Đây không phải chứng nhận toàn bộ WCAG; lượt axe toàn văn quá chậm nên dùng các kiểm tra riêng nêu trên.
- Ảnh và kết quả máy đọc: `.cache/ops-ux-{light,dark}-{1440,390}.png`, `.cache/ops-ux-audit.json`.

Dùng dữ liệu mẫu và API giả lập. Không gọi dịch vụ AI hoặc đồng bộ MPT thật. Kiểm tra in tự động xác nhận lời gọi tới khung báo cáo; chưa kiểm tra hộp thoại máy in và PDF do người dùng lưu thực tế.

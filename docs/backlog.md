# Việc cần làm

## Biểu đồ giờ quay số theo hangupcause (ghi ngày 2026-12-06)

- Mục tiêu: với mỗi mã hangupcause, xem cuộc gọi hay rơi vào giờ nào trong ngày.
- Trục X: 0h–23h, lấy giờ từ `start_stamp`. Trục Y: số cuộc.
- Chọn mã bằng bộ lọc Hangupcause dạng thả xuống: mã xếp theo nhóm phân loại, có ô tìm kiếm, tick được cả nhóm. Mặc định chọn 3 mã lỗi (nhóm `Fail`, xem `FAIL_CAUSES` trong `rust/analytics-proto/src/rules.rs`) nhiều cuộc nhất.
- Có thêm bộ lọc Gateway và Đầu số CID (chọn nhiều, kết hợp theo kiểu "và"). Gateway có mục "Chưa map gateway".
- Mỗi mã một biểu đồ cột riêng, mỗi biểu đồ có trục Y riêng. Màu gắn với từng mã, bật hay tắt mã khác thì màu không đổi.
- Đầu mỗi biểu đồ ghi: số cuộc, % tỷ trọng, khung giờ cao điểm.
- Dùng chung 3 bộ lọc trên với biểu đồ phân bổ duration theo hangupcause.

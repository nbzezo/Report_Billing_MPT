# Thuật ngữ

| Thuật ngữ (bản cũ) | Nghĩa | Tên trong Rust |
|---|---|---|
| profile | Một bộ đăng nhập MPT (domain, tài khoản, mật khẩu đã mã hóa) | — |
| account (account_id) | Tài khoản khách hàng trên MPT; mọi CDR thuộc một account | `Table::account` |
| CDR / call record | Một dòng cuộc gọi trong `call_records` | một dòng của `table::Table` |
| connType | Phân loại cuộc gọi: Fail, CID_Blocked, Non-System Failure, No Answer, Cancelled, Connected, Unknown | `rules::Conn` |
| prefix | Nhóm đầu số gọi ra (_024, vbn_vt...) | `rules::map_prefix`, `rules::PREFIXES` |
| telco | Nhà mạng (đã chuẩn hóa bằng normalizeTelcoName) | `rules::normalize_telco` |
| CID | Số gọi ra (caller id), chuẩn hóa về dạng 0xxx | `rules::normalize_cid` |
| gateway / routing | Đường ra của CID, suy từ gateway_cids | `table::Gateway` |
| dataset | Toàn bộ dòng đã nạp + làm giàu cho một bộ lọc truy vấn | `dataset::Dataset` |
| cube | Bộ số tổng hợp gửi giao diện (buildCube + slimCubeForTransfer) | `cube::build` |
| bundle | cube + dòng xem trước + meta trong một lần gọi | lệnh `bundle` của `worker::Worker` |
| revision | Số phiên bản dữ liệu của profile (`data_revisions`) | — |
| CCU | Số cuộc gọi đồng thời | `cube::ccu` |
| retry pattern | Phân tích gọi lại sau khi lỗi/không nghe | `cube::retry` |

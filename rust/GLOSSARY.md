# Thuật ngữ

| Thuật ngữ (bản cũ) | Nghĩa | Tên trong Rust |
|---|---|---|
| profile | Một bộ đăng nhập MPT (domain, tài khoản, mật khẩu đã mã hóa) | `profiles::ProfileStore` (app) |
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
| revision | Số phiên bản dữ liệu của profile (`data_revisions`) | tăng trong `Store::ingest_csv`, `Store::cleanup` |
| CCU | Số cuộc gọi đồng thời | `cube::ccu` |
| retry pattern | Phân tích gọi lại sau khi lỗi/không nghe | `cube::retry` |
| SecretProtector | Mã hóa mật khẩu/khóa API: AES-256-GCM, khóa trong `config/secret.key`; đọc blob `dpapi:` cũ | `profiles::SecretProtector` |
| MptClient | Phiên cookie tới MPT; trang login HTTP 200 = phiên hết hạn | `mpt::MptClient` |
| export client | Máy khách MPT mới cho mỗi lần xuất (MPT giữ bộ lọc trong phiên) | `AppState::export_client` |
| sync mode | `auto` (ngày thiếu/cũ hơn 10 phút), `update` (mọi ngày chưa trọn), `force`, `none` | `sync::sync_calldata` |
| partition | (profile, phạm vi tài khoản, ngày) trong `sync_partitions`: running / complete / error | `Store::mark_sync_*`, `Store::stale_days` |
| direction mode | `native` (CSV có cột chiều gọi) hoặc `split` (tải riêng outbound=1/2 rồi gắn nhãn) | `MptState::direction_modes` |
| gateway map | routing_id <-> account_id do người dùng gán (`gateway_mappings`) | `gateway::GatewayStore` |
| CID event | Một dòng Block/Reactive từ `routing/reports`, cache theo ngày | `cid_events::EventCache` |
| feature (AI) | summary / explain / chat / riskReport: bật tắt riêng, chọn provider riêng | `llm::LlmConfig::resolve` |
| presentation | Câu trả lời AI dựng thành khối (section/table/kpis...) cho giao diện | `llm::structured_presentation` |
| analysis_result | Kết quả tính sẵn của phân tích rủi ro (gửi AI viết nhận xét) | `risk::run_analysis` |
| backtest call_fail | Thử cảnh báo "x lỗi liên tiếp" có báo trước khóa số trong W phút không | `risk::backtest` |

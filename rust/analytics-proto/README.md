# analytics-proto — `analytics-worker.js` viết lại bằng Rust

Tiến trình phân tích thay cho `analytics-worker.js` (Node): **cùng giao thức** (mỗi dòng stdin một
JSON `{id, op, dbPath, params, datasetKey, datasetBaseKey, …}`, mỗi dòng stdout `{id, result}` hoặc
`{id, error}`) và **cùng kết quả** với `dashboard-core.js`. Dữ liệu nằm trong bảng theo cột (chuỗi
lặp lại lưu một lần, mốc thời gian dạng số) nên tốn ít RAM hơn nhiều. Chưa nối vào ứng dụng (bước 2).

Lệnh hỗ trợ: `cube`, `bundle`, `detail` (SQL trực tiếp, hoặc trên dataset khi lọc theo gateway),
`billing`, `billingDetail`, `invalidate`; cache dataset / cube / cước như bản Node, kể cả vá khoảng
ngày vừa đồng bộ (`refreshFrom`/`refreshTo`).

Chưa có: cache bundle trên đĩa (`.cache/analytics-bundles`) — kết quả giống hệt nhưng lần mở lại
cùng báo cáo phải tính lại.

## Cấu trúc

| File | Tương ứng trong JS |
|---|---|
| `src/worker.rs` | vòng xử lý lệnh, `loadDataset`/`cubeOf`/`billingOf` cache |
| `src/dataset.rs` | `whereOf`, `readDailyStats`, `datasetMeta`, `previewRows`, vá dữ liệu |
| `src/table.rs` | mảng dòng đã `enrichData`, `filterData`, dựng lại dòng JSON |
| `src/cube/*.rs` | `buildCube` + `slimCubeForTransfer` và các `compute*`/`agg*` |
| `src/billing.rs` | `billingRows`, `computeBilling`, `computeBillingForecast` |
| `src/details.rs` | `queryDetails`, `queryCallDetails` |
| `src/js.rs` | hành vi JS phải giữ đúng: `toFixed`, `trim`, `localeCompare` (ICU en-US), thứ tự khoá object |

## Chạy và kiểm tra

```sh
cargo build --release          # nên đặt CARGO_TARGET_DIR ngoài repo
node bench/parity.js <repo> <analytics-proto.exe> <profile_id> <from_day> <to_day>
```

`bench/parity.js` chạy **`analytics-worker.js` thật** và bản Rust cạnh nhau, gửi cùng 15 thông điệp
(cube nhiều tổ hợp tab/giờ/tài khoản/CCU/retry, báo cáo vận hành, cước + chi tiết, chi tiết cuộc gọi
qua SQL và qua dataset, bundle, vá dữ liệu, truy vấn có lọc, lệnh lạ, invalidate), so từng kết quả
bằng `assert.deepStrictEqual` và in thời gian + RAM đỉnh mỗi tiến trình.
`ANALYTICS_PROFILE=1` in thời gian từng phần cube ra stderr; `ANALYTICS_THREADS=n` đặt số luồng đọc.

Mọi thay đổi logic trong `dashboard-core.js` phải sửa cả ở đây; chạy lại `parity.js` sẽ báo ngay nếu lệch.

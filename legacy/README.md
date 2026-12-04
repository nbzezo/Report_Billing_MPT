# legacy/ — bản Python/Node cũ (chỉ tham khảo)

Từ 2.0.0 ứng dụng là một exe Rust (`rust/app`, `rust/analytics-proto`). Mã ở đây là bản trước đó,
dời vào ở bước 4.4 (ADR-009): **không đóng gói, không chạy** trong ứng dụng. Commit cuối còn bố cục
cũ (mã ở gốc repo): tag `last-python`.

Vẫn dùng làm tham chiếu cho bộ so:
- `rust/app-cases/replay.mjs` (không có `REPLAY_GOLDEN`) dựng thư mục tạm theo bố cục cũ từ `legacy/scripts`
  và `legacy/analytics-worker.js` rồi so máy chủ Python với bản Rust.
- `rust/analytics-proto/bench/parity.js` chạy `legacy/analytics-worker.js` cạnh bản Rust.
- `rust/app-cases/make_fixture.py` và `risk_diff.py` import từ `legacy/scripts`.

Cần Python 3 + `pip install -r legacy/requirements.txt`. Test Python cũ (`legacy/tests`) đọc file ở gốc repo
theo bố cục cũ nên chỉ chạy được khi checkout tag `last-python`; test giao diện còn dùng đã tách sang
`tests/test_frontend.py`.

# Tận dụng phần cứng: GPU và nhiều nhân CPU — 10/12/2026

Câu hỏi: dự án có cách nào tận dụng tối đa năng lực tính toán của GPU không?

**Kết luận:** không đưa phần tính báo cáo lên GPU. Phần đáng làm là chạy song song trên nhiều nhân CPU
(đã làm, [ADR-025](../rust/DECISIONS.md)). GPU chỉ có ích qua trợ lý AI chạy cục bộ, dùng provider
"Cổng LLM" có sẵn và không cần sửa mã (mục 4).

## 1. Thời gian thực sự tốn ở đâu

Đo bằng `analytics-proto` bản release, `ANALYTICS_PROFILE=1`, trên 1 triệu cuộc gọi tổng hợp
(`rust/app-cases/make_fixture.py`), container Linux 4 vCPU, không GPU. Số tuyệt đối trên máy thật sẽ khác;
tỷ lệ giữa các phần thì đáng tin.

| Bước | Thời gian |
|---|---:|
| Mở báo cáo, chưa có snapshot (nạp SQLite + dựng cube) | 2,9 s, trong đó nạp ~2,4 s |
| Mở báo cáo, có snapshot (ADR-011) | 1,45 s, nạp dataset ~0,7 s |
| Dựng cube khi dataset đã trong RAM (26 phần, trước ADR-025) | 0,55–0,69 s |
| Phần chậm nhất | `operationalAlerts` 66–107 ms, `columnHealth` 61–87 ms, `concurrency` 39–60 ms |
| Tab Cước (`billing`) | 66–110 ms |
| RAM đỉnh tiến trình phân tích | ~330 MB |

## 2. Vì sao không dùng GPU cho phần tính

1. **Việc tính quá nhỏ so với chi phí chép sang GPU.** Toàn bộ cube ~0,5 s, chia cho 26 phần nhỏ. Riêng khởi tạo
   thiết bị và chép 1–2 triệu dòng × 27 cột sang bộ nhớ GPU đã tốn cỡ đó. Các phép tính là group-by theo mã chuỗi,
   hash map, quét sự kiện CCU: giới hạn bởi băng thông bộ nhớ và rẽ nhánh nhiều, CPU làm tốt hơn.
2. **Trái quy tắc khớp tuyệt đối (ADR-004, ADR-017).** GPU cộng số thực song song theo thứ tự không cố định, kết quả lệch
   chữ số cuối. WGSL (wgpu) mặc định không có `f64`; GPU tích hợp Intel thường không hỗ trợ. Nhiều logic gắn với chuỗi
   và hành vi JS (`localeCompare` ICU, `toFixed`, thứ tự khoá, sắp xếp ổn định ADR-018) không chạy trên GPU.
3. **Không hợp cách phát hành.** Exe portable ~14 MB chạy trên máy Win10/11 văn phòng, phần lớn chỉ có GPU tích hợp.
   CUDA chỉ chạy trên NVIDIA; wgpu chạy mọi hãng nhưng thêm dung lượng và rủi ro driver.
4. **Biểu đồ:** Edge đã tự dùng GPU để vẽ. Plotly `scattergl` (WebGL) ít lợi vì chuỗi lớn đã rút gọn (LTTB, CCU tối đa
   1.800 điểm). Chỉ đáng dùng nếu sau này có biểu đồ hàng chục nghìn điểm.

## 3. Đã làm: tận dụng nhiều nhân CPU (ADR-025)

| Thay đổi | Trước | Sau |
|---|---:|---:|
| Cube mọi phần (dataset đã nạp) | 0,55–0,69 s | 0,22–0,35 s |
| Cube chung + thời gian, 08–17h | 283–347 ms | 143–170 ms |
| `--serve`, hai người xem hai phạm vi xen kẽ | ~1,4 s mỗi lần (nạp lại) | ~0,1 s |
| `--serve`, 4 yêu cầu của hai phạm vi cùng lúc | 5,0 s | 0,3 s |

- **Cube song song:** mỗi phần một luồng, thuật toán trong phần giữ nguyên, kết quả chèn đúng thứ tự cũ.
- **Nhiều dataset, không khoá chung:** `--serve` giữ 3 dataset (tổng ≤ 6 triệu dòng); cùng dataset thì lần lượt, khác
  dataset thì song song. Ứng dụng một người vẫn giữ 1 dataset. Ghi đè bằng `ANALYTICS_DATASETS`, `ANALYTICS_DATASET_ROWS`.

**Kiểm chứng "giống từng byte":** mục tiêu là chứng minh chạy song song chỉ đổi tốc độ, không đổi bất kỳ con số nào.
So toàn bộ JSON giữa bản trước và bản mới: 15/15 kịch bản cube (mọi tổ hợp phần, giờ qua đêm, lọc tài khoản, retry,
CCU occupied, khoảng rỗng); 21/21 thân trả về của `replay.mjs` (bundle, cube, chi tiết); 8/8 kết quả máy chủ hai người
dùng. `cargo test` (44), `node --test tests/core.test.mjs` (116), `pytest tests` (118) đều qua.
Chưa chạy: `parity.js` trên DB thật (chỉ chạy được trên máy người dùng).

**Không làm:** song song hoá backtest rủi ro (chưa đo, không có số cho thấy chậm). Đường "cube kèm cước" mất ~30 s
trên 1 triệu dòng nhưng ứng dụng không gọi đường này (`cube_params` trong `api.rs` không truyền cước); ghi nhận, không sửa.

## 4. Dùng GPU qua AI chạy cục bộ

Provider "Cổng LLM" gọi bất kỳ máy chủ OpenAI-compatible nào (`POST {Base URL}/chat/completions`). Chạy model trên GPU
của máy bằng Ollama hoặc LM Studio rồi trỏ vào đó: trợ lý AI, "Giải thích bằng AI" và phần AI viết báo cáo rủi ro
chạy trên GPU, dữ liệu không rời máy. (Phần tính số liệu rủi ro vẫn chạy bằng Rust trên CPU.)

1. Cài và chạy một máy chủ model, ví dụ Ollama (`ollama pull qwen2.5:14b`), mặc định nghe `http://localhost:11434/v1`;
   hoặc LM Studio, bật Local Server, mặc định `http://localhost:1234/v1`.
2. Trong Dashboard: **Cài đặt → Trợ lý AI → Cổng LLM (9Router / OpenRouter / khác)**:
   - **Base URL:** địa chỉ ở bước 1;
   - **Model:** tên model đã tải;
   - **API key:** bắt buộc nhập nhưng Ollama/LM Studio bỏ qua, điền chuỗi bất kỳ (vd `local`).
3. Bấm **Kiểm tra kết nối**, rồi chọn Cổng LLM làm nhà cung cấp mặc định, hoặc chỉ cho từng tính năng muốn chạy cục bộ
   (cùng mục Trợ lý AI).

Model cục bộ nhỏ hơn model đám mây nên câu trả lời có thể kém hơn; chọn model theo VRAM của máy (≥ 8 GB cho model 7–8B,
≥ 12–16 GB cho 14B ở dạng nén 4-bit).

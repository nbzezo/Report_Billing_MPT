# Kế hoạch: phân tích theo lần gọi (đợt 4, phần 4.0)

Nguồn ý tưởng: báo cáo "Phân tích Hangup Cause – đầu số gọi ra 04/12" (artifact Claude, dữ liệu 1 ngày, chiến dịch
Mcredit_DVKH_Autocall_B0Nhacsom). Người dùng duyệt ngày 04/12/2026.

Đọc trước: [HANDOFF.md](HANDOFF.md), [DECISIONS.md](DECISIONS.md) (nhất là ADR-002, ADR-004), mục "Các bẫy khi chuyển logic JS" trong HANDOFF.md.

## Vì sao làm trong đợt 4, và làm trước 4.4
- Logic phân tích có hai bản (ADR-002): JS trong `dashboard-core.js` và Rust trong `rust/analytics-proto`. Hai bản phải khớp
  tuyệt đối (ADR-004). Bộ so `parity.js` và `replay.mjs` hiện còn chạy được bản JS/Node làm tham chiếu.
- 4.4 dời `analytics-worker.js` và máy chủ Python vào `legacy/`. Bộ ca cố định (`rust/app-cases/golden-20000.json.gz`,
  ADR-022) đã ghi trước khi có miền mới. Làm phần này **trước 4.4** để bản JS còn làm tham chiếu, rồi ghi lại bộ ca cố định
  cho có cả miền mới.
- 4.1–4.3 (trình khởi chạy, cập nhật, đóng gói) đã xong và đã lên `main`; phần này không đụng tới chúng.

## Phạm vi
| # | Hạng mục | Người dùng được gì |
|---|---|---|
| A | Tỷ lệ kết nối theo **lần gọi thứ mấy** tới cùng số đích (1, 2, 3, 4, 5+) | Thấy ngay gọi lại kém hiệu quả tới đâu |
| B | **% gọi lại** theo ngày và theo giờ, vẽ chồng lên biểu đồ "ASR và kết nối thay đổi thế nào?" | Phân biệt ASR giảm vì khung giờ hay vì toàn gọi lại |
| C | KPI **gọi lại số không tồn tại**: lượt gọi tới số đích đã từng trả `Non-System Failure` (UNALLOCATED_NUMBER / INVALID_NUMBER_FORMAT) | Số lượt gọi lãng phí, gửi khách hàng loại số |
| D | Bảng **tỷ lệ kết nối lần đầu theo số gọi ra (CID)** | So CID công bằng: không bị lệch vì CID đó chủ yếu dùng để gọi lại |
| E | Cột **SIP** và **Ý nghĩa** (tiếng Việt) cho từng `hangup_cause` ở bảng "Thống kê lý do Fail" | Người không chuyên đọc được mã |

**Không làm** (đã cân nhắc):
- Không đổi `classifyCall`/`Fail_Hangup_cause`. Báo cáo mẫu xếp RECOVERY_ON_TIMER_EXPIRE vào "không nhấc máy" và UNKNOWN vào
  "lỗi không rõ", còn dashboard xếp cả hai vào `Fail`. Đổi phân loại làm thay đổi mọi biểu đồ, KPI và cảnh báo → là quyết định
  nghiệp vụ riêng (xem "Câu hỏi mở"), không nằm trong kế hoạch này.
- Không thêm tín hiệu "UNKNOWN sang Viettel ≥30% trong 5 phút → nhà mạng chặn CID". Báo cáo mẫu rút từ 1 ngày dữ liệu;
  `docs/cid-lifecycle-analysis.md` mục 4 đã bác các giả thuyết cùng loại. Chỉ làm sau khi kiểm chứng với timeline khoá số thật.
- Không thêm phần "Nhận định / Đề xuất" viết tay: đã có `overviewHighlights` và AI.

## Định nghĩa (chốt trước khi viết mã)
- **Kết nối** = `connType === 'Connected'` (cùng định nghĩa với biểu đồ ASR và KPI hiện có), **không** dùng `billsec > 0`
  như `callbackStats`. Lý do: B vẽ chồng lên biểu đồ ASR, hai con số phải cùng nghĩa.
- **Lần gọi thứ n** của một số đích: thứ tự các cuộc có cùng `destination_number` (bỏ số rỗng) **trong cùng ngày**
  (`dateKey(start_stamp)`, người dùng chọn 04/12), sắp theo
  thời điểm bắt đầu, trùng thời điểm thì theo thứ tự dòng. Dùng đúng phép so sánh của `callback_stats`
  (`stamp_cmp` trong `cube/mod.rs`: so giờ đã phân tích, không phân tích được thì `locale_cmp` chuỗi; trùng thì so chỉ số dòng).
- **Gọi lại** = lần gọi thứ ≥ 2.
- Lần gọi **đánh số lại mỗi ngày**, chỉ trong phạm vi lọc (giờ, tài khoản): cuộc đầu tiên trong ngày (thuộc phạm vi lọc) tới một
  số là lần 1. Ghi rõ câu này trên giao diện. Lý do (đo DB thật, profile lớn, 30 ngày): đánh số trên cả phạm vi lọc thì 77% cuộc
  là lần ≥ 10 vì cùng danh sách được gọi lại mỗi ngày; theo ngày: lần 1 = 35%, 2 = 24%, 3 = 18%, 4 = 10%, 5+ = 13%.
- **Gọi lại số không tồn tại**: cuộc gọi có ít nhất một cuộc **trước nó, cùng ngày** (theo thứ tự trên) cùng số đích mang
  `connType === 'Non-System Failure'`. `wasted.destinations` = số số đích khác nhau có ít nhất một cuộc như vậy.
  Lý do chỉ tính cùng ngày (đo DB thật 30 ngày): cả phạm vi = 520 nghìn cuộc nhưng 12% trong đó vẫn nhấc máy (số cấp lại,
  lỗi tạm); cùng ngày = 97 nghìn cuộc, 4% nhấc máy.
- Bỏ hẳn dòng có số đích rỗng (không có lần gọi). `byCaller` bỏ thêm dòng có `caller_id_number` rỗng.

## Hợp đồng dữ liệu: miền cube mới `attemptStats`
Chỉ tính khi `wants("time")` (tab Nâng cao không dùng, không tốn thời gian ở đó). Mọi danh sách là **mảng đã sắp**, không dùng
object có khóa dạng số/ngày (tránh bẫy thứ tự khóa object của JS).

```json
{
  "maxAttempt": 5,
  "byAttempt": [
    { "attempt": 1, "calls": 0, "connected": 0,
      "conn": { "Fail": 0, "CID_Blocked": 0, "Non-System Failure": 0, "No Answer": 0, "Cancelled": 0, "Connected": 0, "Unknown": 0 } }
  ],
  "byDay":  [ ["2026-12-04", 0, 0, 0, 0] ],
  "byHour": [ ["2026-12-04 10", 0, 0, 0, 0] ],
  "wasted": { "calls": 0, "destinations": 0 },
  "byCaller": [ { "cid": "", "calls": 0, "firstCalls": 0, "firstConnected": 0, "retries": 0, "connected": 0 } ],
  "callerTotal": 0
}
```
- `byAttempt`: 5 phần tử `attempt` = 1..5, phần tử 5 gộp mọi lần ≥ 5. Không bỏ phần tử rỗng (luôn đủ 5). `conn` dùng
  `emptyConnCounts()` (đủ 7 khóa, cùng thứ tự).
- `byDay` / `byHour`: `[khóa, calls, retries, firstConnected, retryConnected]`. Khóa ngày = `dateKey(start_stamp)`; khóa giờ =
  10 ký tự đầu + " " + giờ 2 chữ số. Bỏ dòng có ngày "Unknown". Sắp tăng dần theo khóa (so chuỗi UTF-16).
- `byCaller`: theo `caller_id_number`, giữ tối đa `SLIM_TOP_KEEP` CID nhiều cuộc nhất, chọn bằng `stable_top_idx` như
  `slim_callback_stats` (JS: cùng hàm chọn top của `slimCallbackStats`). `callerTotal` = tổng số CID trước khi cắt.
- Không có dòng nào: trả đúng khung trên với mảng rỗng, `byAttempt` vẫn đủ 5 phần tử bằng 0.

## Các bước
Mỗi bước một commit trên một nhánh mới tách từ `main`. Ghi `claimed by` vào MAP.md trước khi bắt đầu.

1. **JS (bản tham chiếu)** — `dashboard-core.js`:
   - Thêm `computeAttemptStats(rows)` cạnh `computeCallbackStats`. Một lượt gom theo số đích, sắp mỗi nhóm, rồi đếm.
   - Gọi trong `buildCube` cùng chỗ với `callbackStats`, gán vào `slimCubeForTransfer` (miền đã gọn sẵn, không cần rút).
   - Test trong `tests/core.test.mjs`: (a) 3 cuộc cùng số, cuộc 3 kết nối → byAttempt[2].connected = 1;
     (b) 2 cuộc trùng giây → thứ tự theo dòng; (c) 7 cuộc cùng số → lần 5, 6, 7 dồn vào phần tử 5;
     (d) UNALLOCATED rồi 2 lần gọi lại → wasted.calls = 2, destinations = 1; (e) số đích rỗng bị bỏ;
     (f) không có dòng → khung rỗng đủ 5 phần tử; (g) B: cuộc lần 1 lúc 10:05, lần 2 lúc 11:10 → byHour đúng 2 khóa.
2. **Rust** — `rust/analytics-proto/src/cube/`:
   - Tệp mới `attempt.rs` (hoặc thêm vào `retry.rs` nếu ngắn), hàm `attempt_stats(t, &rows) -> Value`. Tái dùng `stamp_cmp`
     (tách từ `callback_stats` ra hàm dùng chung, không chép lại), `t.conn(i)`/phân loại sẵn có, `js::utf16_cmp`, `stable_top_idx`.
   - Gắn vào `build()` cạnh `callbackStats`, có `timed("attemptStats", …)`.
   - `cargo test`: chép đúng 7 ca của bước 1.
   - `parity.js` tự so miền mới (so cả cube). Chạy trên DB thật của người dùng: 15/15 kịch bản khớp.
   - Đo bằng `ANALYTICS_PROFILE=1` trên 2 triệu dòng: `attemptStats` không quá 2× thời gian `callbackStats`. Vượt thì báo
     người dùng trước khi tối ưu.
3. **Giao diện** — `V2_0_Call_Dashboard_MPT.html`, tab **Vận hành** (`data-tab="time"`), lấy dữ liệu bằng
   `cubeVal('attemptStats', ()=>computeAttemptStats(rows))` như `plotCallbackDistribution`. **Không** tính từ `dashState.filtered`
   (đó là mẫu, có thể bị cắt ở 5.000 dòng).
   - A: thẻ mới `chart_attempt_outcome` (`card large`): cột chồng 100% theo lần gọi, màu theo `CONN_TYPES` và bảng màu hiện có,
     nhãn dưới trục là số cuộc. Tooltip: số cuộc, tỷ lệ kết nối, từng nhóm.
   - B: trong `report_chart_asr_time`, thêm đường "% gọi lại" trục phải (0–100%) cho cả chế độ "Theo ngày" và "Theo giờ trong
     ngày". Bảng số liệu dưới biểu đồ thêm cột "% gọi lại". Phụ đề: "ASR thấp ở khung có nhiều gọi lại là do gọi lại".
   - C: thẻ mới `panel_wasted_retry` (`card small`): số lượt gọi lại số không tồn tại + số số đích, câu hành động
     "Loại số UNALLOCATED/INVALID khỏi danh sách gọi lại sau lần đầu". Bằng 0 thì hiện "Không có".
   - D: thẻ mới `table_caller_first_attempt` (`card full`): CID, Cuộc gọi, % gọi lại, Kết nối, **Kết nối lần đầu**, sắp theo
     số cuộc; ghi chú "Hiện X/Y CID nhiều cuộc nhất". CID hiển thị đầy đủ (CID là số của mình, không che như số đích).
   - Thêm 3 id mới vào danh sách thẻ của tab Vận hành (gần dòng 4451, `primaryIds`/thứ tự thẻ) và vào chỗ đăng ký thẻ kéo thả,
     nếu có danh sách cứng. Kiểm tra chiều cao thẻ theo memory "Chart sizing authorities".
   - Trạng thái rỗng dùng `showNoData` như các thẻ khác.
4. **E — từ điển mã** (`dashboard-core.js`, chỉ giao diện, không cần bản Rust):
   - Hằng `HANGUP_CAUSE_INFO = { CAUSE: { sip: '480', vi: '…' } }` cho các mã có trong `Fail_Hangup_cause`,
     `NonSystemFailure_Hangup_cause`, `NoAnswer_Hangup_cause`, `Cancelled_Hangup_cause`, CALL_REJECTED, NORMAL_CLEARING.
     Lấy nghĩa theo bảng mã của báo cáo mẫu và tài liệu FreeSWITCH; mã nào không chắc thì để trống, không đoán.
   - Bảng `failReasonTable` và `hangupBreakdownTable`: thêm cột "SIP" và "Ý nghĩa". Mã không có trong từ điển hiện "—".
   - Test: mọi mã trong 5 tập trên đều có mục trong từ điển (test này bắt người sau thêm mã mà quên giải thích).
5. **AI** — thêm `attemptStats` (bỏ `byHour`) vào các miền gửi kèm của tab `time` trong `buildLlmContext`; kiểm tra tổng ký tự
   vẫn dưới `LLM_CONTEXT_MAX_CHARS` với dữ liệu thật (memory "LLM context size").
6. **Kiểm tra cuối** (bảng "Cách kiểm tra" trong HANDOFF.md, đủ cả 4 dòng):
   - `node --test tests/core.test.mjs`, `cargo test --release --workspace`, `cargo clippy --release --workspace` sạch.
   - `replay.mjs` 100% (120 ca: bản Python→Node và bản Rust cùng trả miền mới).
   - Ghi lại bộ ca cố định: `REPLAY_RECORD=rust/app-cases/golden-20000.json.gz node rust/app-cases/replay.mjs <exe> 20000`,
     rồi `REPLAY_GOLDEN=rust/app-cases/golden-20000.json.gz node rust/app-cases/replay.mjs <exe>` phải 120/120.
   - `parity.js` 15/15 trên DB thật (chỉ chạy được trên máy người dùng).
   - Mở cửa sổ thật, tab Vận hành: 3 thẻ mới có số liệu, biểu đồ ASR có đường "% gọi lại", không lỗi console.
   - Cache bundle tự mất hiệu lực vì khóa có thời điểm build exe (`worker.rs` `bundle_cache_path`); bản Node có
     `BUNDLE_CACHE_VERSION` trong `analytics-worker.js`: **tăng lên 3**.
7. **Cập nhật tài liệu**: MAP.md đổi `done` kèm kết quả kiểm tra; HANDOFF.md ghi trạng thái; dừng báo cáo người dùng (ADR-007).

## Ước lượng
| Bước | Khối lượng |
|---|---|
| 1 JS + test | ~150 dòng |
| 2 Rust + test | ~200 dòng |
| 3 Giao diện | ~200 dòng |
| 4 Từ điển | ~80 dòng |
| 5–7 | nhỏ |

Giao việc theo quy ước Codex (CLAUDE.md chung): bước 4 (từ điển, viết theo mẫu) giao được; bước 1–3 nên tự viết vì nhiều
hành vi và phải khớp tuyệt đối giữa hai bản.

## Câu hỏi mở — đã trả lời 04/12/2026 (hộp chọn)
1. RECOVERY_ON_TIMER_EXPIRE: **giữ `Fail`**, đổi sau thành việc riêng có ADR. Số đo DB thật (toàn bộ 3,3 triệu dòng):
   thời lượng TB 27,2 s (NO_USER_RESPONSE 25,8 s, USER_BUSY 17,1 s, NORMAL_TEMPORARY_FAILURE 2,8 s) → giống hết giờ đổ chuông.
2. Ngưỡng: **giữ 5+**; lần gọi **đánh số theo ngày** (xem Định nghĩa).
3. Gọi lại số không tồn tại: **chỉ trong cùng ngày**.

Câu hỏi gốc:
1. Có đổi phân loại RECOVERY_ON_TIMER_EXPIRE (đang `Fail`) sang `No Answer` không? Báo cáo mẫu coi mã này (SIP 408) là nhà mạng
   hết giờ đổ chuông, không phải lỗi mạng; kiểm chứng bằng thời lượng trung bình của mã này trên DB thật trước khi quyết. Đổi thì ASR/Fail của mọi báo cáo cũ thay đổi → làm riêng, có ADR.
2. Ngưỡng gộp lần gọi: 5+ có hợp với chiến dịch thật không (autocall thường gọi tối đa 3 lần)?
3. Có cần lọc C theo khoảng thời gian (chỉ tính gọi lại sau UNALLOCATED trong cùng ngày) không? Mặc định: tính trong cả phạm vi lọc.

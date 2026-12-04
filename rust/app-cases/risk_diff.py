"""So phân tích rủi ro Rust với legacy/scripts/risk_engine.py trên dữ liệu ngẫu nhiên TỔNG HỢP (ADR-004, ADR-018).

Dùng: python risk_diff.py <mpt-dashboard.exe> [số bộ dữ liệu] [hạt giống đầu]
Mỗi bộ: CSV CDR đúng dạng /api/calldata.csv, chỉ mục gateway, sự kiện Block/Reactive, một nhà mạng.
Không có hai cuộc gọi (hay hai sự kiện) cùng CID cùng giây: ở đó chính Python không ổn định (ADR-018).
Kết quả phải bằng nhau tuyệt đối, kể cả số thực.
"""
import csv
import io
import json
import random
import subprocess
import sys
import tempfile
from datetime import datetime, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "legacy" / "scripts"))
import risk_engine as RE  # noqa: E402
from call_store import COLUMNS  # noqa: E402

HANGUPS = ["NORMAL_CLEARING"] * 4 + ["CALL_REJECTED", "NO_ANSWER", "USER_BUSY", "ORIGINATOR_CANCEL",
           "NORMAL_TEMPORARY_FAILURE", "RECOVERY_ON_TIMER_EXPIRE", "NO_USER_RESPONSE", ""]
TELCOS = ["Viettel", "VT", " viettel ", "MOBIFONE", "Mobi", "Vina", "VinaPhone", "", "Cố định"]


def dataset(rng):
    pool = [f"09{rng.randrange(10**7, 10**8)}" for _ in range(rng.randrange(3, 40))]
    variants = {c: rng.choice([c, "84" + c[1:], c[1:], c]) for c in pool}
    start0 = datetime(2026, 11, 20, 0, 0, 0)
    used = set()
    rows = []
    for _ in range(rng.randrange(0, 600)):
        cid = rng.choice(pool)
        for _ in range(20):
            start = start0 + timedelta(seconds=rng.choice([rng.randrange(0, 3 * 86400), rng.randrange(0, 3600)]))
            if (cid, start) not in used:
                break
        if (cid, start) in used:
            continue
        used.add((cid, start))
        hang = rng.choice(HANGUPS)
        billsec = rng.randrange(1, 400) if hang == "NORMAL_CLEARING" and rng.random() < 0.8 else 0
        end = "" if rng.random() < 0.05 else (start + timedelta(seconds=rng.choice([billsec + rng.randrange(0, 30), -5]))).strftime("%Y-%m-%d %H:%M:%S")
        row = {c: "" for c in COLUMNS}
        row.update(uuid=f"u{len(rows)}", account_id=rng.choice(["101", "102", "acc-x", ""]) if rng.random() < 0.3 else rng.choice(["101", "102"]),
                   caller_id_number=variants[cid], start_stamp=start.strftime("%Y-%m-%d %H:%M:%S"), end_stamp=end,
                   duration=float(billsec + 3), billsec=float(billsec), hangup_cause=hang, telco=rng.choice(TELCOS))
        rows.append(row)
    if rng.random() < 0.15 and rows:
        rng.choice(rows)["caller_id_number"] = ""      # cột CID thành số thực ("912.0") như pandas
    if rng.random() < 0.1 and rows:
        rng.choice(rows)["caller_id_number"] = "+84 32 123 4567"  # cột CID thành chuỗi
    if rng.random() < 0.05:
        for r in rows:
            r["end_stamp"] = ""                          # mọi cuộc thiếu giờ kết thúc -> lỗi percentile như numpy
    rows.sort(key=lambda r: r["start_stamp"])
    out = io.StringIO(newline="")
    w = csv.writer(out, lineterminator="\n")
    w.writerow(COLUMNS)
    w.writerows([[r[c] for c in COLUMNS] for r in rows])
    index = {}
    for c in rng.sample(pool, k=rng.randrange(0, len(pool) + 1)):
        index[rng.choice([c, "84" + c[1:]])] = {
            "gateway": rng.choice(["GW_A", "GW_B", "GW_C", ""]),
            "telco_status": {k: rng.choice(["ON", "PAUSE", "", "ON"]) for k in ("viettel", "mobi", "vina", "other")}}
    events, seen = [], set()
    for _ in range(rng.randrange(0, 120) if rng.random() < 0.85 else 0):
        c = rng.choice(pool)
        ts = start0 + timedelta(seconds=rng.randrange(-86400, 3 * 86400))
        if (c, ts) in seen:
            continue
        seen.add((c, ts))
        events.append({"routing": "R", "cid": c, "cid_raw": c, "ts": ts.strftime("%Y-%m-%d %H:%M:%S"),
                       "kind": rng.choice(["block", "block", "reactive"]), "telco": rng.choice(["VT", "VT", "VN", "MB", ""]), "actor": ""})
    return out.getvalue().encode("utf-8-sig"), index, events, rng.choice(["Viettel", "Viettel", "Mobi", "Vina", "Other", "Cố định"])


def main(exe, count, seed0):
    failed = 0
    with tempfile.TemporaryDirectory() as tmp:
        for seed in range(seed0, seed0 + count):
            csv_bytes, index, events, telco = dataset(random.Random(seed))
            try:
                expected = {"result": json.loads(json.dumps(RE.run_analysis(csv_bytes, index, events, telco), default=str))}
            except Exception as exc:  # noqa: BLE001
                expected = {"error": str(exc)}
            path = Path(tmp) / "in.json"
            path.write_text(json.dumps({"csv": csv_bytes.decode("utf-8-sig"), "index": index, "events": events, "telco": telco},
                                       ensure_ascii=False), encoding="utf-8")
            actual = json.loads(subprocess.run([exe, "--risk-json", str(path)], capture_output=True, encoding="utf-8", check=True).stdout)
            # So cả kiểu số: 0 (int của Python) khác 0.0 khi gửi cho AI.
            if json.dumps(actual, sort_keys=True, ensure_ascii=False) != json.dumps(expected, sort_keys=True, ensure_ascii=False):
                failed += 1
                if failed <= 3:
                    diff(expected, actual, f"seed {seed}")
    print(f"{count - failed}/{count} bộ dữ liệu khớp")
    return failed


def diff(a, b, path):
    if isinstance(a, dict) and isinstance(b, dict):
        for k in list(a) + [k for k in b if k not in a]:
            diff(a.get(k, "<thiếu>"), b.get(k, "<thiếu>"), f"{path}.{k}")
    elif json.dumps(a, sort_keys=True) != json.dumps(b, sort_keys=True):
        print(f"KHÁC {path}: python={json.dumps(a, ensure_ascii=False)[:300]} rust={json.dumps(b, ensure_ascii=False)[:300]}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.exit(1 if main(sys.argv[1], int(sys.argv[2]) if len(sys.argv) > 2 else 200, int(sys.argv[3]) if len(sys.argv) > 3 else 1) else 0)

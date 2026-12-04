"""Dựng thư mục dữ liệu mẫu TỔNG HỢP (không có số thật) cho bộ so máy chủ Python <-> Rust.

Dùng: python make_fixture.py <thư mục gốc> [số dòng] [URL MPT giả lập]
Chạy qua chính ProfileStore/CallStore của bản Python để dữ liệu đi đúng đường nạp thật.
Ngày tính lùi từ hôm nay nên dữ liệu luôn nằm trong cửa sổ lưu 60 ngày.
MPT_NOW=YYYY-MM-DDTHH:MM:SS ghim "bây giờ" (cả trong call_store/ProfileStore) cho bộ ca cố định.
"""
import csv
import io
import json
import os
import random
import sys
from datetime import date, datetime, timedelta
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "legacy" / "scripts"))
import call_store  # noqa: E402
import mpt_dashboard_server as server  # noqa: E402

if os.environ.get("MPT_NOW"):
    _PINNED = datetime.strptime(os.environ["MPT_NOW"], "%Y-%m-%dT%H:%M:%S")

    class _PinnedDateTime(datetime):
        @classmethod
        def now(cls, tz=None):
            return _PINNED if tz is None else _PINNED.astimezone(tz)

    class _PinnedDate(date):
        @classmethod
        def today(cls):
            return _PINNED.date()

    datetime, date = _PinnedDateTime, _PinnedDate
    for _module in (call_store, server):
        _module.datetime, _module.date = _PinnedDateTime, _PinnedDate

PROFILE = "fixture-profile"
DAYS = 20


def build(root: Path, rows: int, mock_url: str = ""):
    rng = random.Random(20261204)
    root.mkdir(parents=True, exist_ok=True)
    # Tài khoản: id dạng số (thứ tự khóa object JS) lẫn chữ, tên tiếng Việt.
    accounts = [{"id": "101", "name": "Tài khoản Một"}, {"id": "2003", "name": "Chi nhánh Hà Nội"},
                {"id": "77", "name": "  Có khoảng trắng  "}, {"id": "acc-x", "name": ""}]
    profiles = server.ProfileStore(str(root))
    profiles.upsert({"id": PROFILE, "name": "Hồ sơ mẫu", "domain": "https://mpt.example.invalid",
                     "username": "fixture", "password": "mật-khẩu-mẫu"})
    profiles.update_accounts(PROFILE, accounts)

    callers = [f"09{rng.randrange(10**7, 10**8)}" for _ in range(25)] + [
        "0241234567", "02838123456", "84987654321", "0991234567", "0591234567", "0921234567",
        "0581234567", "+84 32 123 4567", "1900123", "abc", ""]
    dests = [f"0{rng.choice('3579')}{rng.randrange(10**7, 10**8)}" for _ in range(2500)] + [
        "", "  0912345678 ", "12345", "091234567890123", "không-số", "4294967294", "123456789"]
    causes = ["NORMAL_CLEARING"] * 6 + ["CALL_REJECTED", "ORIGINATOR_CANCEL", "NO_ANSWER", "USER_BUSY",
              "UNALLOCATED_NUMBER", "NORMAL_TEMPORARY_FAILURE", "no_user_response ", "", "LOSE_RACE", "MEDIA_TIMEOUT"]
    telcos = ["Viettel", "Vinaphone", "Mobifone", "vnmobile", "", " VT ", "Cố định"]
    directions = ["Outbound"] * 5 + ["Inbound", "", "external", "2"]
    today = date.today()
    first = today - timedelta(days=DAYS - 1)
    header = ["UUID", "Account ID", "Account Name", "Caller ID Number", "Destination Number", "Direction",
              "Call Type", "Start Stamp", "Answer Stamp", "End Stamp", "Duration", "Billsec", "Hangup Cause",
              "Telco", "MOS", "Quality"]
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(header)
    last_start = None
    for i in range(rows):
        acc = rng.choice(accounts)
        day = first + timedelta(days=rng.randrange(DAYS))
        if day == today:
            hour = rng.randrange(0, max(1, datetime.now().hour))
        else:
            hour = rng.choice([0, 3, 7, 8, 9, 10, 11, 13, 14, 15, 16, 17, 19, 22, 23])
        start = datetime(day.year, day.month, day.day, hour, rng.randrange(60), rng.randrange(60))
        if last_start and rng.random() < 0.05:
            start = last_start  # mốc trùng giờ: thứ tự dòng phải giữ
        last_start = start
        cause = rng.choice(causes)
        duration = rng.choice([0, 0, rng.randrange(1, 900), rng.randrange(1, 60)])
        billsec = max(0, duration - rng.randrange(0, 20)) if cause == "NORMAL_CLEARING" and duration else 0
        if rng.random() < 0.02:
            billsec = duration + 5  # duration < billsec
        answer = (start + timedelta(seconds=duration - billsec)).strftime("%Y-%m-%d %H:%M:%S") if billsec else rng.choice(["", "1970-01-01 08:00:00"])
        end = "" if rng.random() < 0.03 else (start + timedelta(seconds=duration)).strftime("%Y-%m-%d %H:%M:%S")
        writer.writerow([f"fixture-{i:06d}", acc["id"], acc["name"] if rng.random() < 0.8 else "",
                         rng.choice(callers), rng.choice(dests), rng.choice(directions), "External",
                         start.strftime("%Y-%m-%d %H:%M:%S"), answer, end, duration, billsec, cause,
                         rng.choice(telcos), round(rng.uniform(1, 4.5), 2) if billsec else "", rng.randrange(0, 101)])
    store = call_store.CallStore(str(root))
    names = {a["id"]: a["name"] for a in accounts}
    store.ingest_csv(PROFILE, buffer.getvalue().encode("utf-8"), names, [a["id"] for a in accounts],
                     first.isoformat(), today.isoformat())
    # Gateway theo CID cho một phần số gọi (trạng thái chặn ON/PAUSE theo nhà mạng).
    index = {}
    for k, cid in enumerate(c for c in callers if c):
        digits = "".join(ch for ch in cid if ch.isascii() and ch.isdigit())
        norm = "0" + digits[2:] if digits.startswith("84") else digits if digits.startswith("0") else "0" + digits
        if k % 3 == 2:
            continue
        index[norm] = {"account_id": accounts[k % len(accounts)]["id"], "routing_id": str(100 + k % 4),
                       "routing_name": f"Routing {k % 4}", "gateway": f"GW-{k % 5}",
                       "telco_status": {"viettel": rng.choice(["ON", "PAUSE"]), "mobi": "ON", "vina": rng.choice(["ON", "PAUSE", ""]), "other": "ON"}}
    store.save_gateway_cids_index(PROFILE, index)
    store.save_account_names(names)
    # Sự kiện CID trong cache đĩa (đọc bởi /api/cid-events khi không sync).
    cache = server.routing_events.RoutingEventCache(str(root), PROFILE)
    for d in range(5):
        day = (today - timedelta(days=d)).isoformat()
        events = [{"routing": f"Routing {r}", "cid": callers[r], "ts": f"{day} {10 + r:02d}:00:00", "kind": "Block" if r % 2 else "Reactive",
                   "telco": "VT", "notes": "mẫu"} for r in range(4)]
        cache.write_day(day, events)
    cache.write_routings([{"id": str(100 + r), "name": f"Routing {r}"} for r in range(4)])
    # Profile trỏ vào MPT giả lập (mock_mpt.mjs) cho các ca đồng bộ của đợt 2. Chưa có tài khoản:
    # bộ so tải danh sách qua /api/accounts như người dùng.
    if mock_url:
        for pid, user, password in (("mock-profile", "mock", "mock-pass"), ("mock-nodir", "nodir", "mock-pass"),
                                    ("mock-badpass", "mock", "sai-mật-khẩu")):
            profiles.upsert({"id": pid, "name": f"Giả lập {user}", "domain": mock_url, "username": user, "password": password})
    print(json.dumps({"root": str(root), "profile": PROFILE, "rows": rows, "from": first.isoformat(), "to": today.isoformat()}))


if __name__ == "__main__":
    build(Path(sys.argv[1]), int(sys.argv[2]) if len(sys.argv) > 2 else 30000, sys.argv[3] if len(sys.argv) > 3 else "")

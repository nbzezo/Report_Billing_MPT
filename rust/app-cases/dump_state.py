"""In trạng thái lưu trữ của một thư mục gốc thành văn bản để bộ so (replay.mjs) so hai bản.

Dùng: python dump_state.py <thư mục gốc>
Bỏ các cột/khóa ghi thời điểm thực (đồng bộ lúc nào) và rowid; giữ mọi dữ liệu còn lại.
Gồm: các bảng SQLite đồng bộ/gateway/tên tài khoản, config/profiles.json (trừ mật khẩu mã hóa),
cache sự kiện CID (.cache/cid-events) và cache gateway (config/.cache/gateway).
"""
import json
import sqlite3
import sys
from pathlib import Path

TABLES = {
    "call_records": ("ingested_at",),
    "sync_partitions": ("started_at", "completed_at"),
    "sync_days": ("synced_at",),
    "call_daily_stats": ("updated_at",),
    "data_revisions": ("updated_at",),
    "daily_stats_state": (),
    "ingestion_runs": ("started_at", "finished_at"),
    "account_name_maps": ("updated_at",),
    "gateway_mappings": ("updated_at",),
    "gateway_cids": ("built_at",),
}
VOLATILE = {"lastVerifiedAt", "passwordEncrypted", "fetchedAt", "builtAt", "updatedAt"}


def scrub(value):
    if isinstance(value, dict):
        return {k: scrub(v) for k, v in value.items() if k not in VOLATILE}
    if isinstance(value, list):
        return [scrub(v) for v in value]
    return value


def main(root):
    root = Path(root)
    out = []
    db = sqlite3.connect(root / "data" / "calls.sqlite3")
    for table, skip in TABLES.items():
        cols = [r[1] for r in db.execute(f"PRAGMA table_info({table})") if r[1] not in skip]
        out.append(f"## {table} ({','.join(cols)})")
        for row in db.execute(f"SELECT {','.join(cols)} FROM {table} ORDER BY {','.join(cols)}"):
            out.append(json.dumps(row, ensure_ascii=False))
    db.close()
    profiles = root / "config" / "profiles.json"
    out.append("## profiles.json")
    out.append(json.dumps(scrub(json.loads(profiles.read_text(encoding="utf-8"))), ensure_ascii=False, sort_keys=True))
    for base in (root / ".cache" / "cid-events", root / "config" / ".cache" / "gateway"):
        for f in sorted(base.rglob("*.json")) if base.exists() else []:
            out.append(f"## {f.relative_to(root).as_posix()}")
            out.append(json.dumps(scrub(json.loads(f.read_text(encoding="utf-8"))), ensure_ascii=False, sort_keys=True))
    sys.stdout.write("\n".join(out) + "\n")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    main(sys.argv[1])

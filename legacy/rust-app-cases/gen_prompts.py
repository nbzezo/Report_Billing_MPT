"""Sinh hằng số Rust chứa đúng từng ký tự các system prompt của llm_client.py.

Dùng: python legacy/rust-app-cases/gen_prompts.py > rust/app/src/prompts.rs
Chỉ còn để tham khảo: từ 4.4 prompts.rs là bản gốc, sửa trực tiếp ở đó (ADR-009).
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import llm_client as L  # noqa: E402

out = ["//! System prompt cho AI: SINH TỰ ĐỘNG từ scripts/llm_client.py (SYSTEM_PROMPTS), không sửa tay.",
       "//! Sửa prompt thì sửa bản Python rồi chạy lại rust/app-cases/gen_prompts.py.", "",
       "/// = SYSTEM_PROMPTS.get(feature, \"\")",
       "pub fn system_prompt(feature: &str) -> &'static str {", "    match feature {"]
for k, v in L.SYSTEM_PROMPTS.items():
    out.append(f"        {json.dumps(k)} => {json.dumps(v, ensure_ascii=False)},")
out += ["        _ => \"\",", "    }", "}", ""]
sys.stdout.reconfigure(encoding="utf-8")
sys.stdout.write("\n".join(out))

"""Gửi bằng chứng về dự án cho Jev (TypeSafe System One) và nhận điểm Score từng tiêu chí."""
import json, os, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
state = json.load(open(os.path.join(HERE, "evidence.json"), encoding="utf-8"))

def lv(*levels):
    return list(levels)

Q = {
  # ---------- UI/UX ----------
  "ux_terminology": {"type": "score",
    "instructions": "Judge, from the evidence in `state`, how understandable the dashboard's wording is for its stated audience (`state.audience`): business customers renting phone numbers, not telecom engineers. Consider card titles, labels, raw codes and jargon still shown.",
    "criteria": lv(
      "Mostly raw technical codes and English jargon; a customer cannot read most cards",
      "Many cards still show jargon or internal codes; only a minority are plain-language",
      "About half plain-language; jargon remains on a noticeable share of cards",
      "Mostly plain Vietnamese with a few leftover technical terms",
      "Consistently plain-language with explanations for every metric")},
  "ux_focus": {"type": "score",
    "instructions": "Judge how focused the report set is: does each tab show the few reports a customer needs, or is it overloaded with redundant and internal-only cards? Use the card counts, duplication clusters and the default-visible rule in the evidence.",
    "criteria": lv(
      "Severely overloaded: dozens of redundant cards all shown at once",
      "Overloaded with many duplicate clusters and internal cards visible to customers",
      "Noticeable redundancy, partly mitigated by collapsing extra reports",
      "Mostly focused, a few duplicates remain",
      "Tight, non-redundant set per tab")},
  "ux_design_system": {"type": "score",
    "instructions": "Judge the visual consistency and accessibility discipline: design tokens, dark mode, focus handling, axe WCAG audit results, responsive breakpoints, screenshot/KPI baseline tests.",
    "criteria": lv(
      "No design system; accessibility not considered",
      "Some shared styles but inconsistent; accessibility problems are frequent",
      "Shared tokens exist; accessibility partially checked, with known gaps",
      "Documented tokens and rules, automated accessibility checks mostly pass",
      "Fully documented system, automated a11y and visual checks all pass in both themes and all widths")},
  "ux_standalone": {"type": "score",
    "instructions": "Judge whether each chart can be read on its own: titles with units, scope line with filters, how-to-read hints, per-chart export, empty-state messages.",
    "criteria": lv(
      "Charts are unreadable without outside explanation",
      "Titles exist but units, scope and empty states are often missing",
      "Title and date scope are present, but how-to-read, filters in scope and per-chart export are missing",
      "Most charts self-explanatory, small gaps",
      "Every chart is fully self-explanatory and exportable")},
  # ---------- Logic ----------
  "logic_definitions": {"type": "score",
    "instructions": "Judge the consistency of metric definitions across reports (e.g. what counts as connected, how minutes are summed). Use the definition table and open findings.",
    "criteria": lv(
      "Definitions contradict each other everywhere",
      "Several competing definitions for core metrics, unexplained to the user",
      "Core metrics mostly share one definition, but some reports diverge",
      "One definition per metric with rare, documented exceptions",
      "Fully unified definitions with a glossary")},
  "logic_bugs": {"type": "score",
    "instructions": "Judge the current state of computational logic bugs: count and severity of confirmed bugs still present versus fixed, per `state.open_findings_verification` and `state.fixed_bugs`.",
    "criteria": lv(
      "Many severe bugs produce wrong headline numbers",
      "Several confirmed bugs give customers wrong or misleading numbers",
      "Some confirmed bugs remain, mostly in secondary reports",
      "Only minor issues remain, headline numbers are right",
      "No known logic bugs")},
  "logic_verification": {"type": "score",
    "instructions": "Judge how well the logic is verified by automated tests: unit tests of the core, parity tests between the JS and Rust implementations, golden fixtures, lint. Use `state.test_results`.",
    "criteria": lv(
      "No automated tests",
      "A few tests; most logic is unverified or tests fail",
      "Reasonable tests, but failures or large unverified areas",
      "Broad suites pass, including parity against golden data, with some gaps",
      "Comprehensive suites, all passing, covering every report's numbers")},
  # ---------- Data correctness ----------
  "data_completeness": {"type": "score",
    "instructions": "Judge whether reports compute on the full dataset or silently on a sample/truncated subset, and whether the user is told.",
    "criteria": lv(
      "Reports silently use partial data and disagree with each other",
      "Many reports use a sample without telling the user",
      "Some reports use a sample; the user is told on most of them",
      "Sampling is rare and always disclosed",
      "All reports compute on the full dataset")},
  "data_integrity": {"type": "score",
    "instructions": "Judge data integrity across ingest, storage and aggregation: deduplication, money rounding, joins (e.g. CID matched with or without routing), identical results between implementations, multi-user data isolation.",
    "criteria": lv(
      "Data is frequently corrupted, duplicated or mis-joined",
      "Several integrity problems affect totals",
      "Totals are right; some joins/aggregations in secondary reports are questionable",
      "Integrity is good with minor edge cases",
      "Integrity is proven by tests at every stage")},
}

GROUPS = {
  "UI/UX": ["ux_terminology", "ux_focus", "ux_design_system", "ux_standalone"],
  "Logic": ["logic_definitions", "logic_bugs", "logic_verification"],
  "Data correctness": ["data_completeness", "data_integrity"],
}

body = json.dumps({"model": "jev-latest", "state": state, "questions": Q}).encode()
req = urllib.request.Request("https://api.typesafe.ai/v1/systemone", data=body, headers={
    "Authorization": "Bearer " + os.environ["TYPESAFE_API_KEY"],
    "Content-Type": "application/json",
    "TypeSafe-Danger-Zone-Long-Context": "true",
})
try:
    res = json.load(urllib.request.urlopen(req, timeout=180))
except urllib.error.HTTPError as e:
    sys.exit(f"HTTP {e.code}: {e.read().decode()[:2000]}")
json.dump(res, open(os.path.join(HERE, "jev_result.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)

a = res["answers"]
print("model:", res.get("model"), "usage:", res.get("usage"))
for g, ids in GROUPS.items():
    tens = [a[i]["score"] / 4 * 10 for i in ids]
    print(f"\n== {g}: {sum(tens)/len(tens):.1f}/10")
    for i in ids:
        x = a[i]
        top = max(x["probabilities"], key=lambda k: x["probabilities"][k])
        print(f"  {i:20s} {x['score']/4*10:4.1f}/10  conf={x['confidence']:.2f}  top={top}: {x['legend'][top]}")

"""Kiểm tra giao diện (HTML/CSS/JS) và chỗ nối với máy chủ Rust.

Tách ở 4.4 từ test_dashboard.py (bản đầy đủ, gồm test máy chủ Python: legacy/tests/).
Các khẳng định về máy chủ đọc mã nguồn Rust (rust/app/src); hành vi máy chủ do replay.mjs kiểm.
"""
import importlib.util
import csv
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
import urllib.parse
import urllib.request
from unittest import mock
from datetime import date, datetime, timedelta
from pathlib import Path
from threading import Event, Lock, Thread

ROOT = Path(__file__).resolve().parents[1]
RUST_SOURCE = "".join(p.read_text(encoding="utf-8") for p in sorted((ROOT / "rust" / "app" / "src").glob("*.rs")))


class DashboardCoreModuleTests(unittest.TestCase):
    """dashboard-core.js là nguồn duy nhất cho logic normalize/classify/enrich."""

    CORE = ROOT / "dashboard-core.js"
    HTML = ROOT / "V2_0_Call_Dashboard_MPT.html"
    WORKER = ROOT / "dashboard-csv-worker.js"

    def test_core_module_exists_and_is_dom_free(self):
        src = self.CORE.read_text(encoding="utf-8")
        no_comments = __import__("re").sub(r"/\*.*?\*/|(^|[^:])//.*$", r"\1",
                                          src, flags=__import__("re").S | __import__("re").M)
        for bad in ("document.", "localStorage.", "getElementById", "Plotly.", "window."):
            self.assertNotIn(bad, no_comments, f"dashboard-core.js chứa {bad}")

    def test_html_loads_core_before_the_main_script(self):
        html = self.HTML.read_text(encoding="utf-8")
        self.assertIn('<script src="/dashboard-core.js"></script>', html)
        self.assertLess(html.index('src="/dashboard-core.js"'),
                        html.rindex("function updateDashboardWithFilters"))

    def test_worker_imports_core(self):
        self.assertIn("importScripts('/dashboard-core.js')", self.WORKER.read_text(encoding="utf-8"))

    def test_foundation_defs_moved_out_of_html(self):
        html = self.HTML.read_text(encoding="utf-8")
        for token in (
            "function classifyCall(rec){",
            "function enrichData(arr",
            "function filterData(rows,",
            "function normalizeCallRecord(raw",
            "function dedupByUUID(rows){",
            "const CONN_TYPES =",
            "const Fail_Hangup_cause =",
            "function mapPrefix(caller){",
            # cụm tổng hợp overview -> dashboard-core.js (Milestone 1c)
            "function computeCallCounts(rows){",
            "function aggregateOverview(rows){",
            "function minutesPerDay(rows){",
        ):
            self.assertNotIn(token, html, f"HTML vẫn còn định nghĩa trùng: {token}")
        # phần render vẫn ở HTML và vẫn gọi các hàm đó (giờ từ core)
        self.assertIn("aggregateOverview(", html)
        self.assertIn("enrichData(", html)

    def test_node_core_suite_passes(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node không có sẵn")
        proc = subprocess.run(
            [node, "--test", str(ROOT / "tests" / "core.test.mjs")],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            encoding="utf-8", errors="replace", cwd=str(ROOT),
        )
        self.assertEqual(proc.returncode, 0, proc.stdout or "<no output>")


class WorkerProtocolTests(unittest.TestCase):
    """Worker bền: giao thức message + fallback main-thread."""

    WORKER = (ROOT / "dashboard-csv-worker.js").read_text(encoding="utf-8")
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_worker_handles_every_message_type(self):
        for t in ("'parse'", "'ingest'", "'ingestRows'", "'reenrich'", "'cube'", "'billing'", "'page'"):
            self.assertIn("type === " + t, self.WORKER, f"worker thiếu type {t}")

    def test_worker_keeps_string_message_backcompat(self):
        # parseCSVInWorker cũ gửi chuỗi thuần -> vẫn phải trả mảng
        self.assertIn("if (typeof d === 'string')", self.WORKER)
        self.assertIn("self.postMessage(parseCSV(d))", self.WORKER)

    def test_worker_stores_state_and_builds_cube_from_it(self):
        self.assertIn("state = { deduped: [], enriched: [], nameMap: {}, gwIndex: null }", self.WORKER)
        self.assertIn("buildCube(state.enriched, msg.params", self.WORKER)

    def test_html_load_paths_use_worker_with_main_thread_fallback(self):
        html = self.HTML
        self.assertIn("const dashWorker=(()=>{", html)
        self.assertIn("dashWorker.ingest(text,", html)          # loadReportDataUrl
        self.assertIn("dashWorker.ingestRows(allRows,", html)   # file upload
        self.assertIn("dashWorker.ingestRows(rows,", html)      # applyLoadedRows (snapshot)
        # mỗi nhánh worker phải có else fallback dùng core trực tiếp
        self.assertIn("enrichData(ded.rows, accountNameMap, gatewayCidIndex)", html)


class CubeRenderPipelineTests(unittest.TestCase):
    """Milestone 3: render đọc từ cube (worker) thay vì compute*(filtered) tại chỗ."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_update_dashboard_is_async_and_fetches_cube(self):
        self.assertIn("async function updateDashboardWithFilters(){", self.HTML)
        self.assertIn("const cube = await computeCubeFor(params);", self.HTML)
        self.assertIn("dashState.cube = cached.cube || null;", self.HTML)

    def test_compute_cube_helper_prefers_worker_then_falls_back(self):
        self.assertIn("async function computeCubeFor(params,{strictServer=false}={}){", self.HTML)
        self.assertIn("dashWorker.cube(params)", self.HTML)
        self.assertIn("buildCube(enriched, params)", self.HTML)  # nhánh fallback main-thread
        self.assertIn("function cubeVal(path, fallbackFn){", self.HTML)

    def test_render_call_sites_read_from_cube(self):
        for token in (
            "cubeVal('byPrefix',",
            "cubeVal('minutesPerDay',",
            "cubeVal('timeHeatmap',",
            "cubeVal('goldenHours',",
            "cubeVal('concurrency.all',",
            "cubeVal('concurrency.byTelco',",
            "cubeVal('concurrency.ccuByTelco',",
            "cubeVal('agentPerf',",
            "cubeVal('callbackStats',",
            "cubeVal('retryPattern',",
            "cubeVal('dailyPrefixStats',",
            "cubeVal('columnHealth',",
            "cubeVal('timeAnomaly',",
            "cubeVal('overview.destinationQuality',",
            "cubeVal('topDest',",
        ):
            self.assertIn(token, self.HTML, f"thiếu {token}")
        # overview đi qua dashState.ov (đã = cube.overview) nên không cần cubeVal riêng
        self.assertIn("const ov = (cube && cube.overview) || aggregateOverview(filtered);", self.HTML)

    def test_sample_button_routes_through_worker_load_path(self):
        # trước đây tự set enriched -> worker rỗng -> cube 0 dòng
        self.assertIn("await applyLoadedRows(normalizeCallRecords(sample));", self.HTML)

    def test_sqlite_reports_use_server_bundle_and_server_side_details(self):
        for token in (
            "/api/report-bundle", "loadServerReportBundle(", "serverBackedReport=true",
            "/api/call-details", "/api/billing-report", "/api/billing-detail",
        ):
            self.assertIn(token, self.HTML)


class IncrementalRenderTests(unittest.TestCase):
    """Milestone 4: vẽ từng biểu đồ có nhả luồng -> cửa sổ không treo cứng."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_yield_frame_has_timeout_fallback_for_hidden_window(self):
        self.assertIn("function yieldFrame(){", self.HTML)
        # rAF không chạy khi cửa sổ ẩn -> phải có fallback setTimeout
        self.assertIn("requestAnimationFrame(fin)", self.HTML)
        self.assertIn("setTimeout(fin, 32)", self.HTML)

    def test_every_tab_renderer_uses_render_steps(self):
        for fn in ("renderOverviewTab", "renderQualityTab", "renderTimeTab",
                   "renderAdvancedTab"):
            body = self.HTML.split(f"function {fn}(", 1)[1].split("\n}", 1)[0]
            self.assertIn("renderSteps([", body, f"{fn} chưa dùng renderSteps")
        # renderBillingTab (đã async từ 3-billing) cũng vẽ qua renderSteps
        billing = self.HTML.split("async function renderBillingTab()", 1)[1].split("\n}", 1)[0]
        self.assertIn("await renderSteps([", billing)

    def test_ensure_tab_rendered_is_async_and_awaited_on_load(self):
        self.assertIn("async function ensureTabRendered(tabName, force=false){", self.HTML)
        self.assertIn("await ensureTabRendered(currentTab, true);", self.HTML)
        # đánh dấu đã render trước await để không render trùng khi đổi tab nhanh
        idx_add = self.HTML.index("renderedTabs.add(tabName);")
        idx_await = self.HTML.index("await renderOverviewTab(filtered, ov, colors);")
        self.assertLess(idx_add, idx_await)

    def test_load_paths_await_dashboard_update_for_progress(self):
        # loadReportDataUrl, tải file, applyLoadedRows, applyLoadedText
        self.assertGreaterEqual(self.HTML.count("await updateDashboardWithFilters();"), 3)

    def test_ccu_by_telco_returns_stats_and_meta_separately(self):
        core = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        self.assertNotIn("stats.meta = {", core)   # không gắn property lên Array nữa
        self.assertIn("return {\n    stats,\n    meta: {", core)

    def test_main_thread_row_cap_keeps_full_data_in_worker(self):
        worker = (ROOT / "dashboard-csv-worker.js").read_text(encoding="utf-8")
        html = self.HTML
        # worker giữ toàn bộ, chỉ gửi về main thread tối đa cap dòng
        self.assertIn("state.enriched.slice(0, cap)", worker)
        self.assertIn("accountIds: accountIds", worker)   # danh sách account đủ, không bị cap
        self.assertIn("telcos: telcos", worker)
        self.assertIn("const MAIN_ROW_CAP=", html)
        self.assertIn("cap:MAIN_ROW_CAP", html)
        # cube/page vẫn tính trên state.enriched đầy đủ
        self.assertIn("buildCube(state.enriched", worker)
        self.assertIn("filterData(state.enriched", worker)
        # snapshot cho nguồn CSV: lưu chuỗi thô thay vì hàng chục nghìn object
        self.assertIn("async function snapshotSaveText(text,meta,count,sourceUrl)", html)
        self.assertIn("text = null;", html)   # giải phóng chuỗi CSV sớm

    def test_billing_tab_runs_in_worker_with_shared_filter(self):
        core = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        worker = (ROOT / "dashboard-csv-worker.js").read_text(encoding="utf-8")
        self.assertIn("function billingRows(rows, cfg){", core)
        self.assertIn("type === 'billing'", worker)
        self.assertIn("billingRows(state.enriched, cfg)", worker)
        # HTML: getBillingRows chỉ còn là wrapper mỏng, renderBillingTab async qua worker
        self.assertIn("function getBillingRows(cfg){ return billingRows(enriched || [], cfg); }", self.HTML)
        self.assertIn("async function renderBillingTab(){", self.HTML)
        self.assertIn("await dashWorker.billing(cfg)", self.HTML)

    def test_billing_quick_ranges_use_full_dataset_metadata(self):
        self.assertIn("function setBillingRangePreset(preset)", self.HTML)
        self.assertIn("resolveDateRangePreset(preset,min,max)", self.HTML)
        self.assertIn("setBillingRangePreset('all')", self.HTML)
        self.assertIn("setBillingRangePreset('latest')", self.HTML)
        self.assertNotIn("function setBillingRangeDays(days)", self.HTML)

    def test_operational_alerts_are_computed_in_full_data_cube(self):
        core = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        # Lời gọi trải nhiều dòng (truyền thêm overview/columnHealth/dailyPrefixStats),
        # nên chỉ cần khẳng định alerts được tính ngay trong cube đầy đủ.
        self.assertIn("operationalAlerts: computeOperationalAlerts(rows,", core)
        self.assertIn("cubeVal('operationalAlerts'", self.HTML)
        self.assertIn("scope:{mode:'full'", core)


class FrontendRegressionTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.dashboard_html = (
            (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
            + (ROOT / "dashboard.css").read_text(encoding="utf-8")
            + (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        )
        cls.server_source = RUST_SOURCE

    def test_dashboard_bootstraps_after_late_report_functions(self):
        function_position = self.dashboard_html.index("function plotDirectionSplit")
        bootstrap_position = self.dashboard_html.rindex("loadDataFromUrlParam()")
        self.assertGreater(bootstrap_position, function_position)
        # Bootstrap chạy đúng một lần; không tải được từ URL thì mời dùng lại dữ liệu cũ.
        bootstrap = "loadDataFromUrlParam().then(loaded=>{ if(!loaded) offerLastSnapshot(); });"
        self.assertEqual(self.dashboard_html.count(bootstrap), 1)

    def test_loading_and_accessibility_hooks_exist(self):
        for token in (
            "reportLoading",
            "cancelReportLoad",
            'aria-live="polite"',
            'class="skip-link"',
            'id="uiInfoPopover"',
            "aria-current",
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertNotIn("ⓘ", self.dashboard_html)
        self.assertIn('aria-label="Xem giải thích:', self.dashboard_html)
        self.assertIn('>i</button>', self.dashboard_html)
        self.assertNotIn('class="info-btn" aria-label="Giải thích:', self.dashboard_html)
        self.assertIn("body.adw button.info-btn", self.dashboard_html)

    def test_ai_assistant_uses_responsive_side_sheet(self):
        for token in (
            "--ask-sheet-w:clamp(360px,40vw,420px)",
            "body.adw.ask-panel-open .adw-body",
            "body.adw.ask-panel-open::before",
            "document.body.classList.add('ask-panel-open')",
            "event.ctrlKey && event.key==='/'",
            "requestAnimationFrame(()=>document.getElementById('askQuestionInput')?.focus())",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_overview_kpis_use_primary_status_and_compact_secondary_rows(self):
        for token in (
            'class="kpi-primary-grid"',
            'class="kpi kpi-status" id="kpi_conn"',
            'class="kpi-secondary-grid"',
            'id="kpi_minutes"',
            'Trung vị số ngẫu nhiên (RN)',
            'const KPI_THRESHOLDS=Object.freeze',
            'data-severity="warn"',
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertNotIn('id="kpi_max_cf" class="kpi compact tone-red"', self.dashboard_html)

    def test_empty_states_replace_zero_charts_and_group_repetition(self):
        for token in (
            "function renderEmptyState(container,",
            'id="reportEmptyState"',
            'id="gatewayGroupEmpty"',
            'id="cidGroupEmpty"',
            "function syncGlobalEmptyState",
            "details.hidden=true",
            "card.classList.add('has-empty-state')",
            "const CID_REPORT_SELECTOR",
            "const GATEWAY_REPORT_IDS",
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertNotIn("body.innerHTML='<div class=\"report-stat-note\">Không có số liệu", self.dashboard_html)

    def test_billing_defaults_to_main_range_and_requires_rate_for_money_charts(self):
        for token in (
            'id="billUseOwnRange"',
            'id="billingOwnRangeFields"',
            'id="billingRateEmpty"',
            "function syncBillingRangeMode()",
            "function updateBillingRateState(cfg)",
            "startDate: ownRange ? val('billStartDate') : val('startDate')",
            "setKpi('billKpiCostText', cfg.rate ? UIFormat.vnd(t.cost) : '—')",
            'Xuất CSV tổng hợp',
            'Xuất chi tiết từng cuộc',
            '<summary>Cách tính</summary>',
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertNotIn('Export CSV tổng hợp', self.dashboard_html)

    def test_visible_copy_uses_consistent_vietnamese_labels(self):
        for token in (
            "const UI_LABELS = Object.freeze",
            "statusLabel('Connected')",
            "Bảng điều khiển cuộc gọi MPT",
            "Tỷ lệ cuộc gọi ngắn",
            "Lượt gọi lại",
            "Cuộc gọi, phút và tỷ lệ fail theo Gateway",
            "Nguyên nhân kết thúc",
            "Không thể xuất CSV vì chưa có dữ liệu gọi lại",
        ):
            self.assertIn(token, self.dashboard_html)
        for stale_copy in (
            "Không có cuộc gọi Connected",
            "Short Call Rate trong Connected",
            "Account summary",
            "Retry rate cao",
            "Phân bổ số lượng cuộc gọi theo Gateway",
            "Phân bổ Hangup Cause theo Gateway",
            ">Export CSV<",
            ">Huỷ<",
        ):
            self.assertNotIn(stale_copy, self.dashboard_html)

    def test_css_cleanup_stays_within_ux30_budgets(self):
        html = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
        css = (ROOT / "dashboard.css").read_text(encoding="utf-8")
        core = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        self.assertLess(len(re.findall(r'style="[^"]*"', html)), 80)
        self.assertLessEqual(css.count("!important"), 5)
        token_end = "/* /UX-30: centralized legacy and chart color tokens. */"
        self.assertIn(token_end, css)
        self.assertEqual(re.findall(r"#[0-9a-fA-F]{3,8}\b", css.split(token_end, 1)[1]), [])
        self.assertLessEqual(len(re.findall(r"#[0-9a-fA-F]{3,8}\b", html + core)), 10)

    def test_mac07_tokens_are_named_by_role_not_hex(self):
        html = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
        css = (ROOT / "dashboard.css").read_text(encoding="utf-8")
        self.assertNotIn("--ux-color-", css + html)
        for token in ("--chart-cat-1:", "--chart-pastel-1:", "--paper-bg:", "--toast-bg:", ".tone-bad{", ".tone-good{"):
            self.assertIn(token, css)
        self.assertLessEqual(len(re.findall(r'style="[^"]*"', html)), 12)

    def test_responsive_layout_covers_tablet_and_mobile_breakpoints(self):
        for token in (
            'id="mobileFilterToggle"',
            'id="mobileFilterSheet"',
            "function scheduleVisiblePlotResize()",
            "setTimeout(()=>",
            "},150);",
            "@media(min-width:1024px) and (max-width:1279px)",
            "@media(min-width:900px) and (max-width:1023px)",
            "@media(max-width:899px)",
            "@container report-layout (max-width:933px)",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_db_refresh_uses_delayed_skeleton_and_reserves_modal_for_mpt(self):
        for token in (
            "function beginReportSkeleton()",
            "},400);",
            "report-skeleton-active",
            "const skeletonToken=readOnly?beginReportSkeleton():0",
            "if(readOnly) setReportLoading(false)",
            "else setReportLoading(true,'Đang đồng bộ MPT và dựng báo cáo…')",
            "endReportSkeleton(skeletonToken)",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_settings_use_sticky_catalog_and_dedicated_sections(self):
        for token in (
            'class="settings-layout"',
            'class="settings-catalog"',
            'data-settings-target="settingsConnection"',
            'data-settings-target="settingsAppearance"',
            'id="settingsAppearanceContent"',
            'id="settingsAnalysisSaved"',
            'id="settingsAppearanceSaved"',
            "document.querySelectorAll('.settings-catalog-item')",
            "position:sticky;top:calc(var(--chrome-h) + 16px)",
            "body.adw .settings-section.settings-active{display:block}",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_worker_is_available(self):
        worker = ROOT / "dashboard-csv-worker.js"
        self.assertTrue(worker.exists())
        self.assertIn("self.onmessage", worker.read_text(encoding="utf-8"))

    def test_update_scope_is_separate_from_viewing_account_filter(self):
        for token in (
            'id="updateScopePopover"',
            'id="updateScopeButton"',
            'id="mptAccountList"',
            'id="accountDropdown"',
            "const configuredSyncAccountIds=mode==='view'?[]:mptSelectedAccountIds()",
            "[...new Set([...accountIds,...configuredSyncAccountIds])]",
            "params.set('sync_account_id'",
            'Cập nhật luôn tải các <strong>tài khoản đang xem</strong>',
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertIn('sync_params.remove("sync_account_id")', self.server_source)

    def test_mpt_connection_manager_lives_in_settings(self):
        for token in ('id="settingsConnectionContent"', "move('#mptConnectionManager','settingsConnectionContent')", 'id="connectionEmptySettings"'):
            self.assertIn(token, self.dashboard_html)
        self.assertIn("classList.add('btn-danger')", self.dashboard_html)

    def test_closed_dialogs_do_not_leak_into_the_bottom_of_report_tabs(self):
        self.assertIn("body.adw dialog.adw-dialog:not([open]){display:none}", self.dashboard_html)
        self.assertIn(".mapping-panel{margin-top:12px}", self.dashboard_html)
        self.assertNotIn(".mapping-panel{display:none", self.dashboard_html)

    def test_kpi_drilldown_dialog_has_content_and_restores_focus(self):
        for token in ('id="callDrilldownDialog"', 'id="callDrilldownBody"', 'function initDrilldownTriggers()', "trigger.focus()"):
            self.assertIn(token, self.dashboard_html)

    def test_legacy_mpt_source_dialog_is_removed(self):
        self.assertNotIn('id="mptSourcePanel"', self.dashboard_html)
        self.assertNotIn('id="openMptSource"', self.dashboard_html)
        self.assertIn("['updateScopeButton','updateScopePopover']", self.dashboard_html)

    def test_loading_overlay_can_be_dismissed_after_a_failure(self):
        for token in (
            'id="closeReportLoad"',
            "function dismissReportLoading",
            "event.key!=='Escape'",
            "url.searchParams.delete('csv')",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_main_filter_warns_when_range_falls_outside_loaded_data(self):
        for token in (
            'id="mainFilterScope"',
            "function updateFilterScopeNotice",
            "button.addEventListener('click',()=>runUnifiedReport('view'))",
            "Xem khoảng này",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_report_run_is_not_blocked_by_a_missing_account_list(self):
        self.assertIn(
            "button.disabled=!mptActiveProfileId||mptActiveProfile()?.credentialAvailable===false",
            self.dashboard_html,
        )

    def test_multi_account_progress_is_polled_and_served(self):
        for token in ("/api/export-progress", "startReportProgressPolling", "Đang tải tài khoản "):
            self.assertIn(token, self.dashboard_html)
        self.assertIn('"/api/export-progress"', self.server_source)

    def test_yaru_shell_replaces_the_old_control_panel(self):
        for token in (
            '<link rel="stylesheet" href="/dashboard.css">',
            'class="adw-headerbar"',
            'class="adw-filterbar"',
            'id="adwSidebar"',
            'id="adwClamp"',
            'id="appMenu"',
            'id="updateScopePopover"',
            '<dialog id="filesDialog"',
            '<dialog id="optionsDialog"',
            '<dialog id="mappingDialog"',
            "classList.add('adw')",
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertNotIn("classList.add('dashboard-v2')", self.dashboard_html)

    def test_ubuntu_accent_and_local_fonts_are_used(self):
        self.assertIn("#E95420", self.dashboard_html)
        for name in ("UbuntuSans-variable.woff2", "NotoSans-vietnamese.woff2"):
            self.assertTrue((ROOT / "vendor" / name).exists(), name)
            self.assertIn(f"vendor/{name}", self.dashboard_html)
            self.assertIn(f'"/vendor/{name}"', self.server_source)
        # Ubuntu Sans không có glyph tiếng Việt nên phải có font phủ đúng dải đó.
        self.assertIn("U+1EA0-1EF9", self.dashboard_html)

    def test_woff2_is_served_with_a_font_mime_type(self):
        self.assertIn('"woff2" => "font/woff2"', self.server_source)

    def test_dark_appearance_is_whole_page_via_html_attribute(self):
        # Chế độ tối cũ chỉ áp một nửa (khung sáng, chip tối). MAC-02 làm lại bằng
        # <html data-appearance>, đặt trước lần vẽ đầu; không dùng class .dark trên body
        # vì toàn bộ lớp giao diện viết body.adw:not(.dark).
        css = (ROOT / "dashboard.css").read_text(encoding="utf-8")
        for token in ("window.mptApplyAppearance", "dataset.appearance", "localStorage.getItem('mpt.appearance')", 'id="appearanceMode"'):
            self.assertIn(token, self.dashboard_html)
        self.assertLess(self.dashboard_html.index("window.mptApplyAppearance"), self.dashboard_html.index("<body"))
        for token in ("toggleDark", "classList.add('dark')", "CHART_CATEGORY_COLORS_DARK"):
            self.assertNotIn(token, self.dashboard_html)
        self.assertIsNone(re.search(r"body(\.adw)?\.dark", self.dashboard_html + css))
        self.assertIn("html[data-appearance=dark] body.adw:not(.dark){", css)

    def test_charts_follow_the_yaru_theme(self):
        for token in ("function adwPlotTheme", "function plotLayout", "__adwThemed"):
            self.assertIn(token, self.dashboard_html)

    def test_plot_render_removes_stale_no_data_message(self):
        # Plotly.react giữ lại HTML do showNoData() chèn từ lần render rỗng
        # trước đó, nên phải xóa node này trước khi dựng biểu đồ có dữ liệu.
        self.assertIn("target.querySelectorAll(':scope > .no-data')", self.dashboard_html)
        self.assertIn("forEach(node=>node.remove())", self.dashboard_html)

    def test_account_dropdown_lists_every_account_of_the_connection(self):
        # Tải 1 account xong vẫn phải chọn được account khác: danh sách lấy từ
        # toàn bộ account của kết nối, không chỉ account có trong dữ liệu đã tải.
        self.assertIn("new Set([...mptAccounts.map(item=>String(item.id)), ...loadedIds])", self.dashboard_html)

    def test_main_filter_shows_unapplied_changes(self):
        for token in ("function markFilterDirty", "#applyDateRange,#applyMoreFilters", ".dirty"):
            self.assertIn(token, self.dashboard_html)

    def test_date_range_picker_separates_dates_from_daily_hours(self):
        for token in (
            "Khoảng ngày", "Khung giờ mỗi ngày", 'id="allDayTime"',
            'data-time-preset="08:00,17:00"', "function syncAllDayTimeControl",
            "Nhập giờ theo định dạng 24 giờ HH:mm.", "Từ đầu tháng",
            "${startTime}–${endTime} mỗi ngày", 'id="cancelDateRange"',
            "setDateInputs(dateDraft.startDate,dateDraft.endDate)",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_topbar_popovers_use_compact_controls(self):
        for token in (
            "account-dropdown-toolbar",
            "body.adw #accountDropdownList #accountSearch",
            "grid-template-columns:minmax(0,1fr) auto auto",
            "body.adw .more-filters-popover :is(input,select)",
            "box-sizing:border-box",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_unified_filter_owns_sync_and_report_update(self):
        for token in (
            'id="mainMptProfile"', 'id="updateReport"', '>Cập nhật</button>',
            'id="applyFilter" type="button" hidden', 'id="dataFreshnessDialog"',
            "runUnifiedReport('view')", "runUnifiedReport('update')",
            "function showDataFreshness", "X-MPT-Last-Call", "parsed.searchParams.set('sync','none')",
            'id="mainDirection"', '>Gọi ra</option>', '>Gọi vào</option>',
            'id="mainHangup"', 'id="mainCallType"',
            "function runUnifiedReport(mode='view')", "{view:'none',update:'update',force:'force'}",
            "let reportRequestSeq=0", "datasetToken:requestId",
            "setReportActionsBusy(true,syncMode)",
            "/api/data-status?profile_id=",
        ):
            self.assertIn(token, self.dashboard_html)
        self.assertIn('"/api/data-status"', self.server_source)
        worker = (ROOT / "dashboard-csv-worker.js").read_text(encoding="utf-8")
        self.assertIn("token < state.datasetToken", worker)

    def test_header_exposes_freshness_and_single_update_action(self):
        for token in (
            'id="dataFreshnessSummary"',
            'id="headerCancelUpdate"',
            'data-menu="view-db"',
            'data-menu="force-update"',
            "function updateDataFreshnessSummary",
            "Thiếu ${missing.length} ngày · bấm Cập nhật",
            "update.textContent=`Đang cập nhật… ${done}/${progress.total}`",
            "runUnifiedReport('force')",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_report_url_restores_direction_and_account_scope(self):
        # Mở lại URL đã lọc phải đồng bộ control với chính dataset đó. Nếu không,
        # đổi Hướng gọi ở lần kế tiếp sẽ âm thầm gửi account_id=0 (tất cả).
        for token in (
            "function reportScopeFromDataUrl(dataUrl)",
            "function applyReportScopeToControls(scope)",
            "mainDirection: params.get('outbound')",
            "activeReportAccountIds=scope.accountIds.slice()",
            "refreshAccountFilter(requestScope&&Array.isArray(requestScope.accountIds)",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_account_labels_separate_fetching_from_viewing(self):
        self.assertIn("Tài khoản cần tải", self.dashboard_html)
        self.assertIn("Tài khoản đang xem", self.dashboard_html)

    def test_last_dataset_is_remembered_and_offered_again(self):
        for token in (
            'id="restoreBanner"',
            "function snapshotSave",
            "function offerLastSnapshot",
            "SNAPSHOT_MAX_ROWS",
        ):
            self.assertIn(token, self.dashboard_html)

    def test_duplicate_connection_is_confirmed_before_saving(self):
        self.assertIn("function mptFindDuplicateProfile", self.dashboard_html)

    def test_changed_username_saves_new_connection_instead_of_overwriting(self):
        # Doi ten dang nhap cua ket noi dang chon -> hoi, va luu thanh ket noi moi (id rong)
        self.assertIn("Tên đăng nhập khác với kết nối", self.dashboard_html)
        self.assertIn("payload.id=undefined;", self.dashboard_html)

    def test_html_mapping_export_is_gone(self):
        for token in ("saveMapIntoHtml", "exportHTMLWithMapping", "dashboard_with_mapping.html"):
            self.assertNotIn(token, self.dashboard_html)
        # Export/Import JSON vẫn còn
        self.assertIn('id="exportMap"', self.dashboard_html)

    def test_dead_v2_layer_is_removed(self):
        self.assertNotIn("dashboard-v2", self.dashboard_html)
        self.assertNotIn("--v2-canvas", self.dashboard_html)

    def test_root_opens_integrated_dashboard(self):
        self.assertIn('.route("/", native(get(static_files::serve)))', self.server_source)
        self.assertIn('.route("/mpt_filter.html", native(get(static_files::legacy_page)))', self.server_source)
        self.assertIn('format!("/?csv={encoded}")', self.server_source)


class CidTabTests(unittest.TestCase):
    """Tab Vong doi CID: markup, dispatch render va cac the bao cao."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_tab_va_cac_the_bao_cao_co_mat(self):
        self.assertIn('data-tab="cid"', self.HTML)
        self.assertIn("<span>Vòng đời CID</span>", self.HTML)
        for card in ("panel_cid_coverage", "chart_cid_availability", "chart_cid_mttr",
                     "table_cid_mttr_telco", "table_cid_duty", "panel_cid_waste"):
            self.assertIn(f'id="{card}"', self.HTML, f"thiếu thẻ {card}")

    def test_render_duoc_noi_vao_ensure_tab_rendered(self):
        self.assertIn("else if(tabName==='cid') renderCidTab();", self.HTML)
        # Tab CID nay co trong REPORT_LAYOUT (nguon duy nhat) voi primary/secondary
        self.assertIn("cid:{ primary:", self.HTML)
        # cac thanh phan tom tat/nhom CID duoc chen dong theo anchor
        self.assertIn("function positionCidExtras()", self.HTML)
        self.assertIn("firstCidCard.parentNode.insertBefore(summary, firstCidCard)", self.HTML)

    def test_tab_luoi_nap_qua_api_rieng_khong_an_theo_bo_loc_CDR(self):
        self.assertIn("fetch('/api/cid-events?'", self.HTML)
        self.assertIn("function loadCidEvents(sync, quiet)", self.HTML)
        # doi ky/ket noi chi doc lai cache (quiet, khong goi MPT); goi MPT khi bam nut
        self.assertIn("loadCidEvents(false, true);", self.HTML)
        self.assertIn("t.id === 'cidSyncBtn'", self.HTML)

    def test_moc_cua_so_lay_tu_meta_chu_khong_suy_tu_du_lieu(self):
        # neu suy tu su kien dau tien thi mau so duty cycle se co gian theo du lieu
        self.assertIn("function cidWindowBounds()", self.HTML)
        self.assertIn("computeCidDutyCycle(cidTimeline(), cidWindowBounds())", self.HTML)

    def test_bao_cao_cid_theo_ky_cua_thanh_loc(self):
        # Tab CID theo ky + tai khoan cua thanh loc nhu moi tab, khong tu dat lai bo loc chinh
        self.assertIn("function cidPeriod()", self.HTML)
        self.assertNotIn("applyCidMonthScope", self.HTML)
        self.assertIn("days:String(days)", self.HTML)
        self.assertIn("if(offerSync && confirm(offerSync))", self.HTML)
        # the Khoa/Reactive khong co bo loc ky / account rieng
        for gone in ("cidBdAccount", "cidBdFrom", "cidBdTo", "cidBdRun"):
            self.assertNotIn('id="%s"' % gone, self.HTML)

    def test_bang_ty_le_hoat_dong_di_theo_pham_vi_routing_va_duoc_viet_hoa(self):
        self.assertNotIn("computeCidDutyCycle(cidState.timeline, cidWindowBounds())", self.HTML)
        self.assertIn("Tỷ lệ hoạt động từng CID", self.HTML)
        self.assertIn("Thời gian khôi phục TB", self.HTML)
        self.assertIn("<th class=\"u-inline-30130854\">Routing</th>", self.HTML)

    def test_mau_so_kha_dung_lay_tu_CDR_de_khong_bi_quan(self):
        self.assertIn("function cidUniverseFromCdr(rows)", self.HTML)
        self.assertIn("universeByTelco: universe", self.HTML)


class CidDot3Tests(unittest.TestCase):
    """Dot 3: ap luc chan, dot can quet, ton that."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    CORE = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")

    def test_the_bao_cao_moi_co_mat_va_duoc_ve(self):
        for card in ("chart_cid_pressure", "table_cid_bursts", "panel_cid_loss"):
            self.assertIn(f'id="{card}"', self.HTML, f"thiếu thẻ {card}")
        self.assertIn("safePlot('chart_cid_pressure'", self.HTML)
        self.assertIn("renderCidBurstTable();", self.HTML)
        self.assertIn("renderCidLoss();", self.HTML)

    def test_ap_luc_chi_dem_block_khong_dem_reactive(self):
        # gop reactive vao se lam duong ap luc nhan doi mot cach vo nghia
        self.assertIn("if(!ev || ev.kind !== 'block') return;", self.CORE)

    def test_nguong_burst_dung_MAD_va_phai_noi_ro_nguon_nguong(self):
        # trung binh + do lech chuan se bi chinh cac dot can quet thoi phong
        self.assertIn("const mad = med(counts.map", self.CORE)
        self.assertIn("thresholdSource", self.CORE)
        self.assertIn("r.thresholdSource === 'floor'", self.HTML)

    def test_ton_that_suy_tu_nen_quan_sat_duoc_va_canh_bao_khi_thieu_mau(self):
        self.assertIn("lostConnections = wastedCalls * baseConnectRate", self.CORE)
        self.assertIn("reliable:", self.CORE)
        self.assertIn("Mẫu nền quá nhỏ", self.HTML)
        # tien chi la cuoc thoai, khong phai gia tri nghiep vu
        self.assertIn("Tiền chỉ tính phần cước thoại", self.HTML)


class CidDot4Tests(unittest.TestCase):
    """Dot 4: tai vs rui ro, chi bao som. Ca hai deu ra ket qua AM TINH."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    CORE = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")

    def test_the_bao_cao_moi_co_mat_va_duoc_ve(self):
        for card in ("chart_cid_load_risk", "panel_cid_precursors"):
            self.assertIn(f'id="{card}"', self.HTML, f"thiếu thẻ {card}")
        self.assertIn("safePlot('chart_cid_load_risk'", self.HTML)
        self.assertIn("renderCidPrecursors();", self.HTML)

    def test_bieu_do_tai_ve_ca_hai_duong_de_lo_bay_thanh_phan_mau(self):
        # chi ve duong "tat ca CID" se cho ra duong cong lieu-dap-ung dep nhung gia
        self.assertIn("eligibleOnly:true", self.HTML)
        self.assertIn("Chỉ CID từng bị khoá", self.HTML)
        self.assertIn("ẢO GIÁC do thành phần mẫu", self.HTML)

    def test_loai_tru_ngay_dang_bi_khoa_va_ngay_thieu_horizon(self):
        self.assertIn("excludedAlreadyBlocked", self.CORE)
        self.assertIn("excludedNoRoom", self.CORE)
        self.assertIn("excludedNeverBlocked", self.CORE)

    def test_ba_ket_luan_tach_bach_khong_gop_mau_nho_voi_am_tinh(self):
        # gop lai se sinh cau "khong chi so nao dat nguong" ngay canh bang day
        # chi so vuot nguong — mau thuan ngay tren man hinh
        self.assertIn("insufficientSample", self.CORE)
        self.assertIn("Chưa thể kết luận về khả năng cảnh báo sớm", self.HTML)
        self.assertIn("Chưa tìm thấy dấu hiệu đủ ổn định để cảnh báo", self.HTML)
        self.assertIn("chưa nên bật cảnh báo tự động", self.HTML)


class CidSignalPatternTests(unittest.TestCase):
    """Nguyen tac don/kep truoc khi khoa + hai moc 24h/48h."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    CORE = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")

    def test_hai_moc_24h_do_va_48h_chet(self):
        self.assertIn("const CID_DEAD_AFTER_MIN = 2880;", self.CORE)
        self.assertIn("const CID_WARN_AFTER_MIN = 1440;", self.CORE)
        self.assertIn("atRisk:", self.CORE)
        self.assertIn("recoveredAfterWarn:", self.CORE)
        self.assertIn("Đỏ &gt;24h", self.HTML)
        self.assertIn("Chết &gt;48h", self.HTML)
        # cai gia cua moc do phai nhin thay duoc
        self.assertIn("Đã chuyển đỏ nhưng vẫn quay lại", self.HTML)

    def test_the_don_kep_co_mat_va_duoc_ve(self):
        self.assertIn('id="panel_cid_signals"', self.HTML)
        self.assertIn("renderCidSignals();", self.HTML)
        self.assertIn('id="cidSignalWindow"', self.HTML)

    def test_ba_tin_hieu_va_nguong_lay_tu_doi_chung(self):
        for token in ("causeShare", "avgBillsec", "callsPerHour"):
            self.assertIn(token, self.CORE, f"thiếu tín hiệu {token}")
        self.assertIn("__percentile", self.CORE)
        self.assertIn("hiPercentile", self.CORE)
        # nguong suy bien phai duoc bao ra
        self.assertIn("durationDegenerate", self.CORE)
        self.assertIn("nhiều thời điểm bình thường cũng không có cuộc nào kết nối", self.HTML)

    def test_luon_co_nen_doi_chung_de_so_sanh(self):
        self.assertIn("controlPct", self.CORE)
        self.assertIn("lift:", self.CORE)
        self.assertIn("Mức phổ biến", self.HTML)

    def test_canh_bao_khi_luong_chinh_chi_giu_mau_bi_cat(self):
        # dashState.filtered bi cap o MAIN_ROW_CAP; khong bao thi cac ti le trong
        # nhu tinh tren toan bo du lieu
        self.assertIn("function cidSampleWarning()", self.HTML)
        self.assertIn("mẫu bị cắt", self.HTML)
        self.assertGreaterEqual(self.HTML.count("cidSampleWarning()"), 4)


class CidPerAccountAndPerfTests(unittest.TestCase):
    """Tin hieu theo tung account, ngay hoat dong, va cac toi uu."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    CORE = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")

    def test_bang_tin_hieu_theo_tung_account(self):
        self.assertIn('id="table_cid_signals_account"', self.HTML)
        self.assertIn("renderCidSignalsByAccount();", self.HTML)
        self.assertIn("function computeSignalsByAccount", self.CORE)

    def test_dem_ngay_co_luu_luong_chu_khong_dem_ngay_lich(self):
        # du lieu that co Chu nhat gan bang 0 va mot dai 5 ngay gian doan
        self.assertIn("function countActiveDays", self.CORE)
        self.assertIn("ngày có phát sinh cuộc gọi", self.HTML)
        self.assertIn("khoảng có lưu lượng đều", self.HTML)

    def test_khong_con_mang_hits_va_khong_quet_lai_CDR(self):
        self.assertIn("sampleLimit", self.CORE)
        self.assertNotIn("leaks.hits.map", self.CORE)
        self.assertIn("leaks.outside.avgBillsec", self.CORE)

    def test_dung_chung_cua_so_precursor_va_leaks(self):
        self.assertIn("function buildPrecursorWindows", self.CORE)
        self.assertIn("o.windows", self.CORE)
        self.assertIn("function cidLeaks(rows)", self.HTML)
        self.assertIn("function cidWindows(rows, hours)", self.HTML)

    def test_duong_kha_dung_rut_gon_bang_ham_giu_DAY(self):
        # giu max se che mat chinh cac dot tut — thu duy nhat dang nhin
        self.assertIn("function downsampleSeriesMin", self.CORE)
        self.assertIn("downsampleSeriesMin(series[t].times", self.HTML)


class OverviewMinutesByDirectionTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_bieu_do_phut_theo_cum_nam_o_tab_tong_quan(self):
        self.assertIn('id="chart_minutes_day" class="card small" data-tab="overview"', self.HTML)
        self.assertIn("'overviewHighlights','chart_minutes_day','chart_minutes_account'", self.HTML)
        self.assertIn("barmode:'stack'", self.HTML)
        self.assertIn("textposition:'inside'", self.HTML)
        self.assertIn("Chiều gọi:", self.HTML)
        self.assertIn("reportTableEscape(item.name)", self.HTML)
        self.assertNotIn("escapeHtml(item.name)", self.HTML)


class GatewayHangupCauseChartTests(unittest.TestCase):
    HTML = ((ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
            + (ROOT / "dashboard.css").read_text(encoding="utf-8"))

    def test_bieu_do_phan_bo_so_cuoc_goi_theo_gateway(self):
        self.assertIn('id="chart_gateway_call_distribution"', self.HTML)
        self.assertIn("function plotGatewayCallDistribution(rows, colors)", self.HTML)
        self.assertIn("title:{text:'Cuộc gọi, phút và tỷ lệ fail theo Gateway'", self.HTML)
        self.assertIn("cubeVal('gatewayFail'", self.HTML)
        self.assertIn("safePlot('chart_gateway_call_distribution'", self.HTML)
        self.assertIn("Tỷ trọng: %{customdata[0]:.2f}%", self.HTML)
        # gộp biểu đồ phút vào: ba cột thang riêng, không trục kép
        self.assertIn("name:'Tổng phút', xaxis:'x2'", self.HTML)
        self.assertIn("name:'Tỷ lệ fail', xaxis:'x3'", self.HTML)
        self.assertNotIn("overlaying:'x'", self.HTML.split("function plotGatewayCallDistribution", 1)[1].split("function renderGatewayMinutesTable", 1)[0])
        self.assertIn("'yaxis.categoryarray':orderBy('minutes')", self.HTML)
        self.assertNotIn('id="chart_gateway_minutes"', self.HTML)
        self.assertNotIn("function plotGatewayMinutes", self.HTML)
        self.assertIn("Tỷ lệ fail: %{x:.2f}%", self.HTML)

    def test_bieu_do_phan_bo_phan_tram_theo_gateway(self):
        self.assertIn('id="chart_gateway_hangup_cause_pie"', self.HTML)
        self.assertIn("function plotGatewayHangupCausePie(rows, colors)", self.HTML)
        self.assertIn("title:'Phân bố nguyên nhân kết thúc theo Gateway (%)'", self.HTML)
        self.assertIn("type:'bar', orientation:'h'", self.HTML)
        self.assertIn("barmode:'stack', barnorm:'percent'", self.HTML)
        self.assertIn("Không gộp nguyên nhân nhỏ", self.HTML)
        self.assertIn("customdata[1]:.2f", self.HTML)
        self.assertIn(":not(#chart_gateway_hangup_cause_pie)", self.HTML)
        self.assertIn(".chart-report-card>#chart_gateway_hangup_cause_pie{height:auto;min-height:330px;display:block}", self.HTML)
        self.assertIn("#report_chart_gateway_hangup_cause_pie{height:auto;min-height:0;overflow:hidden}", self.HTML)
        self.assertIn("function fitGatewayHangupCauseCard(plot)", self.HTML)
        self.assertIn("card.style.height=`${chartHeight + legendBoxHeight + detailsHeight + 16}px`", self.HTML)
        self.assertIn("layout-full>[id^=\"chart_\"]:not(#chart_gateway_hangup_cause_pie)", self.HTML)

    def test_bieu_do_dung_chung_cube_va_render_trong_tab_advanced(self):
        self.assertIn("cubeVal('gatewayHangupCause'", self.HTML)
        self.assertIn("safePlot('chart_gateway_hangup_cause_pie'", self.HTML)
        self.assertIn("'table_gateway_fail','chart_gateway_fail_origin','chart_gateway_call_distribution','table_gateway_minutes','chart_gateway_hangup_cause_pie'", self.HTML)

    def test_bang_hangup_cause_thu_gon_theo_tung_gateway(self):
        self.assertIn('id="gatewayHangupCauseGroups"', self.HTML)
        self.assertIn("details.className = 'gateway-cause-group'", self.HTML)
        self.assertIn("details.open = openGateways.has(gateway)", self.HTML)
        self.assertIn("Tỷ trọng lỗi", self.HTML)
        self.assertIn("UIFormat.pct(item.failSharePct,2)", self.HTML)
        self.assertNotIn('id="gatewayHangupCauseTable"', self.HTML)


class AdvancedReportLayoutTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_nam_nhom_bao_cao_duoc_tao_va_dinh_vi_dong(self):
        for label in ("Cần xử lý", "Hiệu suất tài khoản", "Tra cứu cuộc gọi",
                      "Gateway & tuyến", "Số ngẫu nhiên (RN)", "Chất lượng dữ liệu"):
            self.assertIn(f"label:'{label}'", self.HTML)
        self.assertIn("function positionAdvancedGroupHeaders()", self.HTML)
        self.assertIn("updateAdvancedGroupHeaders(tabName);", self.HTML)

    def test_bon_bao_cao_xem_nhanh_duoc_chon_xuyen_nhom(self):
        expected = "primaryIds:['table_gateway_fail','chart_gateway_call_distribution','chart_rn_histogram','table_data_quality']"
        self.assertIn(expected, self.HTML)
        self.assertIn("v.primaryIds || v.order.slice(0, v.primary)", self.HTML)

    def test_thu_tu_theo_luong_chan_doan(self):
        # Đợt C: Tài khoản giữ việc cần xử lý → hiệu suất → tra cứu; Gateway/RN/dữ liệu sang tab Chẩn đoán kỹ thuật.
        self.assertIn("advanced:{ primary:4, order:['panel_alerts','chart_agent_perf','table_agent_perf','table_card'] }", self.HTML)
        diag = self.HTML.split("diag:{ primary:4,", 1)[1].split("cid:{ primary:", 1)[0]
        diag = diag.split("order:[", 1)[1]
        ordered = ["table_gateway_fail", "chart_gateway_call_distribution", "chart_gateway_hangup_cause_pie",
                   "chart_gateway_fail_timeline", "table_gateway_block_reconcile", "chart_rn_histogram",
                   "report_rn_detail", "table_data_quality"]
        positions = [diag.index(token) for token in ordered]
        self.assertEqual(positions, sorted(positions))

    def test_bao_cao_rn_chi_tiet_tham_gia_layout_va_nhom_chan_doan(self):
        diag = self.HTML.split("diag:{ primary:4,", 1)[1].split("cid:{ primary:", 1)[0]
        self.assertIn("'report_rn_cf_by_account','report_rn_detail'", diag)
        diagnostics = self.HTML.split("id:'advancedGroupDiagnostics'", 1)[1].split("},", 1)[0]
        self.assertIn("'report_rn_detail'", diagnostics)
        self.assertIn("'report_rn_detail','table_card'", self.HTML)


class CidReadabilityOnReportLayoutTests(unittest.TestCase):
    """Tom tat dau trang + nhan nhom mau xay LAI tren nen REPORT_LAYOUT/Gateway
    (khong dung PRIMARY_REPORTS/tabReportExpanded rieng nhu ban truoc — ban do
    da bi thay the boi REPORT_LAYOUT tu nhanh Gateway)."""

    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_tom_tat_va_nhan_nhom_tao_bang_JS_khong_phai_HTML_tinh(self):
        # KHONG duoc co san trong HTML tinh — neu co nghia la lai dung kieu cu
        # (dinh vi tinh, se lech khi REPORT_LAYOUT/keo-tha sap xep lai the).
        self.assertNotIn('<div id="panel_cid_summary"', self.HTML)
        self.assertNotIn('<div id="cidGroupAvail"', self.HTML)
        self.assertIn("function createCidExtras()", self.HTML)
        self.assertIn("function positionCidExtras()", self.HTML)
        self.assertIn("function renderCidSummaryStrip()", self.HTML)

    def test_dinh_vi_bang_resolveReportCard_giong_toggle_co_san(self):
        # dam bao dung DUNG co che positionReportToggles() da dung (anchor bang
        # resolveReportCard), khong tu che ra kieu dinh vi rieng de sai lech
        # voi cac the bi boc lai (chart_cid_pressure, chart_cid_load_risk).
        self.assertIn("resolveReportCard('panel_cid_coverage')", self.HTML)
        self.assertIn("resolveReportCard(g.anchor)", self.HTML)
        self.assertIn("  positionReportToggles();\n  positionCidExtras();\n  positionAdvancedGroupHeaders();\n}\napplyDashboardV2Layout();", self.HTML)
        self.assertIn("    positionReportToggles();\n    positionCidExtras();\n    positionAdvancedGroupHeaders();\n  }catch(e){}\n}", self.HTML)

    def test_4_nhom_mau_khop_dung_REPORT_LAYOUT_cid_order(self):
        for anchor in ("panel_cid_coverage", "chart_cid_pressure", "chart_cid_load_risk",
                       "table_cid_action_queue"):
            self.assertIn(f"anchor:'{anchor}'", self.HTML)

    def test_bang_ky_thuat_van_an_sau_details(self):
        self.assertIn('<details class="cid-detail-toggle">', self.HTML)
        self.assertIn("Xem số liệu phân tích chuyên sâu", self.HTML)
        self.assertIn("Xem cách hệ thống tính kết quả", self.HTML)

    def test_khong_dung_lai_co_che_PRIMARY_REPORTS_cu_rieng_cho_cid(self):
        # Co che REPORT_LAYOUT (tu nhanh Gateway) da la nguon duy nhat; khong
        # duoc tao lai bien tabReportExpanded/PRIMARY_REPORTS rieng cho cid.
        self.assertIn("const PRIMARY_REPORTS=Object.fromEntries(", self.HTML)
        self.assertNotIn("cid:savedReportExpanded('cid')", self.HTML)
        self.assertNotIn("cid:true};", self.HTML)

    def test_cid_stat_box_dung_chung(self):
        self.assertIn("function cidStatBox(value, label, hint, tone)", self.HTML)
        self.assertIn("const box = (label, value, hint, tone) => cidStatBox(value, label, hint, tone);", self.HTML)
        self.assertIn("const box = cidStatBox;", self.HTML)


class CidLifecycleExpansionTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    CORE = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")

    def test_nam_bao_cao_phan_tich_moi_co_mat(self):
        for card in ("chart_cid_recovery_survival", "table_cid_reblock",
                     "chart_cid_inventory_trend", "table_cid_action_queue",
                     "table_cid_comparison"):
            self.assertIn(f'id="{card}"', self.HTML)
        for fn in ("plotCidRecoverySurvival", "renderCidReblockTable",
                   "plotCidInventoryTrend", "renderCidActionQueue",
                   "renderCidComparison"):
            self.assertIn(f"function {fn}", self.HTML)

    def test_tinh_toan_nam_trong_core_va_duoc_xuat(self):
        for fn in ("computeCidRecoverySurvival", "computeCidReblockStats",
                   "computeCidInventoryTrend", "computeCidActionQueue",
                   "computeCidDimensionComparison"):
            self.assertIn(f"function {fn}", self.CORE)
            self.assertIn(fn, self.CORE.split("const __exports =", 1)[1])

    def test_sau_bao_cao_quyet_dinh_mo_mac_dinh(self):
        expected = "primaryIds:['panel_cid_coverage','chart_cid_availability','chart_cid_recovery_survival','chart_cid_pressure','panel_cid_waste','table_cid_action_queue']"
        self.assertIn(expected, self.HTML)
        self.assertIn("updateCidGroupHeaders(tabName);", self.HTML)


class CuratedReportDefaultsTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_default_report_sets_stay_within_six_cards(self):
        # Tab Chất lượng kết nối hiện đủ 13 báo cáo, chia 4 nhóm có lối tắt ở đầu tab.
        # Tab Theo thời gian có 23 thẻ chia năm chủ đề, mỗi lúc hiện một chủ đề (tối đa 7 thẻ).
        themes = re.findall(r"\{id:'\w+',label:'[^']+',cards:\[([^\]]+)\]\}", self.HTML)
        sizes = [len(re.findall(r"'[^']+'", cards)) for cards in themes]
        self.assertEqual((len(sizes), sum(sizes)), (5, 23))
        self.assertLessEqual(max(sizes), 7)
        for token in ("quality:{ primary:13", "time:{ primary:23", "advanced:{ primary:4", "diag:{ primary:4",
                      "cid:{ primary:6", "billing:{ primary:4"):
            self.assertIn(token, self.HTML)
        self.assertIn("Hiển thị thêm ${secondary} báo cáo", self.HTML)

    def test_report_cards_receive_curated_titles_and_visible_scope(self):
        self.assertIn("const REPORT_CARD_TITLES={", self.HTML)
        self.assertIn("function syncReportCardScopes(rows, fullTotal)", self.HTML)
        self.assertIn("card.dataset.reportScope=sampled ? sampleScope : scope", self.HTML)
        self.assertIn("syncReportCardScopes(filtered, ov && ov.totalCalls);", self.HTML)
        # Card vẽ từ dòng ở luồng chính phải ghi rõ khi chỉ tính trên mẫu.
        self.assertIn("const SAMPLE_BASED_REPORTS=new Set([", self.HTML)
        self.assertIn("tính trên mẫu ${UIFormat.int(shown)} / ${UIFormat.int(total)} cuộc gọi", self.HTML)

    def _object_block(self, name):
        start = self.HTML.index(f"const {name}={{")
        return self.HTML[start:self.HTML.index("\n};", start)]

    def test_card_titles_use_customer_wording(self):
        # Giai đoạn 3: tiêu đề câu hỏi không chứa mã kết thúc, mã đầu số hay thuật ngữ tiếng Anh nội bộ.
        titles = re.findall(r"^\s*(\w+):'([^'\n]*)'", self._object_block("REPORT_CARD_TITLES"), re.M)
        self.assertGreater(len(titles), 80)
        banned = re.compile(r"\b(Telco|Account|account_id|Heatmap|CCU|billsec|hangup_cause|Peak|ASR|Erlang|MTTR|RN|CF|"
                            r"Reactive|Block|vbn_\w+|_0\d\d|NORMAL_\w+|USER_BUSY|NO_ANSWER|CALL_REJECTED|UNALLOCATED_NUMBER)\b")
        self.assertEqual([t for t in titles if banned.search(t[1])], [])

    def test_every_titled_card_has_how_to_read_line(self):
        titles = set(re.findall(r"^\s*(\w+):'", self._object_block("REPORT_CARD_TITLES"), re.M))
        howto = set(re.findall(r"^\s*(\w+):'", self._object_block("REPORT_HOW_TO_READ"), re.M))
        self.assertEqual(sorted(titles - howto), [])
        self.assertIn("line.className='report-howto';", self.HTML)
        self.assertIn("function reportCardCsv(card)", self.HTML)
        self.assertIn("function reportScopeFilters()", self.HTML)
        # Nhãn hiển thị là bảng tra lúc vẽ, không thay chữ trên dữ liệu gốc.
        core = (ROOT / "dashboard-core.js").read_text(encoding="utf-8")
        for token in ("function hangupLabel(cause)",):
            self.assertIn(token, core)

    def test_customer_view_hides_internal_and_duplicate_cards(self):
        # Giai đoạn 4: người dùng không phải quản trị luôn ở chế độ khách hàng; quản trị/bản desktop bật tắt trong menu.
        start = self.HTML.index("const INTERNAL_REPORTS=new Set([")
        internal = set(re.findall(r"'(\w+)'", self.HTML[start:self.HTML.index("]);", start)]))
        layout = self.HTML[self.HTML.index("const REPORT_LAYOUT={"):self.HTML.index("const REPORT_FINDER_GROUPS=")]
        listed = set(re.findall(r"'((?:chart|table|panel|report)_\w+|gatewayGroupEmpty)'", layout)) - internal
        self.assertGreaterEqual(len(internal), 50)
        self.assertLessEqual(len(listed), 36)
        for card in ("table_gateway_fail", "report_rn_detail", "table_data_quality", "panel_cid_risk_engine",
                     "chart_conn_donut", "chart_ccu_by_telco"):
            self.assertIn(card, internal)
        self.assertIn("window.mptLimitedUser=!!(m.server && !m.admin);", self.HTML)
        self.assertNotIn("customerViewLocked", self.HTML)  # người dùng thường không bị khoá ở chế độ khách hàng
        self.assertIn("const hiddenByAudience=customerView && isInternalReportCard(card);", self.HTML)
        self.assertIn('data-menu="customer-view"', self.HTML)

    def test_direction_chart_only_renders_with_two_known_directions(self):
        self.assertIn("if(knownDirections.length<2)", self.HTML)
        self.assertIn("if(card) card.hidden=true", self.HTML)
        self.assertIn("UIFormat.pctFromRatio(counts[knownDirections[0]]/total)", self.HTML)
        self.assertIn('id="kpiDirectionNote"', self.HTML)


class CidRiskReportPresentationTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")

    def test_risk_report_uses_dashboard_components(self):
        for class_name in ("risk-kpi-grid", "risk-table-wrap", "risk-badge",
                           "risk-rate-track", "risk-narrative"):
            self.assertIn(class_name, self.HTML)
        self.assertIn("Xếp hạng rủi ro Gateway", self.HTML)
        self.assertIn("Sắp xếp theo tỷ lệ CID bị khoá giảm dần", self.HTML)
        self.assertIn("data.eventHistoryComplete === false", self.HTML)
        self.assertIn("Các kết quả backtest/reblock chỉ mang tính tham khảo", self.HTML)

    def test_ai_narrative_is_formatted_instead_of_raw_pre_wrap(self):
        self.assertIn("function llmSafeNarrativeHtml(value)", self.HTML)
        self.assertIn("llmSafeNarrativeHtml(data.narrative)", self.HTML)
        self.assertNotIn('style="white-space:pre-wrap">${reportTableEscape(data.narrative)}', self.HTML)


class LlmRichChatTests(unittest.TestCase):
    HTML = (ROOT / "V2_0_Call_Dashboard_MPT.html").read_text(encoding="utf-8")
    SERVER = RUST_SOURCE

    def test_chat_reads_all_filtered_cube_domains_and_sends_locked_scope(self):
        self.assertIn("buildLlmContext(cube, '__all__'", self.HTML)
        self.assertIn("scope:llmCurrentFilterScope()", self.HTML)
        self.assertIn("appliedFilterKey:dashState.filterKey", self.HTML)
        self.assertIn('scope.get("appliedFilterKey")', self.SERVER)
        self.assertIn("FILTERED_DATABASE_CONTEXT", self.SERVER)

    def test_chat_rejects_oversized_context_before_calling_model(self):
        self.assertIn("chars > LLM_ASK_MAX_CHARS", self.SERVER)
        self.assertIn("Dữ liệu gửi kèm quá lớn", self.SERVER)

    def test_chat_sessions_and_slash_commands(self):
        for token in ("LLM_SESSIONS_KEY", "function llmStartNewSession", "function llmRunCommand",
                      "name:'/new'", "name:'/sessions'", "name:'/resume'", "name:'/compact'",
                      "name:'/context'", 'id="askSessionDrawer"', 'id="askCommandMenu"'):
            self.assertIn(token, self.HTML)
        self.assertIn("history: llmActiveSession().history.slice(-LLM_HISTORY_SEND)", self.HTML)

    def test_chat_renders_structured_visual_blocks_without_model_html(self):
        for token in ("function llmRenderPresentation", "function llmRenderChart",
                      "ai-section", "ai-kpis", "ai-table", "ai-chart", "ai-diagram", "ai-actions"):
            self.assertIn(token, self.HTML)
        self.assertIn("document.createElementNS('http://www.w3.org/2000/svg','svg')", self.HTML)
        self.assertNotIn("div.innerHTML = text", self.HTML)

    def test_chat_frontend_cleans_markdown_fallback(self):
        for token in ("function llmLooksLikeMarkdown", "function llmMarkdownToPresentation",
                      "llmCleanMarkdownText", "onlyTextBlock", "data = llmMarkdownToPresentation"):
            self.assertIn(token, self.HTML)

    def test_chat_composer_and_scope_are_visible(self):
        self.assertIn('id="askScopeLabel"', self.HTML)
        self.assertIn('id="askQuestionInput" rows="1"', self.HTML)
        self.assertIn("Enter để gửi · Shift+Enter để xuống dòng", self.HTML)
        self.assertIn("event.key==='Enter' && !event.shiftKey", self.HTML)


if __name__ == "__main__":
    unittest.main()

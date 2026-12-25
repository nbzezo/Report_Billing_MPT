import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { server } from './mock-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const require = createRequire(import.meta.url);
function loadPlaywright() {
  try { return require('playwright'); } catch { /* bundled runtime below */ }
  const base = process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
  return createRequire(path.join(base, 'entry.js'))('playwright');
}
const { chromium } = loadPlaywright();
const tabs = ['overview', 'quality', 'time', 'advanced', 'diag', 'billing', 'cid', 'settings'];
const auditOnly = process.argv.includes('--audit-only');
const themeArg = process.argv.find(value => value.startsWith('--theme='));
const themes = themeArg ? [themeArg.split('=')[1]] : ['light'];
const out = path.join(here, process.argv.includes('--baseline') ? 'baseline' : 'out');
const kpiBaseline = JSON.parse(await fs.readFile(path.join(here, 'baseline', 'kpi.json'), 'utf8'));
await fs.mkdir(out, { recursive: true });
await fs.access(path.join(here, 'fixtures', 'sample.csv')).catch(() => { throw new Error('Chạy node tests/ui/make-sample.mjs trước.'); });
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
let browser;
try {
  const chrome = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  browser = await chromium.launch({ headless: true, executablePath: chrome });
  for (const theme of themes) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`http://127.0.0.1:${port}/?csv=/tests/ui/fixtures/sample.csv`, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => ['8000', '8.000'].includes(document.querySelector('#kpi_total_text')?.textContent?.trim()), { timeout: 45000 });
    await page.waitForFunction(() => !document.querySelector('#reportLoading.show'), { timeout: 45000 });
    await page.waitForFunction(() => reportSkeletonTimer === null && !document.body.classList.contains('report-skeleton-active'));
    const kpiSnapshot = await page.evaluate(ids => Object.fromEntries(ids.map(id => [id, document.getElementById(id)?.textContent?.trim()])), Object.keys(kpiBaseline));
    if (JSON.stringify(kpiSnapshot) !== JSON.stringify(kpiBaseline)) throw new Error(`KPI lệch baseline UX-00: ${JSON.stringify({expected:kpiBaseline,actual:kpiSnapshot})}`);
    const skeletonState = await page.evaluate(async () => {
      const token = beginReportSkeleton();
      await new Promise(resolve => setTimeout(resolve, 220));
      const early = document.body.classList.contains('report-skeleton-active');
      await new Promise(resolve => setTimeout(resolve, 240));
      const state = {
        early,
        active: document.body.classList.contains('report-skeleton-active'),
        modal: document.getElementById('reportLoading').classList.contains('show'),
        busy: document.getElementById('adwMain').getAttribute('aria-busy'),
      };
      endReportSkeleton(token);
      return state;
    });
    if (skeletonState.early || !skeletonState.active || skeletonState.modal || skeletonState.busy !== 'true') throw new Error(`Skeleton DB sai trạng thái: ${JSON.stringify(skeletonState)}`);
    if ((await page.locator('#updateReport').textContent()).trim() !== 'Cập nhật') throw new Error('Header chưa dùng một hành động Cập nhật duy nhất.');
    if (!/Dữ liệu từ tệp/.test(await page.locator('#dataFreshnessSummary').textContent())) throw new Error('Header chưa hiển thị độ mới dữ liệu.');
    const kpiMetrics = await page.locator('.kpi-shell').evaluate(element => ({
      height: element.getBoundingClientRect().height,
      card: element.querySelector('.overview-kpi-card')?.getBoundingClientRect().height,
      primary: element.querySelector('.kpi-primary-grid')?.getBoundingClientRect().height,
      status: element.querySelector('.kpi-status')?.getBoundingClientRect().height,
      statusHead: element.querySelector('.kpi-status-head')?.getBoundingClientRect().height,
      statusBar: element.querySelector('.kpi-status-bar')?.getBoundingClientRect().height,
      statusChips: element.querySelector('.status-chips')?.getBoundingClientRect().height,
      statusButton: element.querySelector('.status-chip')?.getBoundingClientRect().height,
      secondary: element.querySelector('.kpi-secondary-grid')?.getBoundingClientRect().height,
    }));
    if (kpiMetrics.height > 360) throw new Error(`Khối KPI Tổng quan vượt mục tiêu 360px: ${JSON.stringify(kpiMetrics)}`);
    const filterHeight = await page.locator('.adw-filterbar').evaluate(element => element.getBoundingClientRect().height);
    if (filterHeight > 112) throw new Error(`Thanh lọc cao ${filterHeight}px ở 1440px.`);
    if (await page.locator('#kpi_conn_text .drilldown-trigger').count() !== 6) throw new Error('Phân bố trạng thái chưa có đủ 6 nút drilldown.');
    const overviewReportState = await page.evaluate(() => ({
      directionVisible: !resolveReportCard('chart_direction_split').hidden,
      directionNoteHidden: document.getElementById('kpiDirectionNote').hidden,
      title: resolveReportCard('chart_conn_donut').dataset.reportTitle,
      scope: resolveReportCard('chart_conn_donut').dataset.reportScope,
    }));
    if (!overviewReportState.directionVisible || !overviewReportState.directionNoteHidden) throw new Error(`Biểu đồ hai chiều chưa hiện đúng: ${JSON.stringify(overviewReportState)}`);
    if (!overviewReportState.title?.endsWith('?') || !/8[.]?000 cuộc gọi/.test(overviewReportState.scope || '')) throw new Error(`Tiêu đề/phạm vi báo cáo chưa đủ: ${JSON.stringify(overviewReportState)}`);
    const oneDirectionState = await page.evaluate(() => {
      // Dòng giả lập một chiều: tắt cube (tính trên toàn bộ dữ liệu thật) để hàm vẽ tính từ dòng truyền vào.
      const savedCube = dashState.cube; dashState.cube = null;
      plotDirectionSplit(lastFiltered.map(row => ({...row, direction:'Outbound'})), getSeriesColors());
      const state = {
        hidden: resolveReportCard('chart_direction_split').hidden,
        note: document.getElementById('kpiDirectionNote').textContent,
        noteHidden: document.getElementById('kpiDirectionNote').hidden,
      };
      dashState.cube = savedCube;
      plotDirectionSplit(lastFiltered, getSeriesColors());
      return state;
    });
    if (!oneDirectionState.hidden || oneDirectionState.noteHidden || !/Gọi ra 100/.test(oneDirectionState.note)) throw new Error(`Dữ liệu một chiều chưa chuyển thành ghi chú KPI: ${JSON.stringify(oneDirectionState)}`);
    const totalKpi = page.locator('#kpi_total');
    await totalKpi.click();
    await page.locator('#callDrilldownDialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('#callDrilldownDialog').waitFor({ state: 'hidden' });
    if (!(await totalKpi.evaluate(element => element === document.activeElement))) throw new Error('Drilldown KPI không trả focus về nút kích hoạt.');
    if (theme === 'light') {
      await page.evaluate(() => { window.__qaRunUnifiedReport = window.runUnifiedReport; window.__qaUpdateTriggered = false; window.runUnifiedReport = mode => { window.__qaUpdateTriggered = mode === 'update'; markFilterDirty(false); }; });
      await page.locator('#mainMptProfile').focus();
      await page.keyboard.press('Home');
      await page.keyboard.press('ArrowDown');
      await page.locator('#dateRangeButton').focus();
      await page.keyboard.press('Enter');
      await page.locator('#dateRangePopover').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.locator('#moreFiltersButton').focus();
      await page.keyboard.press('Enter');
      await page.locator('#moreFiltersPopover').waitFor({ state: 'visible' });
      await page.locator('#mainDirection').focus();
      await page.keyboard.press('ArrowDown');
      await page.locator('#applyMoreFilters').focus();
      await page.keyboard.press('Enter');
      await page.locator('#updateReport').focus();
      await page.keyboard.press('Enter');
      if (!(await page.evaluate(() => window.__qaUpdateTriggered))) throw new Error('Luồng bàn phím chưa kích hoạt Cập nhật.');
      // Áp bộ lọc hẹn một lần vẽ lại sau 220 ms (debounce); lần vẽ đó đóng drilldown vì dữ liệu đã đổi.
      await page.waitForTimeout(400);
      await totalKpi.focus();
      await page.keyboard.press('Enter');
      await page.locator('#callDrilldownDialog[open]').waitFor();
      await page.keyboard.press('Escape');
      await page.locator('#tabsBar .tab-btn[data-tab="quality"]').focus();
      await page.keyboard.press('Enter');
      if ((await page.locator('#tabsBar .tab-btn[data-tab="quality"]').getAttribute('aria-current')) !== 'page') throw new Error('Luồng bàn phím chưa đổi tab.');
      await page.locator('#askDashboardToggle').focus();
      await page.keyboard.press('Enter');
      await page.locator('#askDashboardPanel').waitFor({ state: 'visible' });
      await page.keyboard.press('Escape');
      await page.evaluate(() => { window.runUnifiedReport = window.__qaRunUnifiedReport; delete window.__qaRunUnifiedReport; delete window.__qaUpdateTriggered; });
      await page.locator('#tabsBar .tab-btn[data-tab="overview"]').click();
    }
    await page.evaluate(() => { window.__snapRunUnifiedReport = window.runUnifiedReport; window.runUnifiedReport = () => markFilterDirty(false); });
    const serializedFilters=await page.evaluate(() => {
      const values={mainCaller:'0901',mainDestination:'0912',mainDirection:'1',mainTelco:'Mobi',mainHangup:'NO_ANSWER',mainCallType:'3'};
      Object.entries(values).forEach(([id,value])=>{ document.getElementById(id).value=value; });
      const firstAccount=document.querySelector('.acc-checkbox');
      if(firstAccount) firstAccount.checked=true;
      const params=new URL(unifiedReportDataUrl('view'),location.origin).searchParams;
      const result=Object.fromEntries(['caller_number','dest_number','outbound','telco','hangupcause','calltype','account_id'].map(key=>[key,params.get(key)]));
      const defaultUpdateParams=new URL(unifiedReportDataUrl('update'),location.origin).searchParams;
      result.updateAccountId=defaultUpdateParams.get('account_id');
      result.updateSyncAccountId=defaultUpdateParams.get('sync_account_id');
      const explicitSyncAccount=document.querySelectorAll('.mpt-account-check')[1];
      if(explicitSyncAccount){
        explicitSyncAccount.checked=true;
        result.explicitSyncAccountId=new URL(unifiedReportDataUrl('update'),location.origin).searchParams.get('sync_account_id');
        explicitSyncAccount.checked=false;
      }
      Object.keys(values).forEach(id=>{ const item=COMPACT_FILTERS.find(filter=>filter.id===id); document.getElementById(id).value=item?.empty||''; });
      if(firstAccount) firstAccount.checked=false;
      return result;
    });
    const expectedFilters={caller_number:'0901',dest_number:'0912',outbound:'1',telco:'Mobi',hangupcause:'NO_ANSWER',calltype:'3'};
    for(const [key,value] of Object.entries(expectedFilters)) if(serializedFilters[key]!==value) throw new Error(`Bộ lọc ${key} không được gửi đúng: ${JSON.stringify(serializedFilters)}`);
    if(!serializedFilters.account_id||serializedFilters.account_id==='0') throw new Error(`Bộ lọc account không được gửi: ${JSON.stringify(serializedFilters)}`);
    if(serializedFilters.updateSyncAccountId!==serializedFilters.updateAccountId) throw new Error(`Cập nhật không kế thừa tài khoản đang xem: ${JSON.stringify(serializedFilters)}`);
    if(!serializedFilters.explicitSyncAccountId||serializedFilters.explicitSyncAccountId===serializedFilters.updateAccountId) throw new Error(`Phạm vi tải riêng không ghi đè tài khoản đang xem: ${JSON.stringify(serializedFilters)}`);
    await page.locator('#dateRangeButton').click();
    await page.locator('#dateRangePopover').waitFor({ state: 'visible' });
    await page.keyboard.press('Escape');
    if (!(await page.locator('#dateRangePopover').isHidden())) throw new Error('Popover thời gian không đóng bằng Escape.');
    if (!(await page.locator('#dateRangeButton').evaluate(element => element === document.activeElement))) throw new Error('Popover thời gian không trả focus.');
    await page.locator('#moreFiltersButton').click();
    await page.locator('#mainDirection').selectOption('1');
    await page.locator('#applyMoreFilters').click();
    const directionChip = page.locator('.chip-filter', { hasText: 'Hướng:' });
    await directionChip.waitFor({ state: 'visible' });
    await directionChip.locator('button').click();
    if (!(await directionChip.isHidden())) throw new Error('Nút × không bỏ chip bộ lọc Hướng.');
    await page.evaluate(() => {
      const direction=document.getElementById('mainDirection');
      direction.value='1';
      markFilterDirty(false);
      direction.value='2';
      direction.dispatchEvent(new Event('change',{bubbles:true}));
      window.__snapSuccessfulRun=window.runUnifiedReport;
      window.runUnifiedReport=()=>false;
      document.getElementById('applyFilter').click();
    });
    await page.waitForTimeout(50);
    const appliedDirectionText=await page.locator('.chip-filter', { hasText: 'Hướng:' }).textContent();
    if (!/Gọi ra/.test(appliedDirectionText||'')) throw new Error(`Request lỗi nhưng chip lại báo bộ lọc mới đã áp dụng: ${appliedDirectionText}`);
    await page.evaluate(() => {
      window.runUnifiedReport=window.__snapSuccessfulRun;
      delete window.__snapSuccessfulRun;
      document.getElementById('mainDirection').value='';
      markFilterDirty(false);
    });
    await page.locator('#accountDropdownBtn').click();
    await page.locator('#accountDropdownList').waitFor({ state: 'visible' });
    await page.locator('#moreFiltersButton').click();
    if (!(await page.locator('#accountDropdownList').isHidden())) throw new Error('Dropdown Tài khoản chưa đóng khi mở Bộ lọc khác.');
    if (!(await page.locator('#moreFiltersPopover').isVisible())) throw new Error('Bộ lọc khác không mở sau khi đóng dropdown Tài khoản.');
    await page.locator('#accountDropdownBtn').click();
    if (!(await page.locator('#moreFiltersPopover').isHidden())) throw new Error('Bộ lọc khác chưa đóng khi mở dropdown Tài khoản.');
    await page.keyboard.press('Escape');
    if (!(await page.locator('#accountDropdownList').isHidden())) throw new Error('Dropdown Tài khoản không đóng bằng Escape.');
    if ((await page.locator('#accountDropdownBtn').getAttribute('aria-expanded')) !== 'false') throw new Error('Dropdown Tài khoản báo sai trạng thái đóng.');
    await page.evaluate(() => { window.runUnifiedReport = window.__snapRunUnifiedReport; delete window.__snapRunUnifiedReport; });
    const axe = path.join(here, 'vendor', 'axe.min.js');
    await fs.access(axe);
    await page.addScriptTag({ path: axe });
    const axeSummary = {};
    for (const tab of tabs) {
      await page.locator(`#tabsBar .tab-btn[data-tab="${tab}"]`).click();
      await page.waitForTimeout(auditOnly ? 80 : 180);
      const activeState = await page.locator(`#tabsBar .tab-btn[data-tab="${tab}"]`).getAttribute('aria-current');
      if (activeState !== 'page') throw new Error(`Sidebar chưa đánh dấu màn hình ${tab} đang mở.`);
      const defaultReportState = await page.evaluate(tabName => {
        const layout = REPORT_LAYOUT[tabName];
        if (!layout) return null;
        const cards = [...new Set(layout.order.map(resolveReportCard).filter(Boolean))];
        return {
          visible: cards.filter(card => !card.hidden && getComputedStyle(card).display !== 'none').map(card => card.id),
          expanded: tabReportExpanded[tabName],
          toggle: document.querySelector(`#reportMore_${tabName} button`)?.textContent || '',
        };
      }, tab);
      // Chất lượng kết nối hiện đủ 13 báo cáo theo 4 nhóm; các tab khác tối đa 6.
      const reportLimit = tab === 'quality' ? 13 : 6;
      if (defaultReportState && defaultReportState.visible.length > reportLimit) throw new Error(`${tab} đang mở quá ${reportLimit} báo cáo: ${defaultReportState.visible.join(', ')}`);
      if (defaultReportState && !defaultReportState.expanded && defaultReportState.toggle && !defaultReportState.toggle.startsWith('Hiển thị thêm ')) throw new Error(`${tab} chưa dùng nhãn progressive disclosure mới: ${defaultReportState.toggle}`);
      if (tab === 'cid') {
        if (!(await page.locator('#cidGroupEmpty').isVisible())) throw new Error('CID chưa gom trạng thái rỗng thành một card cấp nhóm.');
        const visibleChildren = await page.locator('#reportGrid > .card[data-tab="cid"]:not(#cidGroupEmpty)').evaluateAll(elements => elements.filter(element => !element.hidden && getComputedStyle(element).display !== 'none').map(element => element.id));
        if (visibleChildren.length) throw new Error(`CID còn hiện card con khi chưa tải lịch sử: ${visibleChildren.join(', ')}`);
      }
      if (tab === 'diag') {
        if (!(await page.locator('#gatewayGroupEmpty').isVisible())) throw new Error('Gateway chưa có trạng thái rỗng cấp nhóm.');
        const visibleGateway = await page.evaluate(() => GATEWAY_REPORT_IDS.filter(id => { const card = resolveReportCard(id); return card && !card.hidden && getComputedStyle(card).display !== 'none'; }));
        if (visibleGateway.length) throw new Error(`Gateway còn hiện báo cáo phụ thuộc mapping: ${visibleGateway.join(', ')}`);
      }
      if (tab === 'billing') {
        if (await page.locator('#billUseOwnRange').isChecked()) throw new Error('Cước phí không mặc định dùng khoảng thời gian chính.');
        if (!(await page.locator('#billingOwnRangeFields').isHidden())) throw new Error('Ô ngày riêng của Cước phí vẫn hiện khi công tắc đang tắt.');
        if (!(await page.locator('#billingRateEmpty').isVisible())) throw new Error('Cước phí chưa hướng dẫn nhập đơn giá khi giá trống.');
        if ((await page.locator('#billKpiCostText').textContent()).trim() !== '—') throw new Error('Thành tiền đang hiện 0 thay vì để trống khi chưa có đơn giá.');
        const visibleBillingCharts = await page.evaluate(() => BILLING_CHART_IDS.filter(id => { const card = resolveReportCard(id); return card && !card.hidden; }));
        if (visibleBillingCharts.length) throw new Error(`Biểu đồ tiền bằng 0 vẫn hiện khi chưa có đơn giá: ${visibleBillingCharts.join(', ')}`);
      }
      if (tab === 'settings') {
        await page.locator('[data-settings-target="settingsAppearance"]').click();
        if (!(await page.locator('#settingsAppearance').isVisible()) || await page.locator('#settingsConnection').isVisible()) throw new Error('Danh mục Cài đặt không chuyển đúng nội dung cột phải.');
        // Giao diện áp dụng và lưu ngay khi đổi, không có nút Lưu.
        if (await page.locator('[data-settings-save="appearance"]').count()) throw new Error('Cài đặt Giao diện vẫn còn nút Lưu.');
        await page.locator('#colorScheme').selectOption('pastel');
        if ((await page.locator('#settingsAppearanceSaved').textContent()).trim() !== 'Đã lưu trên thiết bị này.') throw new Error('Cài đặt Giao diện chưa báo trạng thái lưu tại chỗ.');
        if (JSON.parse(await page.evaluate(() => localStorage.getItem('mpt.chartColors'))).scheme !== 'pastel') throw new Error('Bảng màu biểu đồ chưa được lưu khi đổi.');
        if ((await page.locator('#settingsAppearance .adw-segmented [role=radio]').count()) !== 3) throw new Error('Chế độ hiển thị chưa thành segmented control 3 lựa chọn.');
        await page.locator('#colorScheme').selectOption('default');
      }
      if (!auditOnly) {
        await page.screenshot({ path: path.join(out, `${theme}-${tab}.png`) });
        await page.screenshot({ path: path.join(out, `${theme}-${tab}-full.png`), fullPage: true });
      }
      const result = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
      axeSummary[tab] = result.violations.map(item => ({
        id: item.id,
        impact: item.impact || 'unknown',
        nodes: item.nodes.length,
        targets: item.nodes.slice(0, 3).map(node => node.target.join(' ')),
        detail: item.nodes[0]?.failureSummary || '',
      }));
    }
    await page.locator('#tabsBar .tab-btn[data-tab="overview"]').click();
    const infoButton = page.locator('.info-btn').first();
    await infoButton.click();
    if (await page.locator('#uiInfoPopover').isHidden()) throw new Error('Popover công thức không mở.');
    const popoverAudit = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
    axeSummary.popover = popoverAudit.violations.map(item => ({ id: item.id, impact: item.impact, nodes: item.nodes.length }));
    await page.keyboard.press('Escape');
    if (!(await page.locator('#uiInfoPopover').isHidden())) throw new Error('Popover công thức không đóng bằng Escape.');
    if (!(await infoButton.evaluate(element => element === document.activeElement))) throw new Error('Popover không trả focus về nút kích hoạt.');
    const updateScopeButton = page.locator('#updateScopeButton');
    await updateScopeButton.click();
    await page.locator('#updateScopePopover').waitFor({ state: 'visible' });
    const independentScope = await page.evaluate(() => {
      const checkbox = document.querySelector('.mpt-account-check');
      if (!checkbox) return null;
      checkbox.checked = true;
      const view = new URL(unifiedReportDataUrl('view'), location.origin);
      const update = new URL(unifiedReportDataUrl('update'), location.origin);
      checkbox.checked = false;
      return { id: checkbox.value, viewAccount: view.searchParams.get('account_id'), viewSyncAccount: view.searchParams.get('sync_account_id'), updateAccount: update.searchParams.get('account_id'), updateSyncAccount: update.searchParams.get('sync_account_id') };
    });
    if (!independentScope || independentScope.viewSyncAccount !== null || independentScope.updateSyncAccount !== independentScope.id || independentScope.viewAccount !== independentScope.updateAccount)
      throw new Error(`Phạm vi tải và phạm vi xem chưa độc lập: ${JSON.stringify(independentScope)}`);
    const dialogAudit = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
    axeSummary.updateScope = dialogAudit.violations.map(item => ({
      id: item.id,
      impact: item.impact,
      nodes: item.nodes.length,
      targets: item.nodes.slice(0, 3).map(node => node.target.join(' ')),
      detail: item.nodes[0]?.failureSummary || '',
    }));
    if (!auditOnly) await page.screenshot({ path: path.join(out, `${theme}-update-scope.png`) });
    await page.keyboard.press('Escape');
    if (!(await page.locator('#updateScopePopover').isHidden())) throw new Error('Popover phạm vi tải không đóng bằng Escape.');
    if (!(await updateScopeButton.evaluate(element => element === document.activeElement))) throw new Error('Popover phạm vi tải không trả focus.');
    await page.locator('#askDashboardToggle').click();
    await page.locator('#askDashboardPanel').waitFor({ state: 'visible' });
    await page.waitForFunction(() => document.activeElement?.id === 'askQuestionInput');
    await page.waitForTimeout(220);
    const desktopSheet = await page.evaluate(() => {
      const panel = document.getElementById('askDashboardPanel').getBoundingClientRect();
      const update = document.getElementById('updateReport').getBoundingClientRect();
      const bodyPadding = parseFloat(getComputedStyle(document.querySelector('.adw-body')).paddingRight) || 0;
      return { panelRight: panel.right, panelLeft: panel.left, panelTop: panel.top, updateRight: update.right, updateBottom: update.bottom, bodyPadding, viewport: innerWidth };
    });
    const updateClear = desktopSheet.updateBottom <= desktopSheet.panelTop + 1 || desktopSheet.updateRight <= desktopSheet.panelLeft + 1;
    if (desktopSheet.bodyPadding < 350 || Math.abs(desktopSheet.panelRight - desktopSheet.viewport) > 1 || !updateClear)
      throw new Error(`Side sheet desktop che nút Cập nhật: ${JSON.stringify(desktopSheet)}`);
    const assistantAudit = await page.evaluate(() => window.axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
    axeSummary.assistant = assistantAudit.violations.map(item => ({ id: item.id, impact: item.impact, nodes: item.nodes.length }));
    if (!auditOnly) await page.screenshot({ path: path.join(out, `${theme}-assistant.png`) });
    await page.keyboard.press('Escape');
    if (!(await page.locator('#askDashboardPanel').isHidden())) throw new Error('Side sheet không đóng bằng Escape.');
    if (!(await page.locator('#askDashboardToggle').evaluate(element => element === document.activeElement))) throw new Error('Side sheet không trả focus về nút mở.');
    await page.locator('#tabsBar .tab-btn[data-tab="billing"]').click();
    await page.locator('#billRate').fill('250');
    await page.locator('#billCalc').click();
    await page.waitForFunction(() => document.getElementById('billingRateEmpty')?.hidden && !resolveReportCard('chart_billing_by_period')?.hidden);
    if ((await page.locator('#billKpiCostText').textContent()).trim() === '—') throw new Error('Thành tiền chưa cập nhật sau khi nhập đơn giá trong trạng thái rỗng.');
    if (!auditOnly) await page.screenshot({ path: path.join(out, `${theme}-billing-with-rate.png`), fullPage: true });
    if (theme === 'light') {
      await page.setViewportSize({ width: 900, height: 768 });
      await page.keyboard.press('Control+/');
      await page.locator('#askDashboardPanel').waitFor({ state: 'visible' });
      await page.waitForTimeout(220);
      const narrowState = await page.evaluate(() => ({
        open: document.body.classList.contains('ask-panel-open'),
        bodyPadding: parseFloat(getComputedStyle(document.querySelector('.adw-body')).paddingRight) || 0,
      }));
      if (!narrowState.open || narrowState.bodyPadding > 1) throw new Error(`Side sheet 900px không ở chế độ overlay: ${JSON.stringify(narrowState)}`);
      await page.keyboard.press('Escape');
      await page.setViewportSize({ width: 1440, height: 900 });
      const bubbleState = await page.locator('#askDashboardToggle').evaluate(element => {
        const rect = element.getBoundingClientRect();
        const header = document.querySelector('.adw-headerbar').getBoundingClientRect();
        return { inHeader: !!element.closest('.adw-headerbar'), left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom, headerTop: header.top, headerBottom: header.bottom, width: innerWidth };
      });
      // Nút trợ lý AI nằm trên thanh tiêu đề, không nổi đè lên biểu đồ.
      if (!bubbleState.inHeader || bubbleState.left < 0 || bubbleState.right > bubbleState.width || bubbleState.top < bubbleState.headerTop || bubbleState.bottom > bubbleState.headerBottom)
        throw new Error(`Nút trợ lý AI không nằm gọn trên thanh tiêu đề: ${JSON.stringify(bubbleState)}`);
    }
    if (!auditOnly) {
      for (const width of [1024, 600]) {
        await page.setViewportSize({ width, height: 768 });
        await page.waitForTimeout(180);
        await page.locator('#tabsBar .tab-btn[data-tab="overview"]').click();
        if (width === 1024) {
          const compactHeight = await page.locator('.adw-filterbar').evaluate(element => element.getBoundingClientRect().height);
          if (compactHeight > 112) throw new Error(`Thanh lọc cao ${compactHeight}px ở ${width}px.`);
          const sidebarWidth = await page.locator('#adwSidebar').evaluate(element => element.getBoundingClientRect().width);
          const expected = 180;
          if (Math.abs(sidebarWidth - expected) > 1) throw new Error(`Sidebar rộng ${sidebarWidth}px thay vì ${expected}px ở ${width}px.`);
        } else {
          const filterToggle = page.locator('#mobileFilterToggle');
          if (!(await filterToggle.isVisible())) throw new Error('Nút Bộ lọc không hiện ở 600px.');
          await filterToggle.click();
          await page.locator('#mobileFilterSheet').waitFor({ state: 'visible' });
          if ((await filterToggle.getAttribute('aria-expanded')) !== 'true') throw new Error('Sheet bộ lọc không cập nhật aria-expanded.');
          await page.keyboard.press('Escape');
          if (!(await page.locator('#mobileFilterSheet').isHidden())) throw new Error('Sheet bộ lọc không đóng bằng Escape.');
          if (!(await filterToggle.evaluate(element => element === document.activeElement))) throw new Error('Sheet bộ lọc không trả focus về nút mở.');
        }
        for (const tab of tabs) {
          const tabButton = page.locator(`#tabsBar .tab-btn[data-tab="${tab}"]`);
          await tabButton.scrollIntoViewIfNeeded();
          await tabButton.click();
          await page.waitForTimeout(80);
          const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, viewport: innerWidth }));
          if (overflow.scroll > overflow.viewport + 1) throw new Error(`Màn hình ${tab} tràn ngang ở ${width}px: ${JSON.stringify(overflow)}`);
          await page.evaluate(() => scrollTo(0, 0));
          await page.waitForTimeout(40);
          await page.screenshot({ path: path.join(out, `${theme}-${tab}-${width}.png`), fullPage: true });
        }
      }
    }
    if (theme === 'light') {
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.locator('#tabsBar .tab-btn[data-tab="overview"]').click();
      await page.evaluate(() => applyLoadedRows([]));
      await page.locator('#reportEmptyState').waitFor({ state: 'visible' });
      if (await page.locator('.kpi-shell').isVisible()) throw new Error('KPI số 0 vẫn hiện khi toàn ứng dụng không có dữ liệu.');
      const visibleReports = await page.locator('#reportGrid > .card[data-tab="overview"]').evaluateAll(elements => elements.filter(element => getComputedStyle(element).display !== 'none').map(element => element.id));
      if (visibleReports.length) throw new Error(`Biểu đồ rỗng vẫn hiện thay vì trạng thái toàn ứng dụng: ${visibleReports.join(', ')}`);
      if (!auditOnly) await page.screenshot({ path: path.join(out, 'light-global-empty.png'), fullPage: true });
    }
    console.log(`${theme} axe theo màn hình: ${JSON.stringify(axeSummary)}`);
    const axeFailures = Object.entries(axeSummary).filter(([, violations]) => violations.length);
    if (axeFailures.length) throw new Error(`Axe còn lỗi: ${JSON.stringify(Object.fromEntries(axeFailures))}`);
    if (errors.length) console.warn(`${theme} page errors: ${errors.slice(0, 5).join(' | ')}`);
    await context.close();
  }
  console.log(`Ảnh: ${out}`);
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

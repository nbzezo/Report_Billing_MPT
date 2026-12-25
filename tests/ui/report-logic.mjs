// Kiểm hành vi các sửa lỗi logic báo cáo nằm trong HTML (docs/jev-score-plan.md giai đoạn 1).
import path from 'node:path';
import { createRequire } from 'node:module';
import { server } from './mock-server.mjs';

const require = createRequire(import.meta.url);
const base = process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
const { chromium } = (() => { try { return require('playwright'); } catch { return createRequire(path.join(base, 'entry.js'))('playwright'); } })();
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless:true, executablePath:process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' });
const fails = [];
const check = (name, ok, detail) => { if (!ok) fails.push(`${name}: ${JSON.stringify(detail)}`); };
try {
  const page = await browser.newPage({ viewport:{ width:1440, height:900 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
  await page.waitForFunction(() => ['8000','8.000'].includes(document.querySelector('#kpi_total_text')?.textContent?.trim()), null, { timeout:45000 });
  await page.waitForFunction(() => document.getElementById('chart_minutes_day')?._fullData?.length, null, { timeout:45000 });

  const r = await page.evaluate(() => {
    const out = {};
    out.telco = ['VIETNAMOBILE','GMOBILE','MOBIFONE','MOBI','VIETTEL','VINAPHONE'].map(normalizeParticipationTelco);

    // RN đếm theo từng tài khoản: lưu lượng tài khoản B không làm đổi RN của A.
    const rec = [
      { account_id:'A', out_number:'0901', start_stamp:'2026-09-01 08:00:00' },
      { account_id:'B', out_number:'0999', start_stamp:'2026-09-01 08:01:00' },
      { account_id:'B', out_number:'0998', start_stamp:'2026-09-01 08:02:00' },
      { account_id:'A', out_number:'0901', start_stamp:'2026-09-01 08:03:00' },
    ];
    annotateRandomNumberAndFail(rec);
    out.rn = rec[3].random_number;

    // Các hàm vẽ dưới đây nhận dòng mẫu: tắt cube của trang để chúng tính từ dòng truyền vào.
    const savedCube = typeof dashState !== 'undefined' && dashState ? dashState.cube : undefined;
    if (savedCube !== undefined) dashState.cube = null;
    // Phút theo tài khoản: hai tài khoản trùng tên vẫn là hai cột.
    plotMinutesByAccount([
      { account_id:'1', account_name:'Trùng tên', billsec:120 },
      { account_id:'2', account_name:'Trùng tên', billsec:60 },
    ], currentPlotColors(), 10);
    out.minutesBars = document.getElementById('chart_minutes_account').data[0].y;

    // Gauge: không có cuộc nghe/không nghe -> trạng thái trống, không vẽ 0% đỏ.
    plotAnswerGauge(NaN, currentPlotColors());
    out.gaugeEmpty = document.getElementById('chart_answer_gauge').classList.contains('has-empty-state');

    // Histogram billsec bỏ cuộc 0 giây.
    plotDurationHistogram([{ billsec:0 }, { billsec:0 }, { billsec:30 }], currentPlotColors());
    out.histX = document.getElementById('chart_duration_hist').data[0].x;

    // RN histogram rỗng -> trạng thái trống thay cho trục rỗng.
    plotRNHistogram([{ random_number:null }]);
    out.rnEmpty = document.getElementById('chart_rn_histogram').classList.contains('has-empty-state');

    // Khung giờ vàng: ô dưới 30 cuộc để trống.
    const golden = Array.from({ length:40 }, (_, i) => ({ date:'2026-09-07', hour:'09', connType: i < 20 ? 'Connected' : 'No Answer', billsec: i < 20 ? 30 : 0 }))
      .concat([{ date:'2026-09-07', hour:'10', connType:'Connected', billsec:30 }]);
    plotGoldenHoursRate(golden);
    const z = document.getElementById('chart_golden_hours_rate').data[0].z;
    out.golden = [z[1][9], z[1][10]];   // 2026-09-07 là thứ Hai
    // Đợt D: trục giờ chỉ trải trên giờ có ô đủ mẫu (ở đây chỉ 9h).
    out.goldenRange = document.getElementById('chart_golden_hours_rate').layout.xaxis.range;
    // Đợt D: kiểm tra "Ổn" gom vào một dòng thu gọn, cảnh báo thật đứng trước.
    const alertBox = document.createElement('div');
    alertBox.innerHTML = alertItemsHtml([{ level:'green', title:'g1', desc:'' }, { level:'red', title:'r1', desc:'' }, { level:'green', title:'g2', desc:'' }]);
    out.alerts = [...alertBox.children].map(c => c.tagName + ':' + (c.querySelector('summary')?.textContent.trim() || c.textContent.includes('r1')));

    // Heatmap thời gian: chia cho số ngày có dữ liệu của mỗi Thứ (2 thứ Hai), không theo lịch.
    plotTimeHeatmap([
      { date:'2026-09-07', hour:'09', connType:'Connected', billsec:30 },
      { date:'2026-09-14', hour:'09', connType:'Connected', billsec:30 },
      { date:'2026-09-14', hour:'09', connType:'Connected', billsec:30 },
    ]);
    out.heat = document.getElementById('chart_time_heatmap').data[0].z[1][9];
    if (savedCube !== undefined) dashState.cube = savedCube;

    // Bảng cước: mỗi nhóm có dòng tổng riêng.
    renderBillingAccountTable({
      accounts:[{ key:'1', calls:1, billedCalls:1, rawSec:10, billedSec:10, minutes:1, cost:1 }],
      telcos:[{ key:'VT', calls:1, billedCalls:1, rawSec:10, billedSec:10, minutes:1, cost:1 }],
      totals:{ calls:1, billedCalls:1, rawSec:10, billedSec:10, minutes:1, cost:1 },
    }, { rate:1 });
    out.billingAccountRows = [...document.querySelectorAll('#billingAccountTable tbody tr')].map(tr => tr.cells[0].textContent);
    out.billingTelcoRows = [...document.querySelectorAll('#billingTelcoTable tbody tr')].map(tr => tr.cells[0].textContent);
    out.billingFoot = document.querySelector('#billingAccountTable tfoot').textContent + '|' + document.querySelector('#billingTelcoTable tfoot').textContent;

    // Cùng bộ chọn với nút "Xuất tất cả PNG": phải gồm các biểu đồ mà danh sách viết tay cũ bỏ sót.
    const tabsToWarm = ['overview','quality','time','advanced','diag','billing'];
    out.pngIds = [...document.querySelectorAll('#reportGrid .js-plotly-plot')]
      .filter(el=> el.id && el._fullData && el._fullData.length && tabsToWarm.includes(el.closest('[data-tab]')?.dataset.tab))
      .map(el=> el.id);

    out.pooled = cidPooledWarning([{ account_id:'1' }, { account_id:'2' }]) !== '' && cidPooledWarning([{ account_id:'1' }]) === '';
    return out;
  });

  // Chú giải (giai đoạn 2): nút trên card mở đúng mục; KPI (i) lấy cùng định nghĩa; không còn "kết nối trừ lỗi".
  // Card gauge mặc định thu gọn: bấm bằng DOM; nút trên card đang hiện thì phải thấy được.
  await page.evaluate(() => showTab('quality'));
  // Tab Chất lượng kết nối để Chú giải trong nút "…" của thẻ.
  await page.click('[aria-controls="cardMenu_chart_stack_prefix_pct"]');
  await page.waitForSelector('[data-glossary-card="chart_stack_prefix_pct"]', { state:'visible', timeout:15000 }).catch(() => {});
  const visibleBtn = await page.isVisible('[data-glossary-card="chart_stack_prefix_pct"]');
  await page.keyboard.press('Escape');
  const menuClosed = await page.evaluate(() => document.getElementById('cardMenu_chart_stack_prefix_pct').hidden
    && document.activeElement?.getAttribute('aria-controls') === 'cardMenu_chart_stack_prefix_pct');
  await page.evaluate(() => document.querySelector('[data-glossary-card="chart_answer_gauge"]').click());
  await page.waitForFunction(() => document.getElementById('glossaryDialog')?.open);
  const g = await page.evaluate(() => {
    const items = [...document.querySelectorAll('#glossaryList .glossary-item')];
    const out = {
      first: items[0]?.id, firstRelevant: items[0]?.classList.contains('is-relevant'), count: items.length,
      connectRelevant: document.getElementById('glossary_connectRate')?.classList.contains('is-relevant'),
      kpiTip: document.querySelector('#kpi_answer .info-btn')?.dataset.tooltip || '',
      noExcl: !document.getElementById('kpi_connect_excl_fail') && !document.body.innerHTML.includes('trừ cuộc lỗi'),
      buttons: document.querySelectorAll('.chart-report-card [data-glossary-card]').length,
    };
    adwCloseDialog('glossaryDialog');
    return out;
  });
  check('chú giải mở đúng mục', g.first === 'glossary_answerRate' && g.firstRelevant && !g.connectRelevant && g.count >= 8, g);
  check('KPI (i) theo chú giải', g.kpiTip.startsWith('Nghe máy / (Nghe máy + Không nghe)'), g.kpiTip);
  check('bỏ kết nối trừ lỗi', g.noExcl, g.noExcl);
  check('mọi card biểu đồ có nút chú giải', g.buttons >= 20 && visibleBtn, { buttons: g.buttons, visibleBtn });
  check('Esc đóng nút "…" và trả tiêu điểm', menuClosed, menuClosed);

  // Tab Chất lượng kết nối: đủ 13 báo cáo trong 4 nhóm, đúng thứ tự, thẻ cùng hàng nối liền; phạm vi ghi ở đầu tab.
  const quality = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#reportGrid > .card[data-tab="quality"]')].filter(c => c.offsetParent);
    const groupIds = ADVANCED_TIER_GROUPS.filter(g => g.tab === 'quality').slice(1).map(g => g.id);
    return {
      order: cards.filter(c => c.classList.contains('quality-card')).map(c => c.id.replace(/^report_/, '')),
      groups: cards.filter(c => groupIds.includes(c.id)).length,
      nav: [...document.querySelectorAll('.tier-nav button')].map(b => b.textContent.replace(/\s+/g, ' ')),
      scope: document.querySelector('#advancedGroupQuality .tier-sub').textContent,
      gaps: cards.filter(c => c.classList.contains('row-end')).map(c => Math.round(c.getBoundingClientRect().left - c.previousElementSibling.getBoundingClientRect().right)),
      noMenu: cards.filter(c => c.classList.contains('quality-card') && !c.querySelector(':scope > .card-menu .report-csv-btn')).map(c => c.id),
    };
  });
  check('tab Chất lượng kết nối đủ 13 báo cáo, 4 nhóm', quality.order.length === 13 && quality.groups === 4
    && quality.order[0] === 'chart_stack_prefix_pct' && quality.order.at(-1) === 'chart_avgdur_vs_rate' && !quality.noMenu.length, quality);
  check('lối tắt và phạm vi đầu tab', quality.nav.join() === 'Kết nối 2,Nguyên nhân lỗi 5,Số đích 3,Thời lượng 3' && /tài khoản.*13 báo cáo/.test(quality.scope), quality);
  check('thẻ cùng hàng nối liền', quality.gaps.length === 5 && quality.gaps.every(gap => gap === 0), quality.gaps);

  // Giai đoạn 3: mỗi card đọc độc lập — có Cách đọc, nút Chú giải, Tải CSV ở bảng số liệu; tiêu đề không còn mã/thuật ngữ nội bộ.
  // Mã đầu số gốc (_092, vbn_vt…) được phép: người dùng muốn giữ mã như bản cũ (08/12).
  const st = await page.evaluate(() => {
    const BAN = /\b(Telco|Account|account_id|Heatmap|CCU|billsec|Billsec|hangup_cause|Peak|ASR|Erlang|MTTR|RN|CF|Reactive|Block|Random Number|NORMAL_\w+|USER_BUSY|NO_ANSWER|CALL_REJECTED|UNALLOCATED_NUMBER|ORIGINATOR_CANCEL|NO_USER_RESPONSE)\b/;
    const cards = [...document.querySelectorAll('#reportGrid > .card[data-tab]')]
      .filter(c => c.dataset.tab !== 'settings' && !/^(reportMore_|advancedGroup|diagGroup|cidGroup|gatewayGroup)/.test(c.id));
    const plotText = pl => {
      const L = pl.layout || {}, t = v => typeof v === 'string' ? v : (v && v.text) || '';
      return [t(L.title), ...Object.keys(L).filter(k => /^[xy]axis\d*$/.test(k)).map(k => t(L[k].title)), ...(pl.data || []).map(d => d.name || '')].join(' | ');
    };
    return {
      cards: cards.length,
      noHowto: cards.filter(c => !c.querySelector('.report-howto')).map(c => c.id),
      // Khung card: Cách đọc / phạm vi không đứng trên tiêu đề; card biểu đồ có hàng chân ngay trên Bảng số liệu.
      metaAboveTitle: cards.filter(c => {
        const h = c.querySelector('h2, h3'); if (!h || h.closest('.report-statistics, .table-card-body')) return false;
        return [...c.querySelectorAll('.report-howto, .report-scope-subtitle')].some(m => !m.closest('.report-foot') && (m.compareDocumentPosition(h) & Node.DOCUMENT_POSITION_FOLLOWING));
      }).map(c => c.id),
      badFoot: cards.filter(c => c.classList.contains('chart-report-card') && !c.querySelector(':scope > .report-foot > .report-howto + .glossary-link, :scope.quality-card > .card-menu > .report-howto + .card-menu-items > .glossary-link')).map(c => c.id),
      noGlossary: cards.filter(c => !c.querySelector('[data-glossary-card]')).map(c => c.id),
      noCsv: cards.filter(c => (c.querySelector('.report-statistics') || c.querySelector('table')) && !c.querySelector('.report-csv-btn, #retryExportCsv')).map(c => c.id),
      badTitles: Object.entries(REPORT_CARD_TITLES).filter(([, v]) => BAN.test(v)),
      badPlots: [...document.querySelectorAll('#reportGrid .js-plotly-plot')].map(pl => [pl.id, plotText(pl)]).filter(([, t]) => BAN.test(t)),
      scope: document.querySelector('#reportGrid > .card[data-report-scope]')?.dataset.reportScope || '',
    };
  });
  check('mỗi card có dòng Cách đọc', st.cards >= 80 && !st.noHowto.length, st.noHowto);
  check('Cách đọc và phạm vi nằm dưới tiêu đề card', !st.metaAboveTitle.length, st.metaAboveTitle);
  check('card biểu đồ có hàng chân Cách đọc · Chú giải', !st.badFoot.length, st.badFoot);
  check('mỗi card có nút Chú giải', !st.noGlossary.length, st.noGlossary);
  check('mỗi bảng số liệu có Tải CSV', !st.noCsv.length, st.noCsv);
  check('tiêu đề card không còn mã nội bộ', !st.badTitles.length, st.badTitles);
  check('tiêu đề/trục/chú thích biểu đồ không còn thuật ngữ', !st.badPlots.length, st.badPlots);
  check('dòng phạm vi ghi tài khoản', /tài khoản/.test(st.scope), st.scope);
  // Giai đoạn 4: chế độ khách hàng chỉ còn khoảng 30 card, không card nội bộ/trùng nào lọt ra, kể cả qua ô tìm báo cáo.
  const cv = await page.evaluate(async () => {
    const tabs = ['overview', 'quality', 'time', 'advanced', 'diag', 'cid', 'billing'];
    const visible = () => tabs.flatMap(t => {
      tabReportExpanded[t] = true; showTab(t);
      return [...document.querySelectorAll(`#reportGrid > .card[data-tab="${t}"]:not(.report-more-toggle):not(.cid-tier-header):not(.cid-summary-panel)`)]
        .filter(c => c.style.display !== 'none' && !/^(advancedGroup|diagGroup|cidGroup)/.test(c.id));
    });
    const full = visible().length;
    document.querySelector('[data-menu="customer-view"]').click();
    const cards = visible();
    const input = document.getElementById('reportFinderInput');
    input.value = 'gateway'; input.dispatchEvent(new Event('input'));
    const finderGateway = [...document.querySelectorAll('.report-finder-result')].map(b => b.textContent);
    input.value = ''; input.dispatchEvent(new Event('input'));
    const out = {
      full, customer: cards.length, leaked: cards.filter(c => c.classList.contains('internal-report')).map(c => c.id),
      missing: [...INTERNAL_REPORTS].filter(id => !resolveReportCard(id)),
      finderGateway, menu: document.querySelector('[data-menu="customer-view"]').textContent,
    };
    document.querySelector('[data-menu="customer-view"]').click();
    out.restored = visible().length;
    out.saved = localStorage.getItem('report-view');
    return out;
  });
  check('chế độ khách hàng còn ~30 card', cv.full >= 80 && cv.customer >= 25 && cv.customer <= 36 && !cv.leaked.length, cv);
  check('mọi card nội bộ có thật', !cv.missing.length, cv.missing);
  check('tìm báo cáo không lộ card nội bộ', !cv.finderGateway.length, cv.finderGateway);
  check('bật/tắt chế độ khách hàng', cv.menu === 'Xem đầy đủ báo cáo' && cv.restored === cv.full && cv.saved === 'full', cv);
  const csv = await page.evaluate(() => reportCardCsv(document.getElementById('chart_stack_prefix_pct').closest('.card')));
  // Bảng dựng dần theo từng bước: máy chậm thì phải đợi có dòng rồi mới đọc CSV.
  await page.waitForSelector('#topDestTable tbody tr:not([data-empty])', { state:'attached', timeout:30000 });
  const lists = await page.evaluate(() => reportCardCsv(document.getElementById('table_top_dest')));
  check('CSV số đích gồm tên danh sách', lists.startsWith('Danh sách,Số đích,Tổng cuộc') && /\nBị gọi nhiều nhất,/.test(lists), lists.slice(0, 160));
  check('Tải CSV xuất đủ cột', csv.startsWith('Chuỗi số liệu,Danh mục / Thời điểm,Giá trị') && csv.split('\n').length > 1, csv.slice(0, 120));

  check('telco', JSON.stringify(r.telco) === JSON.stringify(['Other','Other','MOBI','MOBI','VIETTEL','VINA']), r.telco);
  check('rn theo tài khoản', r.rn === 1, r.rn);
  check('phút trùng tên', new Set(r.minutesBars).size === 2, r.minutesBars);
  check('gauge trống', r.gaugeEmpty, r.gaugeEmpty);
  check('histogram billsec > 0', JSON.stringify(r.histX) === '[30]', r.histX);
  check('rn histogram trống', r.rnEmpty, r.rnEmpty);
  check('khung giờ vàng ẩn ô ít mẫu', r.golden[0] === 50 && r.golden[1] === null, r.golden);
  check('heatmap TB theo Thứ', r.heat === 1.5, r.heat);
  check('khung giờ vàng cắt trục giờ', JSON.stringify(r.goldenRange) === '[8.5,9.5]', r.goldenRange);
  check('cảnh báo gom dòng Ổn', JSON.stringify(r.alerts) === JSON.stringify(['DIV:true', 'DETAILS:Ổn 2 kiểm tra không có vấn đề']), r.alerts);
  check('bảng cước tách tài khoản / nhà mạng', r.billingAccountRows.length === 1 && r.billingTelcoRows.join() === 'VT'
    && (r.billingFoot.match(/TỔNG/g) || []).length === 2, r);
  check('cảnh báo gộp tài khoản', r.pooled, r.pooled);
  check('xuất PNG gồm biểu đồ bị sót trước đây', ['chart_conn_donut','chart_minutes_day'].every(id => r.pngIds.includes(id)), r.pngIds);

  // Người dùng thường ở chế độ máy chủ: xem đủ báo cáo như admin, vẫn tự đổi được; không gửi lưu tên tài khoản (chỉ admin).
  const userPage = await browser.newPage({ viewport:{ width:1440, height:900 } });
  const namePosts = [];
  userPage.on('request', req => { if (req.url().includes('/api/account-names') && req.method() === 'POST') namePosts.push(req.url()); });
  await userPage.route('**/api/me', route => route.fulfill({ json:{ server:true, admin:false, username:'khach' } }));
  await userPage.goto(`http://127.0.0.1:${server.address().port}/?csv=/tests/ui/fixtures/sample.csv`);
  await userPage.waitForFunction(() => window.mptLimitedUser === true && document.getElementById('chart_minutes_day')?._fullData?.length, null, { timeout:45000 });
  const plain = await userPage.evaluate(() => {
    tabReportExpanded.overview = true; // donut nằm sau "Hiển thị thêm" của Tổng quan
    showTab('overview');
    const donut = resolveReportCard('chart_conn_donut');
    const out = {
      customer: document.body.classList.contains('customer-view'),
      menuHidden: document.querySelector('[data-menu="customer-view"]').hidden,
      internalShown: !!donut && donut.style.display !== 'none',
    };
    accountNameMap = { ...accountNameMap, '999': 'Thử' }; saveMap();
    return out;
  });
  await userPage.waitForTimeout(500);
  check('người dùng thường xem đủ báo cáo, tự đổi được chế độ', !plain.customer && !plain.menuHidden && plain.internalShown, plain);
  check('người dùng thường không gửi lưu tên tài khoản', !namePosts.length, namePosts);
  await userPage.close();
  if (errors.length) fails.push(...errors);
  if (fails.length) throw new Error(fails.join('\n'));
  console.log('Report logic OK: telco, RN, phút trùng tên, gauge, histogram, khung giờ vàng, heatmap, bảng cước, cảnh báo gộp, chú giải, cách đọc, Tải CSV, thuật ngữ, chế độ khách hàng.');
} finally {
  await browser.close();
  await new Promise(resolve => server.close(resolve));
}

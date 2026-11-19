import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { server } from './mock-server.mjs';

const require = createRequire(import.meta.url);
let playwright;
try { playwright = require('playwright'); }
catch {
  const base = process.env.CODEX_NODE_MODULES || path.join(process.env.USERPROFILE || '', '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'node', 'node_modules');
  playwright = createRequire(path.join(base, 'entry.js'))('playwright');
}
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${server.address().port}`;
const out = new URL('./out/', import.meta.url);
await fs.mkdir(out, { recursive: true });
let browser;
try {
  browser = await playwright.chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' });
  for (const theme of ['light', 'dark']) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${base}/?csv=/tests/ui/fixtures/sample.csv`);
    await page.waitForFunction(() => document.getElementById('kpi_total_text')?.textContent.trim() === '8.000', { timeout: 45000 });
    await page.locator('#reportLoading.show').waitFor({ state: 'hidden' });
    await page.locator('[data-tab="billing"].tab-btn').click();
    await page.waitForFunction(() => lastBilling && !billingBusy);
    assert.equal(await page.locator('#billingAdvanced').getAttribute('open'), null);
    assert.equal(await page.locator('#table_billing_by_account').isVisible(), true);
    assert.equal(await page.locator('#table_billing_by_period').isVisible(), true);
    assert.equal(await page.locator('#billingMoneyGroup').isVisible(), false);
    assert.match(await page.locator('#billingResultScope').textContent(), /Tài khoản:.*Nhà mạng:.*8.000 cuộc gọi/);
    assert.ok(await page.locator('#panel_billing_config').evaluate(el => el.getBoundingClientRect().height < 300));
    const columns = await page.locator('#panel_billing_kpi .kpi-row').evaluate(el => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    assert.equal(columns, 2, 'No empty third KPI column without a rate');
    await page.screenshot({ path: fileURLToPath(new URL(`billing-${theme}-no-rate.png`, out)), fullPage: true });

    // Capture actual export contents without writing customer data or changing the browser download folder.
    await page.evaluate(() => { window.billingDownloads = []; downloadTextFile = (name, text) => billingDownloads.push({ name, text }); });
    await page.locator('#billExport').click();
    await page.locator('#billExportDetail').click();
    const emptyExports = await page.evaluate(() => billingDownloads);
    assert.equal(emptyExports.length, 2);
    assert.match(emptyExports[0].text, /Trạng thái đơn giá,Chưa có đơn giá/);
    assert.ok(emptyExports[0].text.split('\n\n')[1].split('\n').slice(1).every(row => row.endsWith(',')));
    assert.ok(emptyExports[1].text.split('\n').slice(1).every(row => row.endsWith(',,Chưa có đơn giá')));

    await page.locator('#billMetric').selectOption('minutes');
    assert.equal(await page.locator('#billExport').isDisabled(), true);
    await page.evaluate(() => exportBillingSummary());
    assert.equal(await page.evaluate(() => billingDownloads.length), 2, 'Pending changes must block exports');
    await page.locator('#billCalc').click();
    await page.waitForFunction(() => !billingBusy && lastBilling.cfg.metric === 'minutes');
    assert.equal(await page.locator('#billExport').isDisabled(), false);
    await page.locator('#reportMore_billing button').click();
    await page.locator('#chart_billing_by_period .main-svg').first().waitFor();
    assert.equal(await page.evaluate(() => resolveReportCard('chart_billing_by_period').hidden), false);
    assert.match(await page.locator('#chart_billing_by_period .gtitle').textContent(), /Phút tính cước/);
    await page.locator('#reportMore_billing button').click();

    await page.locator('#billRate').fill('250');
    assert.equal(await page.locator('#billKpiCostText').textContent(), '—', 'Typing a rate must not silently apply it');
    await page.locator('#billRate').press('Enter');
    await page.waitForFunction(() => !billingBusy && lastBilling.cfg.rate === 250);
    assert.equal(await page.locator('#billingRateEmpty').isVisible(), false);
    assert.equal(await page.locator('#billingMoneyGroup').isVisible(), true);
    assert.equal(await page.locator('#billingMoneyGroup').evaluate(el => getComputedStyle(el).gridColumn), 'auto', 'Money must not leave an empty row in the KPI grid');
    const cost = await page.evaluate(() => lastBilling.res.totals.cost);
    assert.ok(cost > 0);
    await page.locator('#billExport').click();
    await page.locator('#billExportDetail').click();
    const pricedExports = await page.evaluate(() => billingDownloads.slice(2));
    assert.ok(pricedExports[0].text.split('\n').find(row => row.startsWith('TỔNG,')).endsWith(',' + cost));
    assert.ok(pricedExports[1].text.split('\n').slice(1).every(row => row.endsWith(',Đã có đơn giá') && !row.endsWith(',,Đã có đơn giá')));

    // A slower response from an older scope must not overwrite the newer result.
    const template = await page.evaluate(() => lastBilling.res);
    let releaseOld;
    await page.route('**/api/billing-report', async route => {
      const { cfg } = route.request().postDataJSON();
      if (cfg.rate === 300) await new Promise(resolve => { releaseOld = resolve; });
      const report = structuredClone(template);
      report.totals.cost = cfg.rate * 10;
      await route.fulfill({ json: { report, rowCount: report.totals.calls, detailCount: 1 } });
    });
    await page.evaluate(() => {
      window.billingOriginalSource = lastReportDataUrl;
      serverBackedReport = true;
      lastReportDataUrl = '/api/calldata.csv?profile_id=p1&account_id=101';
      document.getElementById('billRate').value = '300';
      window.billingOldDone = false;
      renderBillingTab().finally(() => { window.billingOldDone = true; });
      document.getElementById('billRate').value = '350';
      renderBillingTab();
    });
    await page.waitForFunction(() => !billingBusy && lastBilling.cfg.rate === 350);
    assert.ok(releaseOld);
    releaseOld();
    await page.waitForFunction(() => window.billingOldDone);
    assert.equal(await page.evaluate(() => lastBilling.res.totals.cost), 3500);
    assert.equal(await page.evaluate(() => lastBilling.params.account_id), '101');
    await page.unroute('**/api/billing-report');
    await page.evaluate(async () => {
      serverBackedReport = false;
      lastReportDataUrl = window.billingOriginalSource;
      document.getElementById('billRate').value = '250';
      await renderBillingTab();
    });

    await page.locator('#billingAdvanced summary').click();
    await page.locator('#billUseOwnRange').check();
    assert.equal(await page.locator('#billingOwnRangeFields').isVisible(), true);
    await page.locator('#billStartDate').fill('2099-01-02');
    await page.locator('#billEndDate').fill('2099-01-01');
    await page.locator('#billCalc').click();
    assert.equal(await page.evaluate(() => lastBilling.cfg.rate), 250);
    assert.equal(await page.locator('#billExport').isDisabled(), true);
    await page.locator('#billUseOwnRange').uncheck();
    const account = await page.locator('#billAccount option').nth(1).getAttribute('value');
    await page.locator('#billAccount').selectOption(account);
    await page.locator('#billCalc').click();
    await page.waitForFunction(id => !billingBusy && lastBilling.cfg.account === id, account);
    assert.ok(await page.evaluate(() => lastBilling.res.accounts.length === 1));
    assert.ok((await page.locator('#billingResultScope').textContent()).includes('(' + account + ')'));
    await page.locator('#billingAdvanced summary').click();

    await page.addScriptTag({ path: fileURLToPath(new URL('./vendor/axe.min.js', import.meta.url)) });
    for (const width of [1440, 1024, 600]) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate(() => scrollTo(0, 0));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `Overflow at ${width}, ${theme}`);
      const audit = await page.evaluate(() => axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
      assert.deepEqual(audit.violations.map(v => ({ id: v.id, targets: v.nodes.map(n => n.target) })), [], `Accessibility at ${width}, ${theme}`);
      await page.screenshot({ path: fileURLToPath(new URL(`billing-${theme}-${width}.png`, out)), fullPage: true });
      if (width === 600) {
        await page.locator('#billingAdvanced summary').click();
        await page.locator('#billUseOwnRange').check();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Advanced date fields must fit at 600px');
        const expandedAudit = await page.evaluate(() => axe.run(document, { runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] } }));
        assert.deepEqual(expandedAudit.violations.map(v => v.id), [], 'Expanded advanced controls must pass axe');
        await page.screenshot({ path: fileURLToPath(new URL(`billing-${theme}-advanced-600.png`, out)), fullPage: true });
      }
    }
    assert.deepEqual(errors, []);
    await page.close();
  }
  console.log('Billing UI: explicit apply, pending export guard, blank/priced CSV, non-money charts, scope, range validation, 3 widths and axe passed (light-only app under light/dark OS preferences).');
} finally {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
}

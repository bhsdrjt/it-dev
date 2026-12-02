const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const browser = process.env.CHROME_PATH || ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
const viewer = ['equipment.view', 'coal.view', 'transactions.view', 'monitoring.view', 'timeline.view', 'activity.view'];
const profiles = { viewer, transactions: ['transactions.view'], mixed: ['equipment.view', 'equipment.ping', 'coal.view', 'coal.delete', 'transactions.view', 'transactions.copy_loading', 'transactions.restore', 'monitoring.view'], monitoring: ['monitoring.view'], equipment: ['equipment.view'], coal: ['coal.view'], biostar: ['biostar.import'], legacyBiostar: ['biostar.import.view', 'biostar.import.start'], none: [] };
for (const size of ['1280,720', '390,844']) for (const [name, permissions] of Object.entries(profiles)) test(`permission layout ${name} ${size}`, { skip: !browser, timeout: 30000 }, async () => {
  const profile = await mkdtemp(join(process.env.TEMP ? join(process.env.TEMP, 'opencode') : process.cwd(), 'permission-layout-'));
  const script = `
    sessionStorage.setItem('token', 'fixture-only');
    const permissions = ${JSON.stringify(permissions)};
    const check = (ok, label) => { if (!ok) throw Error(label); };
    const visible = node => !!node && node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
    const tick = () => new Promise(resolve => setTimeout(resolve, 150));
    const clickWhenReady = async selector => {
      for (let i = 0; i < 20; i++) {
        const node = document.querySelector(selector);
        if (visible(node) && !node.disabled) { node.click(); return; }
        await tick();
      }
      throw Error('Control not ready: ' + selector);
    };
    const calls = [];
    let productivityResponse = 'success';
    let releaseProductivity;
    let truckRequest;
    let truckLookupError = false;
    let loadingLocationRow = { LoadingLocationID: 7, strStockPileName: null };
    window.fetch = async (path, options = {}) => {
      calls.push(path);
      check(!options.method || options.method === 'GET' || (path === '/productivity/running-trucks' && options.method === 'POST'), 'fixture forbids writes except read-only truck lookup');
      let data;
      if (path === '/auth/me') data = { username: 'fixture', permissions };
      else if (path.startsWith('/productivity/hauling-slow-records?')) {
        const query = new URL(path, location.origin).searchParams;
        check(query.get('start') === '2026-11-06T06:00:00.000Z' && query.get('end') === '2026-11-07T06:00:00.000Z' && query.get('asOf') === '2026-11-07T01:00:00.123Z' && query.get('page') === '1' && query.get('locationId') === '5' && query.get('destination') === 'PORT A', 'hauling slow drilldown preserves route scope');
        data = { rows: [{ CTFinalLoadingTonnageID: 78, CoalDeliveryNumber: 'HAUL-78', EquipmentID: 12, strEquipmentName: 'TR-12', strContractorName: 'COMPANY FIXTURE', strStockPileName: 'ORIGIN FIXTURE', strDumpingLocationName: 'PORT A', dtEmpty: '2026-11-06T18:00:00Z', dtLoaded: '2026-11-06T19:00:00Z', dumpingLoadedAt: '2026-11-06T21:10:00.123Z', dumpingEmptyAt: '2026-11-06T21:30:00.456Z', loadingMinutes: 60, haulingMinutes: 130, avgMinutes: 42.5 }], hasMore: false, totalCount: 1 };
      }
      else if (path.startsWith('/productivity/slow-records?')) {
        const query = new URL(path, location.origin).searchParams;
        check(query.get('start') === '2026-11-06T06:00:00.000Z' && query.get('end') === '2026-11-07T06:00:00.000Z' && query.get('asOf') === '2026-11-07T01:00:00.123Z' && query.get('page') === '1' && query.get('locationId') === '6', 'slow drilldown preserves result scope');
        data = { rows: [{ CTFinalLoadingTonnageID: 77, CoalDeliveryNumber: 'SLOW-77', EquipmentID: 12, strEquipmentName: 'TR-12', strContractorName: 'COMPANY FIXTURE', strStockPileName: 'ORIGIN FIXTURE', strDumpingLocationName: 'DESTINATION FIXTURE', dtEmpty: '2026-11-06T18:00:00Z', dtLoaded: '2026-11-06T20:10:00Z', durationMinutes: 130, loadingMinutes: 130, haulingMinutes: 95, avgMinutes: 120 }], hasMore: false, totalCount: 1 };
      }
      else if (path === '/productivity/running-trucks') {
        truckRequest = JSON.parse(options.body);
        if (truckLookupError) return { ok: false, status: 503, json: async () => ({ message: 'Master gagal dimuat.' }) };
        data = { rows: truckRequest.equipmentIds.map(EquipmentID => ({ EquipmentID, strEquipmentName: EquipmentID === 22 ? 'TR RUN 02' : 'TR RUN 01', companyName: 'PT TRUCK A' })) };
      }
      else if (path.startsWith('/productivity/loading-records?')) {
        const query = new URL(path, location.origin).searchParams;
        check(query.get('start') === '2026-11-06T06:00:00.000Z' && query.get('end') === '2026-11-07T06:00:00.000Z' && query.get('asOf') === '2026-11-07T01:00:00.123Z' && query.get('page') === '1' && (query.get('locationId') === null || query.get('locationId') === '6'), 'drilldown preserves result scope');
        data = { rows: [{ CTFinalLoadingTonnageID: 77, CoalDeliveryNumber: 'FINAL-77', EquipmentID: 12, strEquipmentName: 'TR-12', strContractorName: 'COMPANY FIXTURE', strStockPileName: 'ORIGIN FIXTURE', strDumpingLocationName: 'DESTINATION FIXTURE', dtEmpty: '2026-11-06T18:00:00Z', dtLoaded: '2026-11-06T19:00:00Z', loadingMinutes: 60, haulingMinutes: 45, IsValid: false }], hasMore: false };
      }
      else if (path === '/productivity/companies') data = [{ CompanyID: 7, companyName: 'PT TRUCK A' }, { CompanyID: 8, companyName: 'PT TRUCK B' }];
      else if (path.startsWith('/productivity/loading-cycle')) {
        if (productivityResponse === 'pending') await new Promise(resolve => { releaseProductivity = resolve; });
        const query = new URL(path, location.origin).searchParams;
        check(['day', 'shift1', 'shift2'].includes(query.get('period')), 'cycle requests valid period');
        check(query.get('companyId') === null || query.get('companyId') === '7', 'cycle sends selected company only');
        if (productivityResponse === 'error') return { ok: false, status: 503, json: async () => ({ message: 'Perhitungan gagal.' }) };
        // Pit: 3 SK at 45.5 min; Stockpile: 110 and 130 min, local average 120.
data = { start: '2026-11-06T06:00:00.000Z', end: '2026-11-07T06:00:00.000Z', asOf: '2026-11-07T01:00:00.123Z', period: query.get('period'), locationId: null, companyId: Number(query.get('companyId')) || null, totalCount: 5, validCount: 5, slowCount: 1, averageMinutes: 75.3, rows: [{ LocationID: 5, strLocationName: 'PIT FIXTURE', totalCount: 3, validCount: 3, averageMinutes: 45.5, slowCount: 0, arrivedCount: 2, pendingCount: 1, totalTonnes: 90.25, tonnageCount: 3, truckRunning: 2, equipmentIds: [11, 12], destinations: [{ name: 'PORT A', transactionCount: 2, truckRunning: 1, equipmentIds: [12], averageHaulingMinutes: 42.5, haulingCount: 2, arrivedCount: 2, pendingCount: 0, slowCount: 1 }, { name: null, transactionCount: 1, truckRunning: 1, equipmentIds: [12], averageHaulingMinutes: null, haulingCount: 0, arrivedCount: 0, pendingCount: 1, slowCount: 0 }] }, { LocationID: 6, strLocationName: 'STOCKPILE FIXTURE', totalCount: 2, validCount: 2, averageMinutes: 120, slowCount: 1, arrivedCount: 1, pendingCount: 1, totalTonnes: 30.125, tonnageCount: 1, truckRunning: 2, equipmentIds: [21, 22], destinations: [{ name: 'PORT A', transactionCount: 1, truckRunning: 1, equipmentIds: [12], averageHaulingMinutes: 90, haulingCount: 1, arrivedCount: 1, pendingCount: 0, slowCount: 0 }, { name: 'CRUSHER', transactionCount: 1, truckRunning: 1, equipmentIds: [12], averageHaulingMinutes: null, haulingCount: 0, arrivedCount: 0, pendingCount: 1, slowCount: 0 }] }] };
      }
      else if (path === '/productivity/locations') {
        if (productivityResponse === 'error') return { ok: false, status: 503, json: async () => ({ message: 'Daftar front gagal dimuat.' }) };
        data = productivityResponse === 'empty' ? [] : [{ LocationID: 5, strLocationName: 'PIT FIXTURE' }, { LocationID: 6, strLocationName: 'STOCKPILE FIXTURE' }];
      }
      else if (path === '/biostar/imports') data = [];
      else if (path === '/apis') data = [{ id: 'one', apiName: 'Fixture API', ipAPI: '127.0.0.1', locationIDs: [7] }];
      else if (path.startsWith('/equipments')) data = [{ EquipmentID: 10, strTruckCN: 'TR-10' }];
      else if (path === '/locations') data = [{ LocationID: 7, strLocationName: 'Fixture location' }];
      else if (path === '/coal-calories') data = [{ CoalQualityAGMID: 1, CoalQualityID: 11, CoalQualityName: 'SEAM FIXTURE', Coalcalory: 5000, dtUpdatedAt: '2026-10-01T08:00:00' }];
      else if (path.startsWith('/anomalies?')) data = { anomalies: [{ id: 'one', code: 'KIRIM_TANPA_PASANGAN_7D', severity: 'critical', category: 'pairing', title: 'Fixture anomaly', detail: 'Fixture detail', cdn: 'FIXTURE', truck: 'TR-10', equipmentId: 10, loadingId: 1, dumpingId: null, eventAt: new Date().toISOString() }], queries: [] };
      else if (path.startsWith('/transactions/truck-history?')) data = { equipmentId: 10, starttime: '2026-10-01T06:00:00', endtime: '2026-10-01T12:00:00', transactions: [], activities: [] };
      else if (path.startsWith('/transactions/timeline?')) data = { coalDeliveryNumber: 'FIXTURE', transactions: ['Kirim', 'Terima', 'Terima'].map((Transaksi, i) => ({ Transaksi, CTFinalTonnageID: i + 1, CoalDeliveryNumber: 'FIXTURE', RefDumpingTonnageID: null, dtLoaded: '2026-10-01T08:00:00.000', dtEmpty: '2026-10-01T09:00:00.000', dtTimeCollected: '2026-10-01T08:00:00.000', UserName: 'dispatcher', dtDeletedAt: i === 2 ? '2026-10-02T08:00:00' : null, ...(i === 0 ? loadingLocationRow : { strStockPileName: null }) })), activities: [] };
      else if (path === '/transactions/detail?kind=Terima&tonnageId=2') data = { CTFinalDumpingTonnageID: 2, CoalDeliveryNumber: 'FRESH-RECEIPT', dtDeletedAt: null };
      else throw Error('Unexpected fixture request: ' + path);
      return { ok: true, json: async () => data };
    };
    const layout = () => {
      check(document.documentElement.scrollWidth <= innerWidth, 'viewport horizontal overflow');
      check(document.documentElement.scrollHeight <= innerHeight, 'viewport vertical overflow');
      for (const box of document.querySelectorAll('.panel-toolbar, .page-heading, .topbar, .card-actions')) if (visible(box)) {
        check(box.scrollWidth <= box.clientWidth + 1, 'container clipped: ' + box.className);
      }
      for (const table of document.querySelectorAll('table')) if (visible(table)) {
        const count = [...table.querySelectorAll('thead th')].filter(visible).length;
        for (const row of table.querySelectorAll('tbody tr')) check([...row.children].filter(visible).length === count, 'header/cell alignment');
      }
      for (const box of document.querySelectorAll('.row-actions, .card-actions, .anomaly-route-actions')) if (visible(box)) check([...box.querySelectorAll('button')].some(visible), 'empty action container');
    };
    const open = async text => {
      const find = () => [...document.querySelectorAll('.sidebar nav button')].find(node => visible(node) && node.textContent.includes(text));
      let button = find();
      if (!button) {
        for (const toggle of document.querySelectorAll('.sidebar-group-toggle')) if (toggle.getAttribute('aria-expanded') === 'false' && !visible(find())) toggle.click();
        await tick();
        button = find();
      }
      check(button, 'navigation ' + text); button.click(); await tick(); layout();
    };
    window.addEventListener('load', async () => { try {
      await tick(); layout();
      if (permissions.length === 1 && permissions[0] === 'equipment.view') check(calls.slice(1).sort().join('|') === '/apis|/equipments|/locations', 'equipment-only default loads its references');
      if (permissions.length === 1 && permissions[0] === 'coal.view') check(calls.length === 2 && calls[1] === '/coal-calories', 'coal-only default loads coal data');
      if (permissions.includes('monitoring.view')) {
        check(calls.length === 2 && calls[1].startsWith('/anomalies?'), 'only default monitoring fetches at login');
        if (permissions.includes('transactions.view')) {
          await clickWhenReady('.anomaly-open'); await tick();
          document.querySelector('.anomaly-route-transaction').click(); await tick();
          check(document.querySelector('#coal-delivery-number').value === 'FIXTURE', 'first transaction mount receives SK target');
          check(calls.filter(path => path.startsWith('/transactions/timeline?')).length === 1 && document.querySelector('.transaction-summary').textContent.includes('FIXTURE'), 'first monitoring link auto-searches once');
          await open('Anomali transaksi');
        }
        if (permissions.includes('timeline.view')) {
          await clickWhenReady('.anomaly-open'); await tick();
          document.querySelector('.anomaly-route-timeline').click(); await tick();
          check(document.querySelector('#history-truck').value === 'TR-10 · #10', 'first history mount receives truck target');
          check(calls.filter(path => path === '/equipments?activeOnly=true').length === 1 && calls.filter(path => path.startsWith('/transactions/truck-history?')).length === 1, 'first truck target loads references and automatically searches once');
        }
      }
      const nav = document.querySelector('.sidebar nav');
      const groupButtons = (permissions.includes('monitoring.view') ? 3 : 0) + ((permissions.includes('transactions.view') || permissions.includes('timeline.view')) ? 1 + Number(permissions.includes('transactions.view')) + Number(permissions.includes('timeline.view')) : 0);
      check([...nav.querySelectorAll('button')].filter(visible).length === permissions.filter(code => code === 'biostar.import' || (code.endsWith('.view') && !code.startsWith('biostar.') && code !== 'monitoring.view' && code !== 'transactions.view' && code !== 'timeline.view')).length + groupButtons, 'sidebar excludes forbidden pages');
      const monitoringToggle = nav.querySelector('[aria-controls="sidebar-monitoring"].sidebar-group-toggle');
      const analysisToggle = nav.querySelector('[aria-controls="sidebar-analysis"].sidebar-group-toggle');
      check(Boolean(monitoringToggle) === permissions.includes('monitoring.view'), 'monitoring group follows monitoring permission');
      if (monitoringToggle) {
        check(monitoringToggle.getAttribute('aria-expanded') === 'true' && visible(nav.querySelector('#sidebar-monitoring')), 'monitoring submenu opens for the active monitoring page');
        check(nav.querySelectorAll('#sidebar-monitoring button').length === 2, 'monitoring group holds anomaly and duration submenus');
        monitoringToggle.click(); await tick();
        check(monitoringToggle.getAttribute('aria-expanded') === 'false' && !visible(nav.querySelector('#sidebar-monitoring')), 'monitoring group collapses');
        monitoringToggle.click(); await tick();
        check(visible(nav.querySelector('#sidebar-monitoring')), 'monitoring group reopens');
      }
      check(Boolean(analysisToggle) === (permissions.includes('transactions.view') || permissions.includes('timeline.view')), 'analysis group follows analysis permissions');
      if (analysisToggle) {
        const analysisItems = [...nav.querySelectorAll('#sidebar-analysis button')].map(node => node.textContent);
        check(analysisItems.join('|') === [permissions.includes('transactions.view') ? 'Analisa transaksi' : '', permissions.includes('timeline.view') ? 'Timeline truck' : ''].filter(Boolean).join('|'), 'analysis group lists only permitted submenus');
        analysisToggle.click(); await tick(); analysisToggle.click(); await tick();
        check(visible(nav.querySelector('#sidebar-analysis')), 'analysis group remembers open state');
        const equipmentButton = [...nav.querySelectorAll(':scope > button')].find(node => node.textContent.includes('Equipment checks'));
        if (equipmentButton) check(Boolean(analysisToggle.compareDocumentPosition(equipmentButton) & Node.DOCUMENT_POSITION_FOLLOWING), 'analysis group sits above equipment checks');
      }
      const productivityMenu = [...nav.querySelectorAll('button')].find(node => node.textContent.includes('Durasi Angkut'));
      check(visible(productivityMenu) === permissions.includes('monitoring.view'), 'productivity menu follows monitoring permission');
      if (permissions.includes('monitoring.view')) {
        const readsBefore = calls.length;
        await open('Durasi Angkut');
        check(productivityMenu.getAttribute('aria-current') === 'page', 'productivity navigation marked current');
        check(visible(document.querySelector('#hauling-productivity-title')), 'productivity heading visible');
        check(document.querySelector('.topbar-context').textContent.includes('Durasi Angkut'), 'productivity topbar label');
        check(calls.slice(readsBefore).length === 2 && calls.slice(readsBefore).includes('/productivity/companies') && calls.slice(readsBefore).includes('/productivity/loading-cycle?period=day'), 'opening productivity loads companies and calculates once');
        check(!document.querySelector('#productivity-location') && !document.querySelector('#productivity-date'), 'no location or date filter');
        const periodSelect = document.querySelector('[aria-label="Periode produktivitas"]');
        check(periodSelect && [...periodSelect.options].map(option => option.value).join(',') === 'day,shift1,shift2,custom', 'period selector offers day, both shifts and custom range');
        const cycleForm = document.querySelector('.productivity-page form');
        productivityResponse = 'pending';
        cycleForm.requestSubmit(); cycleForm.requestSubmit(); await tick(); layout();
        const skeleton = document.querySelector('.productivity-page .anomaly-skeleton');
        check(skeleton?.getAttribute('aria-busy') === 'true' && skeleton.querySelectorAll('.skeleton-row').length === 6, 'productivity uses shared skeleton while calculating');
        check(!document.querySelector('[aria-label="Hasil loading time"]'), 'skeleton replaces stale results');
        productivityResponse = 'success'; releaseProductivity(); await tick();
        check(!document.querySelector('.productivity-page .anomaly-skeleton'), 'skeleton disappears after results load');
        check(calls.filter(path => path.startsWith('/productivity/loading-cycle')).length === 2, 'double submit adds only one calculation after auto-load');
        check(document.querySelector('[aria-label="Hasil loading time"]').textContent.includes('75,3 menit'), 'average renders in minutes');
        const cycleResult = document.querySelector('[aria-label="Hasil loading time"]').textContent;
        check(cycleResult.includes('Asal Loading dengan data') && cycleResult.includes('50% dari sampel durasi') && cycleResult.includes('Dibandingkan asal loading masing-masing'), 'loading KPIs show data fronts, local slow percentage and above-average note');
        const stockpileCells = [...[...document.querySelector('[aria-label="Rata-rata per asal loading"] tbody').rows].find(row => row.textContent.includes('STOCKPILE FIXTURE')).cells];
        check(stockpileCells[7].textContent === '2' && document.querySelector('#productivity-loading thead').textContent.includes('Truck Running'), 'loading shows distinct trucks per front');
        check(stockpileCells[1].textContent === '2' && stockpileCells[2].textContent === '1' && stockpileCells[3].textContent === '1', 'location total equals arrived plus pending SK');
        check(stockpileCells[4].textContent.trim() === '30,13', 'net tonnes render without coverage note');
        check(!document.querySelector('#productivity-loading thead').textContent.includes('Tujuan') && stockpileCells.length === 8, 'loading summary omits destination column');
        const timeTabs = [...document.querySelectorAll('.productivity-tabs button')];
        check(timeTabs[0].getAttribute('aria-pressed') === 'true' && !cycleResult.includes('avg hauling time'), 'loading time is default without hauling metrics');
        const companySelect = document.querySelector('select[aria-label="Company truck"]');
        check(companySelect && [...companySelect.options].map(option => option.textContent).join('|') === 'Semua company|PT TRUCK A|PT TRUCK B', 'company filter lists distinct truck companies with all option');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(companySelect, '7');
        companySelect.dispatchEvent(new Event('change', { bubbles: true })); await tick(); await tick();
        const companyQuery = new URL(calls.filter(path => path.startsWith('/productivity/loading-cycle?')).at(-1), location.origin).searchParams;
        check(companyQuery.get('companyId') === '7', 'company filter applies to dashboard query');
        document.querySelector('[aria-label="Lihat Truck Running STOCKPILE FIXTURE"]').click(); await tick(); await tick(); await tick();
        const truckDialog = document.querySelector('[aria-labelledby="running-trucks-title"]');
        check(truckDialog.open && truckDialog.textContent.includes('TR RUN 01') && truckDialog.textContent.includes('PT TRUCK A'), 'running trucks opens truck and company list');
        check(JSON.stringify(truckRequest) === JSON.stringify({ equipmentIds: [21, 22] }), 'loading truck list sends captured IDs only');
        check(truckDialog.querySelector('.panel-toolbar button:last-child').disabled, 'truck list pagination stays local');
        check(truckDialog.textContent.includes('Asal Loading STOCKPILE FIXTURE') && !truckDialog.textContent.includes('Front #6'), 'truck modal displays location name instead of ID');
        check(truckDialog.querySelector('.relation-modal-body > p strong')?.textContent === 'STOCKPILE FIXTURE', 'modal location name is bold');
        const companyTruckRows = truckDialog.querySelectorAll('tbody tr');
        check([...truckDialog.querySelectorAll('thead th')].map(node => node.textContent).join('|') === 'Company|List truck', 'company precedes truck list');
        check(companyTruckRows.length === 1 && companyTruckRows[0].cells[0].textContent === 'PT TRUCK A' && companyTruckRows[0].cells[1].textContent === 'TR RUN 01, TR RUN 02', 'trucks in same company share one comma-separated row');
        const truckSearch = truckDialog.querySelector('input[type="search"]');
        truckSearch.focus();
        const truckSearchStyle = getComputedStyle(truckSearch);
        check(truckSearchStyle.outlineStyle !== 'none' && parseFloat(truckSearchStyle.outlineWidth) > 0 && parseFloat(truckSearchStyle.outlineOffset) <= -parseFloat(truckSearchStyle.outlineWidth), 'truck search focus ring stays inside input bounds');
        check(parseFloat(truckSearchStyle.marginBottom) >= 12, 'truck search has space before table');
        const beforeTruckSearch = calls.length;
        for (const [query, expected] of [['  run 02  ', 'TR RUN 02'], ['pt truck a', 'TR RUN 01, TR RUN 02'], ['missing truck', null], ['', 'TR RUN 01, TR RUN 02']]) {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(truckSearch, query);
          truckSearch.dispatchEvent(new Event('input', { bubbles: true })); await tick();
          if (expected === null) check(!truckDialog.querySelector('tbody') && truckDialog.textContent.includes('Truck atau company tidak ditemukan.'), 'truck search shows empty result');
          else check(truckDialog.querySelector('tbody tr').cells[1].textContent === expected, 'truck search matches truck/company without case sensitivity and clears');
        }
        check(calls.length === beforeTruckSearch, 'truck search filters locally without extra requests');
        truckDialog.querySelector('.panel-heading button').click(); await tick();
        check(!document.querySelector('[aria-labelledby="running-trucks-title"]'), 'truck list closes');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(companySelect, '');
        companySelect.dispatchEvent(new Event('change', { bubbles: true })); await tick(); await tick();
        const beforeTab = calls.length;
        timeTabs[1].click(); await tick();
        const haulingPanel = document.querySelector('#productivity-hauling');
        const haulingRows = [...haulingPanel.querySelectorAll('tbody tr')];
        check(haulingPanel.querySelector('thead').textContent.includes('Truck Running') && haulingRows.every(row => row.cells[8].textContent === '1'), 'hauling shows distinct trucks per route rather than SK count');
        check(visible(haulingPanel) && !visible(document.querySelector('#productivity-loading')), 'hauling tab switches visible panel');
        const haulingKpis = [...haulingPanel.querySelectorAll('.productivity-hauling-kpis > div')].map(item => item.textContent);
        check(haulingKpis.length === 4 && haulingKpis[0].includes('Rata-rata hauling time') && haulingKpis[0].includes('58,33 menit') && haulingPanel.querySelectorAll('.productivity-hauling-kpis dt')[1].textContent === 'Total' && haulingKpis[1].includes('5 SK') && haulingKpis[1].includes('3 SK dengan waktu terhitung') && haulingKpis[2].includes('Total rute') && haulingKpis[2].includes('4') && haulingKpis[3].includes('SK di atas rata-rata') && haulingKpis[3].includes('1 SK'), 'hauling KPIs show weighted average, total SK, route count and above-average SK');
        check(calls.length === beforeTab && periodSelect.value === 'day', 'tabs reuse result and preserve period');
        truckLookupError = true;
        haulingRows.find(row => row.cells[1].textContent === 'Belum diisi').cells[8].querySelector('button').click(); await tick(); await tick(); await tick();
        check(document.querySelector('[aria-labelledby="running-trucks-title"] [role="alert"]').textContent.includes('Master gagal dimuat.'), 'truck lookup error is visible');
        truckLookupError = false;
        document.querySelector('[aria-labelledby="running-trucks-title"] [role="alert"] button').click(); await tick(); await tick(); await tick();
        const routeTrucks = document.querySelector('[aria-labelledby="running-trucks-title"]');
        check(routeTrucks.open && routeTrucks.textContent.includes('Belum diisi') && JSON.stringify(truckRequest) === JSON.stringify({ equipmentIds: [12] }), 'hauling truck list sends captured route IDs only');
        routeTrucks.dispatchEvent(new Event('cancel', { cancelable: true })); await tick();
        check(!document.querySelector('[aria-labelledby="running-trucks-title"]'), 'truck list handles Escape cancel');
        const haulingTotalButton = haulingPanel.querySelector('.productivity-hauling-kpis button');
        check(haulingTotalButton && !haulingTotalButton.disabled, 'hauling total SK is clickable');
        haulingTotalButton.click(); await tick(); await tick(); await tick();
        const haulingTotalDialog = document.querySelector('[aria-labelledby="loading-records-title"]');
        check(haulingTotalDialog.open && haulingTotalDialog.textContent.includes('FINAL-77'), 'hauling total SK opens FinalLoading detail');
        check(haulingTotalDialog.querySelector('thead').textContent.includes('Hauling time') && !haulingTotalDialog.querySelector('thead').textContent.includes('Loading time'), 'hauling total modal shows only hauling duration');
        const haulingBody = haulingTotalDialog.querySelector('tbody');
        const tallRows = Array.from({ length: 24 }, () => haulingBody.firstElementChild.cloneNode(true));
        tallRows.forEach(row => haulingBody.append(row));
        await tick();
        const tableScroll = haulingTotalDialog.querySelector('.table-scroll');
        check(tableScroll.getBoundingClientRect().height <= innerHeight * 0.5 + 1, 'modal table leaves room for pagination');
        const paginationBounds = haulingTotalDialog.querySelector('.panel-toolbar').getBoundingClientRect();
        const tallModalBounds = haulingTotalDialog.getBoundingClientRect();
        check(paginationBounds.top >= tallModalBounds.top && paginationBounds.bottom <= tallModalBounds.bottom, 'pagination stays visible with a full page of rows');
        tallRows.forEach(row => row.remove());
        const scrollSpacer = document.createElement('div');
        scrollSpacer.style.height = '1500px';
        haulingTotalDialog.querySelector('.relation-modal-body').append(scrollSpacer);
        haulingTotalDialog.scrollTop = 600; await tick();
        const closeButton = haulingTotalDialog.querySelector('.panel-heading button');
        const closeBounds = closeButton.getBoundingClientRect();
        const modalBounds = haulingTotalDialog.getBoundingClientRect();
        check(haulingTotalDialog.scrollTop > 0 && closeBounds.top >= modalBounds.top && closeBounds.bottom <= modalBounds.bottom, 'modal close button remains fully visible after scrolling');
        check(closeButton.contains(document.elementFromPoint(closeBounds.left + closeBounds.width / 2, closeBounds.top + closeBounds.height / 2)), 'modal close button remains unobstructed after scrolling');
        scrollSpacer.remove();
        closeButton.click(); await tick();
        check(haulingRows.length === 4 && haulingRows[0].cells[5].textContent === '90 menit' && haulingRows[1].cells[5].textContent === '42,5 menit' && haulingRows[2].cells[5].textContent === '—' && haulingRows[1].cells[7].textContent === '2', 'one row per route preserves averages and sample counts');
        check(haulingRows[1].cells[3].textContent === '2' && haulingRows[1].cells[4].textContent === '0' && haulingRows[2].cells[3].textContent === '0' && haulingRows[2].cells[4].textContent === '1', 'route arrived and pending counts split per destination');
        check(haulingRows[1].cells[4].querySelector('button').disabled && haulingRows[2].cells[3].querySelector('button').disabled, 'zero route counts disable drilldown');
        const haulingBars = [...haulingPanel.querySelectorAll('.productivity-duration-bar')];
        check(haulingBars.length === 4 && haulingBars.every(bar => bar.max === 90) && haulingBars[0].value === 90 && haulingBars[1].value === 42.5, 'route duration bars share scale and preserve real averages');
        check(haulingRows[1].cells[6].textContent.includes('50% dari sampel waktu') && haulingRows[2].cells[6].textContent.includes('Belum ada sampel'), 'route slow counts show local percentage');
        check(haulingRows[2].cells[6].querySelector('button').disabled, 'zero slow route count disables drilldown');
        haulingRows[1].cells[6].querySelector('button').click(); await tick(); await tick(); await tick();
        const haulingSlowDialog = document.querySelector('[aria-labelledby="slow-records-title"]');
        check(haulingSlowDialog.open && haulingSlowDialog.textContent.includes('Transaksi di atas avg hauling time') && haulingSlowDialog.textContent.includes('HAUL-78') && haulingSlowDialog.textContent.includes('130 menit') && haulingSlowDialog.textContent.includes('Rata-rata rute'), 'hauling slow modal shows route scope and hauling durations');
        check(!haulingSlowDialog.querySelector('thead').textContent.includes('Loading time'), 'hauling modal omits loading duration column');
        check(['Kosong Kirim', 'Muat Kirim', 'Muat Terima', 'Kosong Terima', '21:10:00.123', '21:30:00.456'].every(text => haulingSlowDialog.textContent.includes(text)), 'hauling slow modal shows all four weighing times including receipt precision');
        check(![...haulingSlowDialog.querySelectorAll('thead th')].some(th => th.textContent.includes('Rata-rata')) && haulingSlowDialog.querySelector('.helper').textContent.includes('Rata-rata rute: 42,5 menit'), 'hauling average shown once above table instead of every row');
        haulingSlowDialog.querySelector('.panel-heading button').click(); await tick();
        haulingRows[0].querySelector('button').click(); await tick(); await tick(); await tick();
        const routeQuery = new URL(calls.at(-1), location.origin).searchParams;
        check(routeQuery.get('locationId') === '6' && routeQuery.get('destination') === 'PORT A', 'hauling route opens scoped SK detail');
        const routeDialog = document.querySelector('[aria-labelledby="loading-records-title"]');
        check(routeDialog.querySelector('thead').textContent.includes('Hauling time') && !routeDialog.querySelector('thead').textContent.includes('Loading time'), 'hauling route modal shows only hauling duration');
        routeDialog.querySelector('.panel-heading button').click(); await tick();
        for (const [rowIndex, columnIndex, status] of [[0, 3, 'arrived'], [3, 4, 'pending']]) {
          haulingRows[rowIndex].cells[columnIndex].querySelector('button').click(); await tick(); await tick(); await tick();
          const statusDialog = document.querySelector('[aria-labelledby="loading-records-title"]');
          check(new URL(calls.at(-1), location.origin).searchParams.get('arrivalStatus') === status, 'hauling status modal preserves ' + status + ' filter');
          check(statusDialog.querySelector('thead').textContent.includes('Hauling time') && !statusDialog.querySelector('thead').textContent.includes('Loading time'), 'hauling ' + status + ' modal shows only hauling duration');
          statusDialog.querySelector('.panel-heading button').click(); await tick();
        }
        timeTabs[0].click(); await tick();
        const durationBars = [...document.querySelectorAll('#productivity-loading .productivity-duration-bar')];
        check(durationBars.length === 2 && durationBars.every(bar => bar.max === 120) && durationBars[0].value === 120 && durationBars[1].value === 45.5, 'front duration bars share scale and preserve real averages');
        check(!/valid/i.test(cycleResult) && cycleResult.includes('Total'), 'productivity hides validity labels and counts');
        check(!cycleResult.includes('Sehari penuh') && !cycleResult.includes('Data sampai'), 'period label and DB snapshot removed from result');
        check(!cycleResult.includes('Klik jumlah SK untuk detail'), 'per-front hint removed');
        check(cycleResult.includes('75,3 menit') && cycleResult.includes('PIT FIXTURE') && cycleResult.includes('STOCKPILE FIXTURE'), 'average and slow SK remain visible');
        check(cycleResult.includes('120 menit') && cycleResult.includes('PIT FIXTURE') && cycleResult.includes('STOCKPILE FIXTURE'), 'slow SK above the average stays visible with its own duration');
        const productivityPage = document.querySelector('.productivity-page');
        check(periodSelect.closest('.productivity-controls')?.previousElementSibling.matches('.page-heading'), 'period filter sits below page header');
        const controls = document.querySelector('.productivity-controls');
        check(controls.scrollWidth <= controls.clientWidth + 1, 'compact filter fits viewport');
        if (innerWidth >= 1100) {
          const tableTop = document.querySelector('[aria-label="Rata-rata per asal loading"]').getBoundingClientRect().top;
          check(tableTop > document.querySelector('#productivity-loading .productivity-hauling-kpis').getBoundingClientRect().bottom, 'comparison table follows summary metrics');
        }
        const frontBody = document.querySelector('[aria-label="Rata-rata per asal loading"] tbody');
        const extraRows = Array.from({ length: 30 }, () => frontBody.lastElementChild.cloneNode(true));
        extraRows.forEach(row => frontBody.append(row));
        check(getComputedStyle(productivityPage).overflowY === 'auto', 'productivity page owns vertical scrolling');
        check(getComputedStyle(frontBody.closest('.table-scroll')).overscrollBehaviorY === 'auto', 'table allows vertical scroll chaining to page');
        const workspaceBounds = document.querySelector('#workspace').getBoundingClientRect();
        const scrollBounds = productivityPage.getBoundingClientRect();
        check(Math.abs(scrollBounds.left - workspaceBounds.left) <= 1 && Math.abs(scrollBounds.right - workspaceBounds.right) <= 1, 'scroll area includes workspace side gutters');
        extraRows.at(-1).scrollIntoView({ block: 'end' });
        const pageBounds = productivityPage.getBoundingClientRect();
        const lastBounds = extraRows.at(-1).getBoundingClientRect();
        check(productivityPage.scrollTop > 0 && lastBounds.bottom <= pageBounds.bottom + 1 && lastBounds.top >= pageBounds.top, 'last asal loading fully reachable without clipping');
        extraRows.forEach(row => row.remove()); productivityPage.scrollTop = 0;
        document.querySelector('[aria-label="Lihat FinalLoading STOCKPILE FIXTURE"]').click(); await tick(); await tick(); await tick();
        const records = document.querySelector('[aria-labelledby="loading-records-title"]');
        check(records.open && records.matches(':modal') && records.textContent.includes('FINAL-77'), 'clicking sample count opens final loading modal');
        check(['Muat Terima', 'Kosong Terima'].every(text => !records.querySelector('thead').textContent.includes(text)), 'loading detail modal omits Terima columns');
        check(records.querySelector('tbody tr').cells.length === records.querySelectorAll('thead th').length, 'loading detail header and row columns align');
        check(['No. truck', 'Company', 'Asal loading', 'Tujuan', 'Kosong Kirim', 'Muat Kirim', 'Loading time', 'TR-12', 'COMPANY FIXTURE', 'ORIGIN FIXTURE', 'DESTINATION FIXTURE', '60 menit'].every(text => records.textContent.includes(text)) && !records.textContent.includes('Hauling time'), 'loading modal shows truck, company, origin, destination, Kirim weighings and only loading duration');
        check(!records.querySelector('summary') && !records.textContent.includes('Kolom lainnya') && !records.textContent.includes('IsValid'), 'final loading removes raw column details');
        const routes = [...records.querySelectorAll('.anomaly-route-actions button')];
        check(routes.some(node => node.textContent === 'Analisa transaksi') === permissions.includes('transactions.view'), 'final loading analysis permission');
        check(routes.some(node => node.textContent === 'Timeline truck') === permissions.includes('timeline.view'), 'final loading timeline permission');
        records.querySelector('.panel-heading button').click(); await tick();
        check(!document.querySelector('[aria-labelledby="loading-records-title"]'), 'final loading modal closes');
        for (const [status, label] of [['arrived', 'sampai'], ['pending', 'belum sampai']]) {
          document.querySelector('[aria-label="Lihat STOCKPILE FIXTURE ' + label + '"]').click();
          await tick(); await tick(); await tick();
          const statusDialog = document.querySelector('[aria-labelledby="loading-records-title"]');
          const statusQuery = new URL(calls.at(-1), location.origin).searchParams;
          check(statusQuery.get('locationId') === '6' && statusQuery.get('arrivalStatus') === status && !statusQuery.has('destination'), 'arrival click preserves local scope without stale destination');
          check(statusDialog.open && statusDialog.textContent.includes('Status: SK ' + label) && statusDialog.textContent.includes('FINAL-77'), 'arrival modal shows selected status and records');
          statusDialog.querySelector('.panel-heading button').click(); await tick();
        }
        check(!document.querySelector('.productivity-kpis [aria-label^="Lihat SK &gt; avg loading time"]'), 'slow counts shown per front only');
        check(document.querySelector('[aria-label="Lihat SK &gt; avg loading time PIT FIXTURE"]').disabled, 'front with no slow SK disables drilldown');
        document.querySelector('[aria-label="Lihat SK &gt; avg loading time STOCKPILE FIXTURE"]').click(); await tick(); await tick(); await tick();
        const slowRecords = document.querySelector('[aria-labelledby="slow-records-title"]');
        check(slowRecords.open && slowRecords.matches(':modal') && slowRecords.textContent.includes('SLOW-77') && slowRecords.textContent.includes('120 menit'), 'slow SK count opens above-average drilldown');
        check(![...slowRecords.querySelectorAll('thead th')].some(th => th.textContent.includes('Rata-rata')) && slowRecords.querySelector('.helper').textContent.includes('Rata-rata asal loading: 120 menit'), 'single loading average shown above table without repeated column');
        check(![...slowRecords.querySelectorAll('thead th')].some(th => th.textContent.includes('Rata-rata')), 'loading average column removed');
        check(!slowRecords.querySelector('thead').textContent.includes('Hauling time'), 'loading modal omits hauling duration column');
        check(['No. truck', 'Company', 'Asal loading', 'Tujuan', 'Kosong Kirim', 'Muat Kirim', 'Loading time', 'TR-12', 'COMPANY FIXTURE', 'ORIGIN FIXTURE', 'DESTINATION FIXTURE', '130 menit'].every(text => slowRecords.textContent.includes(text)) && !slowRecords.querySelector('thead').textContent.includes('Hauling time'), 'slow modal shows truck, company, origin, destination, Kirim weighings and only loading duration');
        check(['Muat Terima', 'Kosong Terima'].every(text => !slowRecords.querySelector('thead').textContent.includes(text)), 'loading slow modal omits Terima columns');
        check(slowRecords.querySelector('tbody tr').cells.length === slowRecords.querySelectorAll('thead th').length, 'loading slow header and row columns align');
        check(!slowRecords.querySelector('summary') && !slowRecords.textContent.includes('Kolom lainnya') && !slowRecords.textContent.includes('IsValid'), 'slow drilldown removes raw column details');
        const slowRoutes = [...slowRecords.querySelectorAll('.anomaly-route-actions button')];
        check(slowRoutes.some(node => node.textContent === 'Analisa transaksi') === permissions.includes('transactions.view'), 'slow drilldown analysis permission');
        check(slowRoutes.some(node => node.textContent === 'Timeline truck') === permissions.includes('timeline.view'), 'slow drilldown timeline permission');
        slowRecords.querySelector('.panel-heading button').click(); await tick();
        check(!document.querySelector('[aria-labelledby="slow-records-title"]'), 'slow drilldown modal closes');
        periodSelect.value = 'shift1'; periodSelect.dispatchEvent(new Event('change', { bubbles: true })); await tick(); layout();
        check(calls.at(-1) === '/productivity/loading-cycle?period=shift1', 'period change requests shift one');
        periodSelect.value = 'shift2'; periodSelect.dispatchEvent(new Event('change', { bubbles: true })); await tick(); await tick(); layout();
        check(calls.at(-1) === '/productivity/loading-cycle?period=shift2', 'period change requests shift two');
        const beforeCustom = calls.length;
        periodSelect.value = 'custom'; periodSelect.dispatchEvent(new Event('change', { bubbles: true })); await tick();
        check(!controls.querySelector('[type="checkbox"]'), 'custom range needs no oversized checkbox');
        const rangeFields = [...controls.querySelectorAll('input[type="datetime-local"]')];
        check(rangeFields.length === 2 && rangeFields[0].closest('label').textContent === 'Mulai' && rangeFields[1].closest('label').textContent === 'Selesai', 'custom range has distinct date labels');
        check(calls.length === beforeCustom && !document.querySelector('.productivity-page [role="alert"]'), 'custom range waits for submit without premature errors');
        check(controls.scrollWidth <= controls.clientWidth + 1 && rangeFields.every(field => field.getBoundingClientRect().right <= innerWidth), 'custom range fits desktop and mobile');
        check(rangeFields.every(field => Math.round(field.getBoundingClientRect().height) === 38), 'date controls share compact height');
        periodSelect.value = 'shift2'; periodSelect.dispatchEvent(new Event('change', { bubbles: true })); await tick(); await tick();
        productivityResponse = 'error';
        cycleForm.requestSubmit(); await tick();
        check(!document.querySelector('[aria-label="Hasil loading time"]') && document.querySelector('.productivity-page [role="alert"]'), 'failed calculation clears old results');
        check([...document.querySelector('[aria-label="Company truck"]').options].map(option => option.textContent).join('|') === 'Semua company|PT TRUCK A|PT TRUCK B', 'company names remain available when summary fails');
        productivityResponse = 'success';
        cycleForm.requestSubmit(); await tick();
        check(document.querySelector('[aria-label="Hasil loading time"]'), 'manual retry restores results');
        await open('Anomali transaksi');
        check(!document.querySelector('#hauling-productivity-title'), 'productivity page leaves view on navigation');
        const beforeReopen = calls.length;
        await open('Durasi Angkut');
        check(calls.slice(beforeReopen).length === 2 && calls.slice(beforeReopen).includes('/productivity/companies') && calls.slice(beforeReopen).includes('/productivity/loading-cycle?period=day'), 'reopening productivity reloads companies and shift');
        await open('Anomali transaksi');
      }
      if (permissions.includes('biostar.import')) {
        check(visible(document.querySelector('.biostar-import-page')), 'unified BioStar permission opens importer');
        check(calls.includes('/biostar/imports'), 'unified permission loads import jobs');
      }
      if (!permissions.length || permissions.includes('biostar.import.view')) {
        check(!visible(nav), 'empty navigation hidden');
        check(document.querySelector('[role="status"]').textContent.includes('Belum ada izin'), 'no-permissions fallback');
        check(calls.length === 1 && calls[0] === '/auth/me', 'no unauthorized reads');
      }
      if (permissions.includes('equipment.view')) {
        await open('Equipment checks');
        const table = document.querySelector('.registry table');
        check([...table.querySelectorAll('th')].filter(visible).length === (permissions.includes('equipment.ping') ? 4 : 3), 'equipment action column');
        check(visible(table.querySelector('.pc-select')), 'PC read selection retained');
      }
      if (permissions.includes('coal.view')) {
        await open('Coal calory');
        const table = document.querySelector('.coal-calory-panel table');
        check([...table.querySelectorAll('th')].filter(visible).length === (permissions.includes('coal.delete') ? 6 : 5), 'coal action column');
        check(table.textContent.includes('SEAM FIXTURE'), 'coal read data retained');
      }
      if (permissions.includes('monitoring.view')) {
        await open('Anomali transaksi');
        const route = document.querySelector('.anomaly-open');
        check(visible(route) === permissions.includes('transactions.view'), 'monitoring route permission');
        if (visible(route)) { route.click(); await tick(); layout(); document.querySelector('.anomaly-route-modal .panel-heading button').click(); }
      }
      if (permissions.includes('transactions.view')) {
        await open('Analisa transaksi');
        const input = document.querySelector('#coal-delivery-number');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'FIXTURE');
        input.dispatchEvent(new Event('input', { bubbles: true })); await tick();
        input.closest('form').requestSubmit(); await tick(); layout();
        check(document.querySelector('.transaction-timeline'), 'timeline read data retained');
        const trips = document.querySelectorAll('[aria-label="Ritase Kirim / Terima"] > .truck-trip');
        check(trips.length === 3 && [...trips].every(trip => trip.querySelectorAll('.transaction-card').length === 1), 'same SK without reference stays in separate groups, including deleted receipt');
        const receipt = [...document.querySelectorAll('.transaction-card')].find(card => card.querySelector('h3').textContent.trim() === 'Terima');
        const detail = receipt.querySelector('.column-details > button');
        const titleBounds = receipt.querySelector('.transaction-title').getBoundingClientRect();
        check(Math.abs(detail.getBoundingClientRect().top - titleBounds.top) < 2, 'read-only detail icon shares title row');
        if (innerWidth >= 1000) {
          const badges = receipt.querySelectorAll('.transaction-badges .status');
          check(Math.abs(badges[0].getBoundingClientRect().top - badges[1].getBoundingClientRect().top) < 1, 'read-only dispatcher badge stays beside SK');
          check(receipt.getBoundingClientRect().height < 105, 'read-only card has no empty detail row');
        }
        detail.click(); await tick();
        const detailDialog = receipt.querySelector('.column-details dialog');
        check(detailDialog.open && detailDialog.matches(':modal'), 'read-only detail opens modal');
        detailDialog.querySelector('button').click(); await tick();
        check(!detailDialog.open && document.activeElement === detail, 'read-only modal closes and restores focus');
        check(!visible(document.querySelector('[aria-label="Aksi Terima 2"]')), 'copy-only cannot open empty Terima menu');
        check(!visible(document.querySelector('[aria-label="Aksi Terima 3"]')), 'deleted row has no dead dropdown');
        check(visible(document.querySelector('[aria-label="Aksi Kirim 1"]')), 'null stockpile Kirim menu available with transactions.view');
        let menu = null;
        for (let attempt = 0; attempt < 10 && !menu; attempt++) {
          // Re-query every attempt: fetch terakhir bisa mengganti node tombol setelah tick selesai.
          const live = document.querySelector('[aria-label="Aksi Kirim 1"]');
          if (!live) { await tick(); continue; }
          if (live.getAttribute('aria-expanded') !== 'true') live.click();
          for (let wait = 0; wait < 5 && !menu; wait++) { await tick(); menu = document.querySelector('.card-actions-options'); }
        }
        if (menu) {
          check([...menu.querySelectorAll('button')].filter(visible).length === (permissions.includes('transactions.copy_loading') ? 2 : 1), 'only available actions visible');
          check([...menu.querySelectorAll('button')].some(node => visible(node) && node.textContent === 'Get LoadingLocation'), 'null stockpile action needs no feature permission, even with existing location ID');
          const rect = menu.getBoundingClientRect();
          check(rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, 'menu not clipped');
          document.querySelector('[aria-label="Aksi Kirim 1"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await tick();
        }
        check(menu, 'Kirim action menu opens');
        for (const [label, row] of [['undefined', {}], ['filled', { strStockPileName: 'Existing stockpile' }], ['zero', { strStockPileName: 0 }], ['blank', { strStockPileName: '' }], ['deleted', { strStockPileName: null, dtDeletedAt: '2026-10-02T08:00:00' }], ['nonKirim', { strStockPileName: null, Transaksi: 'Terima' }]]) {
          loadingLocationRow = row;
          input.closest('form').requestSubmit(); await tick(); layout();
          const action = document.querySelector('[aria-label="Aksi ' + (row.Transaksi || 'Kirim') + ' 1"]');
          if (!permissions.includes('transactions.copy_loading')) check(!visible(action), label + ' has no LoadingLocation-only action menu');
          if (visible(action) && !action.disabled) {
            action.click(); await tick();
            check(![...document.querySelectorAll('.card-actions-options button')].some(node => visible(node) && node.textContent === 'Get LoadingLocation'), label + ' excludes Get LoadingLocation');
            action.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); await tick();
          }
        }
        check(!calls.some(path => path.startsWith('/transactions/loading-location')), 'visibility checks never request preview or write');
      }
      document.body.dataset.testResult = 'passed';
    } catch (error) { document.body.dataset.testResult = 'failed: ' + error.message; } });
  `;
  const server = createServer(async (request, response) => {
    if (request.url === '/app.js' || request.url === '/app.css') {
      response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : 'text/css');
      response.end(await readFile(join(__dirname, '../public', request.url.slice(1))));
    } else {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      response.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script>' + script + '</script><script src="/app.js"></script>');
    }
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const output = await new Promise((resolve, reject) => {
      const child = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--no-proxy-server', '--window-size=' + size, '--virtual-time-budget=20000', '--dump-dom', '--user-data-dir=' + profile, 'http://127.0.0.1:' + server.address().port], { timeout: 20000 });
      let text = '';
      child.stdout.on('data', data => { text += data; });
      child.on('error', reject);
      child.on('close', code => code === 0 ? resolve(text) : reject(Error('Browser exited: ' + code)));
    });
    assert.match(output, /data-test-result="passed"/, output.match(/data-test-result="[^"]*"/)?.[0] || 'Browser test did not finish');
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

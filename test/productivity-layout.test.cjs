const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile, mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const browser = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
for (const width of [1440, 1024, 768, 390]) for (const theme of ['light', 'dark']) test(`productivity redesign ${width}px ${theme}: summaries, filters, sorting, states and layout`, { skip: !browser, timeout: 30000 }, async () => {
  const profile = await mkdtemp(join(process.env.TEMP ? join(process.env.TEMP, 'opencode') : process.cwd(), 'productivity-layout-'));
  const script = `
    sessionStorage.setItem('token', 'fixture-only');
    document.documentElement.dataset.theme = ${JSON.stringify(theme)};
    const calls = [], unexpected = [];
    let mode = 'success', release;
    const fixture = {
      start: '2026-11-06T06:00:00.000Z', end: '2026-11-07T06:00:00.000Z', asOf: '2026-11-07T01:00:00.123Z',
      period: 'day', locationId: null, companyId: null, totalCount: 19, validCount: 19, slowCount: 6, averageMinutes: 1110 / 19,
      rows: [
        { LocationID: 11, strLocationName: 'ALPHA PIT', totalCount: 9, validCount: 9, averageMinutes: 30, slowCount: 2, arrivedCount: 6, pendingCount: 3, totalTonnes: 270.25, tonnageCount: 9, truckRunning: 3, equipmentIds: [101, 102, 103], destinations: [
          { name: 'PORT EAST', transactionCount: 8, averageHaulingMinutes: 40, haulingCount: 6, slowCount: 2, arrivedCount: 6, pendingCount: 2, truckRunning: 3, equipmentIds: [101, 102, 103] },
          { name: null, transactionCount: 1, averageHaulingMinutes: null, haulingCount: 0, slowCount: 0, arrivedCount: 0, pendingCount: 1, truckRunning: 1, equipmentIds: [101] }
        ] },
        { LocationID: 12, strLocationName: 'BETA STOCKPILE', totalCount: 4, validCount: 4, averageMinutes: 120, slowCount: 1, arrivedCount: 2, pendingCount: 2, totalTonnes: 120.5, tonnageCount: 4, truckRunning: 2, equipmentIds: [201, 202], destinations: [
          { name: 'PORT WEST', transactionCount: 4, averageHaulingMinutes: 150, haulingCount: 2, slowCount: 1, arrivedCount: 2, pendingCount: 2, truckRunning: 2, equipmentIds: [201, 202] }
        ] },
        { LocationID: 13, strLocationName: 'ZULU MINE', totalCount: 6, validCount: 6, averageMinutes: 60, slowCount: 3, arrivedCount: 3, pendingCount: 3, totalTonnes: 180, tonnageCount: 6, truckRunning: 4, equipmentIds: [301, 302, 303, 304], destinations: [
          { name: 'CRUSHER', transactionCount: 6, averageHaulingMinutes: 70, haulingCount: 3, slowCount: 1, arrivedCount: 3, pendingCount: 3, truckRunning: 4, equipmentIds: [301, 302, 303, 304] }
        ] }
      ]
    };
    window.fetch = async (path, options = {}) => {
      if (options.method && options.method !== 'GET') { unexpected.push(path); throw Error('Unexpected write: ' + path); }
      calls.push(path);
      if (path === '/auth/me') return { ok: true, json: async () => ({ username: 'fixture', permissions: ['monitoring.view'] }) };
      if (path.startsWith('/anomalies?')) return { ok: true, json: async () => ({ anomalies: [] }) };
      if (path === '/productivity/companies') return { ok: true, json: async () => [{ CompanyID: 7, companyName: 'PT FIXTURE' }] };
      if (!path.startsWith('/productivity/loading-cycle?')) { unexpected.push(path); throw Error('Unexpected request: ' + path); }
      if (mode === 'loading') await new Promise(resolve => release = resolve);
      if (mode === 'error') return { ok: false, status: 503, json: async () => ({ message: 'Database tidak tersedia' }) };
      const data = structuredClone(fixture);
      if (mode === 'empty') Object.assign(data, { totalCount: 0, validCount: 0, slowCount: 0, averageMinutes: null, rows: [] });
      if (mode === 'null') {
        Object.assign(data, { validCount: 0, slowCount: 0, averageMinutes: null });
        for (const row of data.rows) {
          Object.assign(row, { validCount: 0, slowCount: 0, averageMinutes: null });
          for (const destination of row.destinations) Object.assign(destination, { haulingCount: 0, slowCount: 0, averageHaulingMinutes: null });
        }
      }
      return { ok: true, json: async () => data };
    };
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const tick = () => new Promise(resolve => setTimeout(resolve, 70));
    const waitFor = async (predicate, message) => { for (let i = 0; i < 100; i++) { if (predicate()) return; await tick(); } throw Error(message); };
    const set = (node, value) => { Object.getOwnPropertyDescriptor(node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true })); };
    window.runChecks = async () => {
      await waitFor(() => document.querySelector('.sidebar nav'), 'sidebar mounted');
      const menu = [...document.querySelectorAll('.sidebar nav button')].find(node => node.textContent === 'Durasi Angkut');
      check(menu, 'Durasi Angkut sidebar entry');
      for (const toggle of document.querySelectorAll('.sidebar-group-toggle')) if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      await tick(); menu.click();
      await waitFor(() => document.querySelector('#productivity-loading tbody'), 'initial loading results mounted');
      document.documentElement.dataset.theme = ${JSON.stringify(theme)}; await tick();
      check(innerWidth === ${width} && document.documentElement.clientWidth === ${width}, 'true viewport width, not mobile scaled layout');
      const page = document.querySelector('.productivity-page');
      const reference = document.createElement('main');
      reference.innerHTML = '<section class="equipment-page"><header class="page-heading"><h1>Menu standar</h1></header><section class="panel"><header class="panel-heading">Panel</header></section></section>';
      reference.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
      document.querySelector('.workspace').append(reference);
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) check(getComputedStyle(page)['padding' + side] === getComputedStyle(reference)['padding' + side], 'page padding matches standard menu: ' + side);
      check(getComputedStyle(page).gap === getComputedStyle(reference.firstElementChild).gap, 'page gap matches standard menu');
      check(getComputedStyle(page.querySelector('h1')).fontSize === getComputedStyle(reference.querySelector('h1')).fontSize, 'heading size matches standard menu');
      check(getComputedStyle(page.querySelector('.productivity-table-panel > .panel-heading')).padding === getComputedStyle(reference.querySelector('.panel-heading')).padding, 'panel padding matches standard menu');
      check(getComputedStyle(page.parentElement).padding === '0px', 'no doubled page padding');
      reference.remove();
      const panel = () => page.querySelector('.productivity-results > section[id]:not([hidden])');
      const rows = () => [...panel().querySelectorAll('tbody tr')];
      const kpis = () => [...panel().querySelectorAll('.productivity-hauling-kpis > div')];
      const metrics = () => kpis().map(node => node.querySelector('dd').textContent.trim());
      const search = () => panel().querySelector('input[type="search"]');
      const sort = () => panel().querySelector('[aria-label="Urutan tabel durasi"]');
      const summaries = () => panel().querySelector('dl').textContent + panel().querySelector('.productivity-insights').textContent;
      const tab = async name => { [...page.querySelectorAll('.productivity-tabs button')].find(node => node.textContent === name).click(); await tick(); };
      const form = page.querySelector('.productivity-controls');
      const submit = async () => { form.requestSubmit(); await tick(); };
      const cycleCalls = () => calls.filter(path => path.startsWith('/productivity/loading-cycle?'));
      const order = () => rows().map(row => row.querySelector('.productivity-front-name')?.textContent || row.cells[0].textContent).join('|');
      const layout = label => {
        check(document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight, label + ': workspace contains scrolling');
        check(page.scrollWidth <= page.clientWidth + 1, label + ': no page horizontal overflow');
        check(form.scrollWidth <= form.clientWidth + 1, label + ': controls fit page');
        const fields = [...form.querySelectorAll('.productivity-period select')].map(node => node.getBoundingClientRect());
        const action = form.querySelector('button.primary').getBoundingClientRect();
        if (innerWidth > 700) {
          check(Math.abs(fields[0].width - fields[1].width) < 1, label + ': equal filter widths');
          if (!form.querySelector('.productivity-range')) check(Math.abs(fields[0].bottom - action.bottom) < 1 && Math.abs(fields[1].bottom - action.bottom) < 1, label + ': button aligned with filters');
        } else check(action.top >= fields[1].bottom, label + ': mobile button follows filters');
        const windowInfo = form.querySelector('.productivity-window');
        if (windowInfo) check(windowInfo.getBoundingClientRect().top >= action.bottom, label + ': period information below controls');
        if (!panel()) return;
        check(kpis().length === 4 && kpis().every(node => node.getBoundingClientRect().width > 0), label + ': four visible KPI groups');
        const scroll = panel().querySelector('.table-scroll');
        if (scroll) check(scroll.scrollHeight <= scroll.clientHeight + 1, label + ': table has no nested vertical scroll');
        const table = panel().querySelector('.productivity-table-panel').getBoundingClientRect();
        const side = panel().querySelector('.productivity-insights').getBoundingClientRect();
        if (innerWidth === 1440) check(side.left >= table.right && Math.abs(side.top - table.top) < 2, label + ': insights beside desktop table');
        else check(side.top >= table.bottom && Math.abs(side.left - table.left) < 2, label + ': insights beneath mobile table');
      };
      check(calls.includes('/productivity/companies') && cycleCalls().length === 1 && cycleCalls()[0] === '/productivity/loading-cycle?period=day', 'companies and one initial calculation');
      check(menu.getAttribute('aria-current') === 'page', 'sidebar current page');
      check(metrics().join('|') === '58,42 menit|19 SK|3 lokasi|6 SK', 'four loading summary values');
      const rootStyle = getComputedStyle(document.documentElement), pageStyle = getComputedStyle(page);
      for (const token of ['--accent', '--accent-solid', '--accent-solid-text', '--background', '--surface', '--text', '--muted', '--border', '--danger', '--warning']) {
        check(rootStyle.getPropertyValue(token).trim() && pageStyle.getPropertyValue(token).trim() === rootStyle.getPropertyValue(token).trim(), 'inherits shared brand token ' + token);
      }
      const primary = document.createElement('button'); primary.className = 'primary'; document.querySelector('main').append(primary);
      for (const property of ['backgroundColor', 'color']) check(getComputedStyle(form.querySelector('.primary'))[property] === getComputedStyle(primary)[property], 'shared primary ' + property);
      primary.remove(); layout('loading');
      const beforeLocal = calls.length;
      check(order() === 'BETA STOCKPILE|ZULU MINE|ALPHA PIT', 'loading duration sort descending');
      set(sort(), 'count'); await tick(); check(order() === 'ALPHA PIT|ZULU MINE|BETA STOCKPILE', 'loading count sort descending');
      set(sort(), 'name'); await tick(); check(order() === 'ALPHA PIT|BETA STOCKPILE|ZULU MINE', 'loading name sort ascending');
      const loadingSummary = summaries();
      set(search(), '  alpha  '); await tick();
      check(rows().length === 1 && order() === 'ALPHA PIT' && summaries() === loadingSummary, 'trimmed case-insensitive loading search changes table only');
      set(search(), 'missing'); await tick();
      check(rows().length === 0 && panel().querySelector('.empty').textContent.includes('Tidak ada data yang cocok') && summaries() === loadingSummary, 'no search matches preserves summaries');
      panel().querySelector('.empty button').click(); await tick(); check(rows().length === 3, 'clear search restores table');
      panel().querySelector('.productivity-ranking button').click(); await tick();
      check(rows().length === 1 && order() === 'BETA STOCKPILE' && summaries() === loadingSummary, 'loading rank filters table without changing insight');
      await tab('Hauling');
      check(!search().value && rows().length === 4 && page.querySelector('#productivity-loading').hidden, 'Hauling switch clears loading search');
      check(metrics().join('|') === '68,18 menit|19 SK|4 rute|4 SK', 'hauling average weighted by 11 samples, not mean of route averages');
      check(panel().querySelector('.productivity-coverage-legend').textContent === '11 terhitung8 lainnya', 'hauling sample coverage');
      layout('hauling');
      set(sort(), 'duration'); await tick();
      check(order() === 'BETA STOCKPILE|ZULU MINE|ALPHA PIT|ALPHA PIT' && rows().at(-1).cells[5].textContent === '—', 'hauling duration sort puts null average last');
      set(sort(), 'count'); await tick(); check(rows().map(row => row.cells[2].textContent).join('|') === '8|6|4|1', 'hauling count sort descending');
      set(sort(), 'name'); await tick();
      check(order() === 'ALPHA PIT|ALPHA PIT|BETA STOCKPILE|ZULU MINE' && rows()[0].cells[1].textContent === 'Belum diisi', 'hauling name sort includes destination tie break');
      const haulingSummary = summaries();
      set(search(), '  port east  '); await tick();
      check(rows().length === 1 && rows()[0].cells[1].textContent === 'PORT EAST' && summaries() === haulingSummary, 'destination search changes table only');
      panel().querySelector('.productivity-ranking button').click(); await tick();
      check(rows().length === 1 && rows()[0].cells[1].textContent === 'PORT WEST' && summaries() === haulingSummary, 'hauling rank filters exact origin and destination');
      await tab('Loading'); check(!search().value && rows().length === 3, 'Loading switch clears hauling search');
      check(calls.length === beforeLocal, 'search, sorting, ranks and tabs remain local');
      // Exercise long tables without adding API fixtures: page owns vertical scroll, table only horizontal.
      const body = panel().querySelector('tbody');
      const extra = Array.from({ length: 25 }, () => body.lastElementChild.cloneNode(true)); extra.forEach(row => body.append(row));
      layout('long loading table'); extra.at(-1).scrollIntoView({ block: 'end' }); await tick();
      check(page.scrollTop > 0 && extra.at(-1).getBoundingClientRect().bottom <= page.getBoundingClientRect().bottom + 1, 'last table row reachable through page scroll');
      extra.forEach(row => row.remove()); page.scrollTop = 0;
      mode = 'loading'; const beforePending = cycleCalls().length; form.requestSubmit(); form.requestSubmit(); await tick();
      check(page.querySelector('.anomaly-skeleton[aria-busy="true"]') && !panel() && form.querySelector('.primary').disabled, 'loading hides stale summaries and disables submit');
      check(cycleCalls().length === beforePending + 1, 'pending calculation prevents duplicate submit'); layout('loading state');
      mode = 'success'; release(); await waitFor(() => panel(), 'pending result released');
      mode = 'error'; await submit();
      check(page.querySelector('[role="alert"]').textContent.includes('Database tidak tersedia') && !panel(), 'error hides stale results'); layout('error state');
      mode = 'success'; await submit(); check(rows().length === 3, 'manual retry restores results');
      mode = 'null'; await submit();
      for (const view of ['Loading', 'Hauling']) {
        await tab(view);
        check(metrics()[0] === '—' && rows().every(row => row.querySelector('.productivity-duration').textContent === '—'), view + ': null averages never render zero or NaN');
        check(!panel().querySelector('.productivity-ranking button') && panel().querySelector('.productivity-insights').textContent.includes('Belum ada durasi terhitung.'), view + ': null durations excluded from ranking');
        layout(view + ' null');
      }
      mode = 'empty'; await submit();
      for (const view of ['Loading', 'Hauling']) {
        await tab(view);
        check(!rows().length && metrics()[0] === '—' && metrics()[1] === '0 SK' && panel().querySelector('[role="status"]').textContent.includes('Tidak ada SK Kirim'), view + ': empty result state');
        check([...panel().querySelectorAll('.productivity-hauling-kpis button')].every(button => button.disabled), view + ': empty summary actions disabled');
        layout(view + ' empty');
      }
      mode = 'success'; await tab('Loading'); await submit();
      const beforeRange = cycleCalls().length;
      const period = form.querySelector('[aria-label="Periode produktivitas"]');
      set(period, 'custom'); await tick();
      const fields = [...form.querySelectorAll('input[type="datetime-local"]')];
      check(fields.length === 2 && !panel() && cycleCalls().length === beforeRange && !page.querySelector('[role="alert"]'), 'custom range waits for explicit submit');
      await submit(); check(fields.every(field => field.validity.valueMissing) && cycleCalls().length === beforeRange, 'native required validation blocks missing dates');
      set(fields[0], '2026-11-07T06:00'); set(fields[1], '2026-11-06T06:00'); await tick(); await submit();
      check(page.querySelector('[role="alert"]').textContent.includes('Waktu selesai harus setelah waktu mulai.') && cycleCalls().length === beforeRange, 'reversed custom range rejected before API');
      set(fields[1], '2026-11-07T06:00'); await tick(); await submit();
      check(page.querySelector('[role="alert"]').textContent.includes('Waktu selesai harus setelah waktu mulai.') && cycleCalls().length === beforeRange, 'equal custom range rejected before API');
      layout('custom range');
      set(fields[1], '2026-11-08T06:00'); await tick(); await submit();
      const rangeQuery = new URL(cycleCalls().at(-1), location.origin).searchParams;
      check(cycleCalls().length === beforeRange + 1 && rangeQuery.get('start') === new Date(fields[0].value).toISOString() && rangeQuery.get('end') === new Date(fields[1].value).toISOString(), 'valid custom range sends exact ISO bounds');
      set(period, 'day'); await tick();
      check(unexpected.length === 0, 'no unexpected API reads or writes');
      window.prepareScreenshot = async view => { await tab(view); set(sort(), 'duration'); set(search(), ''); page.scrollTop = 0; await tick(); layout(view + ' screenshot'); return 'ready'; };
      return 'passed';
    };
  `;
  const server = createServer(async (request, response) => {
    try {
      response.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (['/app.js', '/app.css'].includes(request.url)) {
        response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : 'text/css');
        response.end(await readFile(join(__dirname, '../public', request.url.slice(1))));
      } else response.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script>' + script + '</script><script src="/app.js"></script>');
    } catch (error) { response.statusCode = 500; response.end(error.message); }
  });
  let child, ws;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    child = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank']);
    const address = await new Promise((resolve, reject) => { let text = ''; child.stderr.on('data', data => { text += data; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) resolve(match[1]); }); child.on('error', reject); });
    ws = new WebSocket(address); await once(ws, 'open');
    let id = 0; const pending = new Map();
    ws.addEventListener('message', event => { const message = JSON.parse(event.data); if (message.id) { const task = pending.get(message.id); pending.delete(message.id); message.error ? task.reject(Error(message.error.message)) : task.resolve(message.result); } });
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => { const n = ++id; pending.set(n, { resolve, reject }); ws.send(JSON.stringify({ id: n, method, params, sessionId })); });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const call = (method, params) => send(method, params, sessionId);
    await call('Emulation.setDeviceMetricsOverride', { width, height: 1000, deviceScaleFactor: 1, mobile: width === 390 });
    await call('Page.navigate', { url: 'http://127.0.0.1:' + server.address().port });
    for (let i = 0; i < 100; i++) { const result = await call('Runtime.evaluate', { expression: 'typeof window.runChecks' }); if (result.result.value === 'function') break; await new Promise(resolve => setTimeout(resolve, 30)); }
    const result = await call('Runtime.evaluate', { expression: 'window.runChecks().catch(error => error.stack)', awaitPromise: true, returnByValue: true });
    assert.equal(result.result.value, 'passed');
    if (process.env.PRODUCTIVITY_SCREENSHOT_DIR) {
      await mkdir(process.env.PRODUCTIVITY_SCREENSHOT_DIR, { recursive: true });
      for (const view of ['Loading', 'Hauling']) {
        const prepared = await call('Runtime.evaluate', { expression: 'window.prepareScreenshot(' + JSON.stringify(view) + ').catch(error => error.stack)', awaitPromise: true, returnByValue: true });
        assert.equal(prepared.result.value, 'ready');
        const { data } = await call('Page.captureScreenshot', { format: 'png' });
        await writeFile(join(process.env.PRODUCTIVITY_SCREENSHOT_DIR, 'productivity-' + view.toLowerCase() + '-' + width + '-' + theme + '.png'), Buffer.from(data, 'base64'));
      }
    }
  } finally {
    ws?.close();
    if (child && child.exitCode === null) { const exited = once(child, 'exit'); child.kill(); await exited; }
    await new Promise(resolve => server.close(resolve));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

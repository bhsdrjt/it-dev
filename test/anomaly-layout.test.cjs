const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const browser = process.env.CHROME_PATH || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
for (const width of [1440, 1024, 768, 390]) test(`anomaly redesign ${width}px: filters, pages, export, states and theme`, { skip: !browser, timeout: 30000 }, async () => {
  const profile = await mkdtemp(join(process.env.TEMP ? join(process.env.TEMP, 'opencode') : process.cwd(), 'anomaly-layout-'));
  const script = `
    sessionStorage.setItem('token', 'fixture-only');
    let fail = false, hold = false, release;
    const calls = [];
    const fixture = Array.from({length: 13}, (_, i) => ({code: i === 12 ? 'UNPAIRED' : 'LOCATION', severity: i === 12 ? 'critical' : 'warning', category: i === 12 ? 'pairing' : 'location', title: i === 12 ? 'Kirim tanpa pasangan 7 hari' : 'LoadingLocation Kirim kosong', detail: i === 0 ? '=FORMULA' : 'Detail lengkap temuan untuk pemeriksaan operator.', cdn: 'SK-' + i, truck: 'TR-' + i, equipmentId: i + 1, loadingId: i + 100, dumpingId: null, eventAt: new Date(Date.now() - i * 3600000).toISOString().slice(0, 19)}));
    window.fetch = async (path, options = {}) => {
      if (options.method && options.method !== 'GET') throw Error('Unexpected write');
      if (path === '/auth/me') return {ok:true, json:async()=>({username:'fixture', permissions:['monitoring.view']})};
      if (!path.startsWith('/anomalies?')) throw Error('Unexpected request: ' + path);
      calls.push(path);
      if (hold) { hold = false; await new Promise(resolve => release = resolve); }
      if (fail) return {ok:false, status:503, json:async()=>({message:'Database tidak tersedia'})};
      const q = new URL(path, location.origin).searchParams;
      return {ok:true, json:async()=>({anomalies:fixture.filter(r => (!q.get('truck') || r.truck === q.get('truck')) && (!q.get('cdn') || r.cdn === q.get('cdn')) && (!q.get('severity') || r.severity === q.get('severity')) && (!q.get('category') || r.category === q.get('category')))})};
    };
    const check = (ok, message) => {if (!ok) throw Error(message);};
    const tick = () => new Promise(resolve => setTimeout(resolve, 60));
    const set = (node, value) => {Object.getOwnPropertyDescriptor(node instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype, 'value').set.call(node, value); node.dispatchEvent(new Event(node instanceof HTMLSelectElement ? 'change' : 'input', {bubbles:true}));};
    window.runChecks = async () => {
      for(let i=0;i<100&&!document.querySelector('.anomaly-table');i++) await tick();
      const page = document.querySelector('.anomaly-page'), rows = () => page.querySelectorAll('tbody tr');
      const reference = document.createElement('main');
      reference.innerHTML = '<section class="equipment-page"><header class="page-heading"><h1>Menu standar</h1></header><section class="panel"><header class="panel-heading">Panel</header></section></section>';
      reference.style.cssText = 'position:absolute;visibility:hidden;pointer-events:none';
      document.querySelector('.workspace').append(reference);
      for (const side of ['Top', 'Right', 'Bottom', 'Left']) check(getComputedStyle(page)['padding' + side] === getComputedStyle(reference)['padding' + side], 'page padding matches standard menu: ' + side);
      check(getComputedStyle(page).gap === getComputedStyle(reference.firstElementChild).gap, 'page gap matches standard menu');
      check(getComputedStyle(page.querySelector('h1')).fontSize === getComputedStyle(reference.querySelector('h1')).fontSize, 'heading size matches standard menu');
      check(getComputedStyle(page.querySelector('.anomaly-table-panel > .panel-heading')).padding === getComputedStyle(reference.querySelector('.panel-heading')).padding, 'panel padding matches standard menu');
      check(getComputedStyle(page.closest('main')).padding === '0px', 'no doubled page padding');
      reference.remove();
      const reset = async () => {page.querySelector('.anomaly-reset').click(); await tick();};
      check(rows().length === 6 && rows()[0].classList.contains('anomaly-row-critical'), 'six rows with critical first');
      check(page.querySelector('.anomaly-kpi.total dd').textContent === '13', 'summary counts all pages');
      check(page.querySelector('.anomaly-kpis').nextElementSibling.matches('.anomaly-filters'), 'metrics precede filters');
      check(!page.querySelector('.anomaly-open:not([hidden])'), 'monitor-only user has no navigation actions');
      page.querySelector('[aria-label="Halaman berikutnya"]').click(); await tick();
      check(rows().length === 6 && page.querySelector('.panel-footer').textContent.includes('7–12 dari 13'), 'second page');
      page.querySelector('[aria-label="Halaman berikutnya"]').click(); await tick();
      check(rows().length === 1 && page.querySelector('[aria-label="Halaman berikutnya"]').disabled, 'last page');
      let csv;
      const NativeBlob = window.Blob;
      window.Blob = function(parts, options) {csv = parts.join(''); return new NativeBlob(parts, options);};
      URL.createObjectURL = () => 'blob:fixture'; URL.revokeObjectURL = () => {}; HTMLAnchorElement.prototype.click = () => {};
      page.querySelector('.anomaly-export').click();
      check(csv.split(String.fromCharCode(13,10)).length === 14, 'export includes all pages');
      check(csv.includes(String.fromCharCode(34,39) + '=FORMULA'), 'export guards formula injection');
      set(page.querySelector('.anomaly-order select'), 'latest'); await tick();
      check(rows()[0].textContent.includes('SK-0') && page.querySelector('.panel-footer').textContent.includes('1–6'), 'latest sort resets page');
      page.querySelector('.anomaly-critical-shortcut').click(); await tick();
      check(rows().length === 1 && rows()[0].textContent.includes('SK-12'), 'critical shortcut filters through API');
      await reset();
      page.querySelector('.anomaly-truck-row').click(); await tick();
      check(rows().length === 1 && new URL(calls.at(-1), location.origin).searchParams.get('truck') === 'TR-12', 'truck ranking filters API');
      await reset();
      set(page.querySelectorAll('.anomaly-filters input')[1], 'absent'); await tick();
      check(page.querySelector('.anomaly-empty') && page.querySelector('.anomaly-export').disabled && page.querySelector('.anomaly-kpi.total dd').textContent === '0', 'empty state and export guard');
      await reset();
      for (const [label, range] of [['24 jam', '24h'], ['Bulan berjalan', 'month']]) {
        [...page.querySelectorAll('.anomaly-range button')].find(b => b.textContent === label).click(); await tick();
        const q = new URL(calls.at(-1), location.origin).searchParams;
        const start = Date.parse(q.get('start').replace(' ', 'T') + 'Z'), end = Date.parse(q.get('end').replace(' ', 'T') + 'Z');
        check(page.querySelectorAll('.anomaly-bar-day').length === Math.floor(end / 86400000) - Math.floor(start / 86400000) + 1, 'chart covers entire ' + range + ' query');
      }
      hold = true; page.querySelector('[aria-label="Refresh"]').click(); await tick();
      check(page.querySelector('.anomaly-skeleton') && page.querySelector('.anomaly-export').disabled, 'loading state hides stale data');
      release(); await tick();
      fail = true; page.querySelector('[aria-label="Refresh"]').click(); await tick();
      check(page.querySelector('[role="alert"]').textContent.includes('Database tidak tersedia') && !page.querySelector('.anomaly-table') && page.querySelector('.anomaly-export').disabled, 'failure hides stale findings');
      fail = false; page.querySelector('[role="alert"] button').click(); await tick(); await reset();
      for (const theme of ['light', 'dark']) {
        document.documentElement.dataset.theme = theme; await tick();
        const rootStyle = getComputedStyle(document.documentElement), pageStyle = getComputedStyle(page);
        for (const token of ['--accent', '--background', '--surface', '--text', '--border', '--danger', '--warning']) check(pageStyle.getPropertyValue(token).trim() === rootStyle.getPropertyValue(token).trim(), 'dashboard inherits brand token ' + token + ' in ' + theme);
        const primary = document.createElement('button'); primary.className = 'primary'; document.querySelector('main').append(primary);
        check(getComputedStyle(page.querySelector('.anomaly-export')).backgroundColor === getComputedStyle(primary).backgroundColor, 'export matches shared primary color in ' + theme);
        primary.remove();
        check(document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight, 'workspace contains scroll');
        check(page.scrollWidth <= page.clientWidth + 1, 'dashboard fits width in ' + theme);
        check(page.querySelector('.table-scroll').scrollHeight <= page.querySelector('.table-scroll').clientHeight + 1, 'table has no nested vertical scroll');
        const table = page.querySelector('.anomaly-table-panel').getBoundingClientRect(), side = page.querySelector('.anomaly-side').getBoundingClientRect();
        if (innerWidth === 1440) check(side.left >= table.right && Math.abs(side.top - table.top) < 2, 'insights beside table');
        else check(side.top >= table.bottom, 'smaller screens stack insights');
        if (innerWidth <= 700) check(getComputedStyle(page.querySelector('.anomaly-mobile-meta')).display !== 'none', 'mobile keeps truck/time');
      }
      document.documentElement.dataset.theme = 'light';
      await new Promise(resolve => setTimeout(resolve, 200));
      return 'passed';
    };
  `;
  const server = createServer(async (request, response) => {
    response.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (['/app.js', '/app.css'].includes(request.url)) {
      response.setHeader('Content-Type', request.url.endsWith('.js') ? 'text/javascript' : 'text/css');
      response.end(await readFile(join(__dirname, '../public', request.url.slice(1))));
    } else response.end('<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/app.css"><div id="root"></div><script>' + script + '</script><script src="/app.js"></script>');
  });
  let child, ws;
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    child = spawn(browser, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank']);
    const address = await new Promise((resolve, reject) => {let text = ''; child.stderr.on('data', data => {text += data; const match = text.match(/DevTools listening on (ws:\/\/\S+)/); if (match) resolve(match[1]);}); child.on('error', reject);});
    ws = new WebSocket(address); await once(ws, 'open');
    let id = 0; const pending = new Map();
    ws.addEventListener('message', event => {const m = JSON.parse(event.data); if (m.id) {const p = pending.get(m.id); pending.delete(m.id); m.error ? p.reject(Error(m.error.message)) : p.resolve(m.result);}});
    const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {const n = ++id; pending.set(n, {resolve, reject}); ws.send(JSON.stringify({id:n, method, params, sessionId}));});
    const { targetId } = await send('Target.createTarget', {url:'about:blank'});
    const { sessionId } = await send('Target.attachToTarget', {targetId, flatten:true});
    const call = (method, params) => send(method, params, sessionId);
    await call('Emulation.setDeviceMetricsOverride', {width, height:1000, deviceScaleFactor:1, mobile:width === 390});
    await call('Page.navigate', {url:'http://127.0.0.1:' + server.address().port});
    for (let i = 0; i < 100; i++) {const r = await call('Runtime.evaluate', {expression:'typeof window.runChecks'}); if (r.result.value === 'function') break; await new Promise(resolve => setTimeout(resolve, 30));}
    const result = await call('Runtime.evaluate', {expression:'window.runChecks().catch(error => error.stack)', awaitPromise:true, returnByValue:true});
    assert.equal(result.result.value, 'passed');
    if (process.env.ANOMALY_SCREENSHOT_DIR) {
      const { writeFile } = require('node:fs/promises');
      const { data } = await call('Page.captureScreenshot', {format:'png'});
      await writeFile(join(process.env.ANOMALY_SCREENSHOT_DIR, `anomaly-${width}.png`), Buffer.from(data, 'base64'));
    }
  } finally {
    ws?.close();
    if (child && child.exitCode === null) {const exited = once(child, 'exit'); child.kill(); await exited;}
    await new Promise(resolve => server.close(resolve));
    await rm(profile, {recursive:true, force:true, maxRetries:5, retryDelay:200});
  }
});

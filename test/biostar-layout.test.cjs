const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { readFile, mkdtemp, rm } = require('node:fs/promises');
const { existsSync } = require('node:fs');
const { join } = require('node:path');
const { spawn } = require('node:child_process');

const browser = process.env.CHROME_PATH || ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
for (const size of ['1920,1080', '1280,720', '390,844']) test(`BioStar layout and modal ${size}`, { skip: !browser, timeout: 30000 }, async () => {
  const profile = await mkdtemp(join(process.env.TEMP ? join(process.env.TEMP, 'opencode') : process.cwd(), 'biostar-layout-'));
  const script = `
    sessionStorage.setItem('token', 'fixture-only');
    const job = { id: 'fixture', packageId: 'biostar-review-20261103T081043Z-7ccb662c8ec647a497fbd11ebc8cd8d2', target: '192.0.2.1', status: 'READY', revision: 1, createdAt: '2026-11-03T11:13:37.563Z', summary: { userCount: 4, fingerprintCount: 4, cardCount: 4, relationCount: 4, usersWithoutCredential: 1 }, preview: { revision: 1, changedCount: 0, unchangedCount: 2, mergeCount: 1, credentialCount: { fingerprint: 2, card: 2, relation: 2 }, users: [
      { sourceUsrUid: '1006', sourceUsrId: '4', name: 'Operator fixture', targetUsrId: '4', status: 'Tetap', reason: 'Dihapus: 1 fingerprint, 1 CSN sudah ada di tujuan', fingerprintCount: 1, csnCount: 1 },
      { sourceUsrUid: '1007', sourceUsrId: '5', name: 'Existing fixture', targetUsrId: '55', targetName: 'Existing fixtur', targetUsrUid: 507, status: 'Digabung', reason: 'Fingerprint dan CSN baru pada slot kosong', fingerprintCount: 1, csnCount: 1 },
      { sourceUsrUid: '1008', sourceUsrId: '6', name: 'Removed fixture', targetUsrId: '', status: 'Dilewati', reason: 'Fingerprint duplikat milik tujuan; CSN konflik dengan pemilik lain. Tidak ada credential tersisa.', fingerprintCount: 0, csnCount: 0 },
      { sourceUsrUid: '1009', sourceUsrId: '7', name: 'Credentialless fixture', targetUsrId: '7', status: 'Tetap', reason: null, fingerprintCount: 0, csnCount: 0 }
    ] } };
    const mergeOnly = structuredClone(job);
    mergeOnly.id = 'merge-only'; mergeOnly.preview.changedCount = 0; mergeOnly.preview.unchangedCount = 0;
    mergeOnly.preview.users = [structuredClone(job.preview.users[1])];
    mergeOnly.preview.users[0].csnCount = 0;
    mergeOnly.preview.users[0].reason = 'Hanya fingerprint baru pada slot kosong';
    mergeOnly.preview.credentialCount = { fingerprint: 1, card: 0, relation: 0 };
    const blockedJob = structuredClone(job);
    blockedJob.id = 'blocked';
    blockedJob.preview.users[0].status = 'Diblokir';
    blockedJob.preview.users[0].reason = 'Mapping tujuan berubah; preview perlu diperbarui';
    const legacyJob = structuredClone(job);
    legacyJob.id = 'legacy'; delete legacyJob.preview.mergeCount;
    legacyJob.preview.users = [structuredClone(job.preview.users[0])]; legacyJob.preview.unchangedCount = 1;
    legacyJob.preview.credentialCount = { fingerprint: 1, card: 1, relation: 1 };
    const skippedJob = structuredClone(mergeOnly);
    skippedJob.id = 'skipped-targets';
    const skipReasons = ['Nama tujuan ambigu', 'User tujuan tidak ACTIVE', 'Tujuan tidak aman', 'Beberapa user paket menuju satu user tujuan', 'Beberapa user paket menuju satu user tujuan'];
    skippedJob.preview.users.push(...skipReasons.map((reason, index) => ({ sourceUsrUid: String(2000 + index), sourceUsrId: String(2000 + index), name: 'Skipped fixture ' + index, targetUsrId: '', status: 'Dilewati', reason, fingerprintCount: 0, csnCount: 0 })));
    const allSkipped = structuredClone(job);
    allSkipped.id = 'all-skipped'; allSkipped.preview.unchangedCount = 0; allSkipped.preview.mergeCount = 0;
    allSkipped.preview.users = [structuredClone(job.preview.users[2])];
    allSkipped.preview.credentialCount = { fingerprint: 0, card: 0, relation: 0 };
    const conflictJob = structuredClone(legacyJob);
    conflictJob.id = 'new-recipient-conflict';
    conflictJob.preview.users[0].fingerprintConflicts = [{ slot: 0, owners: [602, null] }];
    job.preview.users[1].fingerprintConflicts = [{ slot: 3, owners: [701] }];
    const fixtureJobs = [job, mergeOnly, blockedJob, legacyJob, skippedJob, allSkipped, conflictJob];
    let detailRequests = 0;
    let listRequests = 0;
    const confirmations = [];
    window.fetch = async (path, options = {}) => {
      if (options.method === 'POST' && path.endsWith('/confirm')) {
        confirmations.push(JSON.parse(options.body));
        return { ok: true, json: async () => structuredClone(fixtureJobs.find(j => path === '/biostar/imports/' + j.id + '/confirm')) };
      }
      if (options.method && options.method !== 'GET') throw Error('Fixture forbids writes');
      let data;
      if (path === '/auth/me') data = { username: 'fixture', permissions: ['biostar.import'] };
      else if (path === '/biostar/imports') { listRequests++; data = structuredClone(fixtureJobs); }
      else if (path.endsWith('/detail')) { detailRequests++; data = { fingerprints: [{ sourceUsrUid: '1006', fngpIdx: 0 }], cards: [{ sourceCrdUid: '15', crdCsn: 'fixture-card' }], relations: [{ sourceUsrUid: '1006', sourceCrdUid: '15' }] }; }
      else throw Error('Unexpected fixture request: ' + path);
      return { ok: true, json: async () => data };
    };
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const tick = () => new Promise(resolve => setTimeout(resolve, 200));
    window.addEventListener('load', async () => { try {
      await tick();
      const page = document.querySelector('.biostar-import-page');
      check(page, 'BioStar page mounted');
      const historyTrigger = page.querySelector('[aria-haspopup="dialog"]');
      check(historyTrigger.textContent === '' && historyTrigger.querySelector('svg') && historyTrigger.getAttribute('aria-label') === 'Riwayat pekerjaan' && historyTrigger.title === 'Riwayat pekerjaan', 'history icon keeps tooltip and accessible name');
      const history = page.querySelector('.biostar-history');
      check(!history.open, 'history hidden by default');
      historyTrigger.focus(); historyTrigger.click(); await tick();
      check(history.matches(':modal'), 'history uses native modal');
      const historyRect = history.getBoundingClientRect();
      check(historyRect.left >= 0 && historyRect.right <= innerWidth, 'history fits viewport');
      history.querySelector('.panel-heading button').click(); await tick();
      check(!history.open && document.activeElement === historyTrigger, 'history close restores focus');
      historyTrigger.click(); await tick();
      [...history.querySelectorAll('button')].find(b => b.textContent === 'Pilih').click();
      await tick();
      check(!history.open, 'select job closes history');
      check(page.textContent.includes('1 user dilewati') && page.textContent.includes('1 digabung') && page.textContent.includes('Profil tujuan tidak berubah'), 'preview explains merge count and unchanged profile');
      const previewPanel = [...page.querySelectorAll('.biostar-card')].find(card => card.querySelector('h2').textContent === 'Preview user');
      const remainingCopy = 'Credential tersisa untuk diimpor: 2 fingerprint, 2 kartu CSN, 2 relasi.';
      check(previewPanel.textContent.includes(remainingCopy), 'preview shows remaining totals, not package totals');
      check(previewPanel.textContent.includes('sama persis setelah normalisasi'), 'preview explains exact normalized name match');
      check(previewPanel.textContent.includes('Penerima: USRID 55') && previewPanel.textContent.includes('Slot 3: pemilik di database: UID 701') && previewPanel.textContent.includes('identitas menjadi ambigu'), 'preview identifies affected recipient, slot, owner and identity risk');
      const previewTable = previewPanel.querySelector('table');
      check(previewTable.querySelector('thead').textContent.includes('Fingerprint tersisa') && previewTable.querySelector('thead').textContent.includes('CSN tersisa'), 'per-user counts labeled remaining');
      const rows = [...previewTable.querySelectorAll('tbody tr')];
      const columns = row => [...row.cells].map(cell => cell.textContent);
      check(columns(rows[0]).slice(6).join('|') === 'Dihapus: 1 fingerprint, 1 CSN sudah ada di tujuan|1|1', 'partial removal reason and remaining counts displayed');
      check(columns(rows[1]).slice(1, 6).join('|') === '5|Existing fixture|55|Existing fixtur|Digabung' && columns(rows[1]).slice(-2).join('|') === '1|1', 'merge shows distinct source and target names and both remaining credentials');
      check(columns(rows[2]).slice(5).join('|') === 'Dilewati|Fingerprint duplikat milik tujuan; CSN konflik dengan pemilik lain. Tidak ada credential tersisa.|0|0', 'ownership outcomes visible for skipped user');
      check(columns(rows[3]).slice(4).join('|') === '—|Tetap|—|0|0', 'absent target name not replaced with source; originally credentialless user retained');
      check([...previewTable.querySelectorAll('tbody tr')].map(row => row.cells[0].querySelector('input')?.checked).join(',') === 'true,true,false,true', 'only processable users preselected; skipped user cannot be reselected');
      for (const theme of ['light', 'dark']) {
        document.documentElement.dataset.theme = theme;
        await tick();
        check(document.documentElement.scrollWidth <= innerWidth, 'no viewport horizontal overflow');
        check(document.documentElement.scrollHeight <= innerHeight, 'page scroll contained in workspace');
        check(page.scrollWidth <= page.clientWidth + 1, 'no page horizontal overflow');
        const cards = [...page.querySelectorAll('.biostar-card')].filter(el => !el.hidden);
        check(Math.abs(page.querySelector('.page-heading').getBoundingClientRect().left - cards[0].getBoundingClientRect().left) <= 1, 'heading aligned with panels');
        for (let i = 1; i < cards.length; i++) check(cards[i].getBoundingClientRect().top - cards[i-1].getBoundingClientRect().bottom >= 12, 'panels have spacing');
        for (const item of page.querySelectorAll('.biostar-meta > div')) check(item.children[1].getBoundingClientRect().top >= item.children[0].getBoundingClientRect().bottom + 4, 'metadata labels separated from values');
        const stats = [...page.querySelector('.biostar-summary').children];
        check(cards.every(card => !/^[0-9]+[.]/.test(card.querySelector('h2').textContent)), 'section titles have no decorative numbering');
        check(getComputedStyle(page.querySelector('.biostar-summary')).display === 'flex', 'summary uses compact wrapping metadata');
        for (const stat of stats) {
          check(stat.getBoundingClientRect().right <= page.getBoundingClientRect().right, 'summary fits panel');
          check(getComputedStyle(stat).backgroundColor === 'rgba(0, 0, 0, 0)', 'summary has no separate tinted cards');
        }
        const trigger = [...page.querySelectorAll('button')].find(b => b.textContent === 'Setujui ID, mapping, dan penggabungan');
        check(trigger, 'single approval action');
        trigger.focus(); trigger.click(); await tick();
        const dialog = page.querySelector('.biostar-confirm');
        check(dialog.matches(':modal'), 'dialog uses native modal top layer');
        check(dialog.textContent.includes(remainingCopy), 'confirmation shows remaining credential totals');
        check(dialog.textContent.includes('3 user diproses, 1 dilewati') && dialog.textContent.includes('1 digabung'), 'confirmation includes merges in total');
        const mapping = dialog.querySelector('li');
        check(mapping.textContent.includes('Sumber: USRID 5, nama Existing fixture') && mapping.textContent.includes('Tujuan: USRID 55, nama Existing fixtur, UID 507'), 'confirmation displays source and target identity mapping');
        const checkbox = dialog.querySelector('input[type="checkbox"]');
        const submit = dialog.querySelector('[type="submit"]');
        check(checkbox.required && !checkbox.checked && submit.disabled, 'merge consent required and reset whenever opened');
        check(checkbox.labels[0].textContent.includes('orang yang sama') && dialog.textContent.includes('bukan bukti identitas'), 'identity warning and accessible consent label');
        check(mapping.textContent.includes('1 fingerprint, 1 kartu CSN'), 'confirmation identifies credentials to add to each target');
        dialog.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await tick();
        check(confirmations.length === 0, 'submit handler also refuses unchecked merge');
        checkbox.click(); await tick();
        const conflictBox = dialog.querySelectorAll('input[type="checkbox"]')[1];
        check(checkbox.checked && conflictBox.required && !conflictBox.checked && submit.disabled, 'merge consent does not approve conflicts; separate consent resets on reopen');
        dialog.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); await tick();
        check(confirmations.length === 0, 'submit handler also refuses unapproved conflicts');
        conflictBox.click(); await tick();
        check(!submit.disabled && conflictBox.checkValidity(), 'both explicit consents enable submit');
        const rect = dialog.getBoundingClientRect();
        check(rect.left >= 0 && rect.right <= innerWidth && rect.top >= 0 && rect.bottom <= innerHeight, 'dialog fits viewport');
        check(Math.abs(rect.top + rect.height / 2 - innerHeight / 2) <= 2, 'dialog centered vertically');
        check(dialog.contains(document.activeElement), 'focus inside modal');
        check(dialog.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + 24)), 'table cannot cover dialog');
        check(dialog.scrollWidth <= dialog.clientWidth + 1, 'long package ID wraps inside modal');
        dialog.dispatchEvent(new Event('cancel', { cancelable: true })); await tick();
        check(!page.querySelector('.biostar-confirm'), 'cancel closes modal');
        check(document.activeElement === trigger, 'focus returns to trigger');
      }
      const toggle = page.querySelector('[aria-controls="biostar-detail"]');
      toggle.focus(); toggle.click(); await tick();
      const detailModal = document.querySelector('#biostar-detail');
      check(detailModal.matches(':modal') && toggle.getAttribute('aria-haspopup') === 'dialog', 'package detail opens native modal');
      const detailRect = detailModal.getBoundingClientRect();
      check(detailRect.left >= 0 && detailRect.right <= innerWidth && detailRect.top >= 0 && detailRect.bottom <= innerHeight, 'detail modal fits viewport');
      check(detailModal.contains(document.activeElement), 'detail focus stays inside modal');
      const previousListRequests = listRequests;
      const detailTable = document.querySelector('#biostar-detail table');
      check(detailTable.querySelector('th').textContent === 'Nama pemilik', 'fingerprint owner heading');
      check(detailTable.querySelector('tbody td').textContent === 'Operator fixture', 'fingerprint owner matched by source UID');
      const detailTables = document.querySelectorAll('#biostar-detail table');
      check(detailTables.length === 2, 'only fingerprint and card tables displayed');
      check(detailTables[1].querySelector('th').textContent === 'Nama pemilik', 'card owner heading');
      check(detailTables[1].querySelector('tbody td').textContent === 'Operator fixture', 'card owner resolved through user-card relation');
      await new Promise(resolve => setTimeout(resolve, 3200));
      check(listRequests > previousListRequests, 'job polling continues');
      check(detailRequests === 1, 'unchanged job must not reload detail on polling');
      check(document.querySelector('#biostar-detail table') === detailTable, 'detail stays mounted during polling');
      check(!document.querySelector('#biostar-detail').textContent.includes('Memuat detail'), 'no repeated loading message');
      detailModal.querySelector('[aria-label="Tutup detail paket"]').click(); await tick();
      check(!document.querySelector('#biostar-detail') && document.activeElement === toggle, 'closing detail restores trigger focus');
      toggle.click(); await tick();
      document.querySelector('#biostar-detail').dispatchEvent(new Event('cancel', { cancelable: true })); await tick();
      check(!document.querySelector('#biostar-detail'), 'Escape dismisses detail modal');
      const selectFixture = async index => {
        historyTrigger.click(); await tick();
        [...history.querySelectorAll('tbody tr')][index].querySelector('button').click(); await tick();
      };
      const approval = () => [...page.querySelectorAll('button')].find(b => b.textContent === 'Setujui ID, mapping, dan penggabungan');
      await selectFixture(1);
      check(!approval().disabled && !page.textContent.includes('Tidak ada user atau credential baru'), 'merge-only preview can be approved');
      approval().click(); await tick();
      let confirmation = page.querySelector('.biostar-confirm');
      check(confirmation.querySelector('li').textContent.includes('1 fingerprint, 0 kartu CSN') && confirmation.querySelector('[type="submit"]').disabled && !confirmation.querySelector('input[type="checkbox"]').checked, 'fingerprint-only merge requires fresh identity confirmation');
      confirmation.querySelector('input[type="checkbox"]').click(); await tick();
      confirmation.querySelector('[type="submit"]').click(); await tick();
      check(confirmations.length === 1 && confirmations[0].revision === 1 && confirmations[0].confirmMerge === true && confirmations[0].excluded.length === 0, 'POST includes revision and explicit merge consent');
      await selectFixture(0);
      const mergeBox = () => page.querySelectorAll('.biostar-card table tbody tr input[type="checkbox"]')[1];
      mergeBox().click(); await tick();
      check(page.querySelectorAll('.biostar-card table tbody tr')[1].textContent.includes('Dikecualikan'), 'unchecked user marked excluded');
      approval().click(); await tick();
      confirmation = page.querySelector('.biostar-confirm');
      check(confirmation && !confirmation.querySelector('h3') && !confirmation.querySelector('input[type="checkbox"]') && confirmation.textContent.includes('1 dikecualikan operator'), 'unchecked user stays excluded after opening confirmation; its merge and conflict consents disappear');
      confirmation.querySelector('.panel-heading button').click(); await tick();
      mergeBox().click(); await tick();
      await selectFixture(2);
      check(approval().disabled && page.textContent.includes('Seluruh impor tidak dapat disetujui') && page.textContent.includes('Mapping tujuan berubah; preview perlu diperbarui'), 'one blocked user disables whole confirmation despite importable users');
      approval().disabled = false;
      approval().click(); await tick();
      check(!page.querySelector('.biostar-confirm') && confirmations.length === 1, 'blocked preview cannot open confirmation even if button enabled');
      await selectFixture(3);
      check(!approval().disabled && page.textContent.includes('0 digabung') && !page.textContent.includes('NaN'), 'missing mergeCount defaults to zero');
      approval().click(); await tick();
      confirmation = page.querySelector('.biostar-confirm');
      check(!confirmation.querySelector('input[type="checkbox"]') && !confirmation.querySelector('[type="submit"]').disabled && confirmation.textContent.includes('1 user diproses'), 'no merge needs no identity consent');
      confirmation.querySelector('[type="submit"]').click(); await tick();
      check(confirmations.length === 2 && confirmations[1].confirmMerge === false, 'non-merge POST clears earlier merge consent');
      await selectFixture(4);
      const skippedRows = [...page.querySelector('.biostar-card table').querySelectorAll('tbody tr')];
      check(skippedRows.slice(1).every(row => row.cells[5].textContent === 'Dilewati' && row.cells[7].textContent === '0' && row.cells[8].textContent === '0'), 'unsafe, inactive, ambiguous and competing targets skip whole users');
      check(!approval().disabled && page.textContent.includes('5 user dilewati'), 'skipped targets do not block safe fingerprint merge');
      approval().click(); await tick();
      confirmation = page.querySelector('.biostar-confirm');
      check(confirmation.textContent.includes('1 user diproses, 5 dilewati') && confirmation.querySelectorAll('li').length === 1, 'only safe target included in identity confirmation');
      confirmation.querySelector('.panel-heading button').click(); await tick();
      await selectFixture(5);
      check(approval().disabled && page.textContent.includes('Tidak ada user atau credential baru untuk diimpor'), 'no remaining credentials leaves skipped user ineligible for approval');
      check(confirmations.every(body => !('confirmFingerprintConflicts' in body)), 'conflict-free POST omits conflict consent');
      await selectFixture(6);
      approval().click(); await tick();
      confirmation = page.querySelector('.biostar-confirm');
      const boxes = confirmation.querySelectorAll('input[type="checkbox"]');
      check(boxes.length === 1 && boxes[0].required && !boxes[0].checked && confirmation.querySelector('[type="submit"]').disabled, 'new recipient requires conflict consent without merge');
      check(confirmation.textContent.includes('Penerima: USRID 4') && confirmation.textContent.includes('Slot 0: pemilik di database: UID 602, tidak diketahui'), 'confirm shows new recipient, slot and each known or unknown owner');
      boxes[0].click(); await tick();
      confirmation.querySelector('[type="submit"]').click(); await tick();
      check(confirmations.length === 3 && confirmations[2].confirmFingerprintConflicts === true && confirmations[2].confirmMerge === false, 'new recipient POST carries separate conflict approval');
      document.documentElement.dataset.theme = 'light';
      page.scrollTop = 0;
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
      const args = ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--no-proxy-server', '--window-size=' + size, '--virtual-time-budget=20000', '--dump-dom', '--user-data-dir=' + profile];
      if (process.env.BIOSTAR_SCREENSHOT_DIR) args.push('--screenshot=' + join(process.env.BIOSTAR_SCREENSHOT_DIR, 'biostar-' + size.replace(',', '-') + '.png'));
      args.push('http://127.0.0.1:' + server.address().port);
      const child = spawn(browser, args, { timeout: 20000 });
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

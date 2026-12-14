const { test } = require('node:test');
const assert = require('node:assert/strict');
const { BiostarService, userCsv } = require('../dist/biostar');

function fakePool(handler) {
  const calls = [];
  const request = () => {
    const params = {};
    const req = {
      input(name, _type, value) { params[name] = value; return req; },
      async query(text) { calls.push({ text, params: { ...params } }); return handler(text, params); },
    };
    return req;
  };
  return { pool: { request }, calls };
}
const isStats = text => text.includes('totalUsers');
const row = { usrUid: 7, name: 'Budi', department: 'IT', createdAt: new Date('2026-01-02T03:04:05Z'), fingerprintCount: 2, csnCount: 1 };
const stats = { totalUsers: 120, totalDepartments: 4, totalCsn: 6, totalFinger: 60 };

test('credentialPage escapes LIKE wildcards, filters dates, aggregates, and paginates', async () => {
  const service = new BiostarService();
  const { pool, calls } = fakePool(text => isStats(text) ? { recordset: [stats] } : { recordset: [row] });
  service.biostarConnect = async () => pool;

  const result = await service.credentialPage({ department: 'IT', search: "50%_off[x]", createdFrom: '2026-01-01', createdTo: '2026-01-31', page: 2, pageSize: 25 });

  assert.deepEqual(result, {
    rows: [row], total: 120, page: 2, pageSize: 25,
    stats: { totalUsers: 120, totalDepartments: 4, totalCsn: 6, totalFinger: 60 },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].params.search, '%50\\%\\_off\\[x]%');
  assert.equal(calls[0].params.department, 'IT');
  assert.equal(calls[0].params.createdFrom, '2026-01-01');
  assert.equal(calls[0].params.createdTo, '2026-01-31');
  assert.match(calls[0].text, /u\.CREATEDT >= @createdFrom/);
  assert.match(calls[0].text, /u\.CREATEDT < DATEADD\(day, 1, @createdTo\)/);
  assert.equal(calls[1].params.offset, 25);
  assert.equal(calls[1].params.pageSize, 25);
});

test('credentialPage sorts whole dataset by count column in SQL', async () => {
  const service = new BiostarService();
  const { pool, calls } = fakePool(text => isStats(text) ? { recordset: [stats] } : { recordset: [row] });
  service.biostarConnect = async () => pool;

  await service.credentialPage({ page: 1, pageSize: 250, sort: 'fingerprint', direction: 'desc' });

  assert.match(calls[1].text, /ORDER BY c\.fingerprintCount DESC, c\.USRUID/);
  assert.match(calls[1].text, /OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY/);
});

test('credentialPage keeps cheap pagination for name sort', async () => {
  const service = new BiostarService();
  const { pool, calls } = fakePool(text => isStats(text) ? { recordset: [stats] } : { recordset: [row] });
  service.biostarConnect = async () => pool;

  await service.credentialPage({ page: 1, pageSize: 50, sort: 'createdAt', direction: 'asc' });

  assert.match(calls[1].text, /ORDER BY u\.CREATEDT ASC, u\.USRUID/);
});

test('credentialPage omits optional filters and maps nulls', async () => {
  const service = new BiostarService();
  const { pool, calls } = fakePool(text => isStats(text)
    ? { recordset: [{ totalUsers: 0, totalDepartments: 0, totalCsn: 0, totalFinger: 0 }] }
    : { recordset: [{ usrUid: 9, name: null, department: null, createdAt: null, fingerprintCount: 0, csnCount: 0 }] });
  service.biostarConnect = async () => pool;

  const result = await service.credentialPage({ page: 1, pageSize: 50 });

  assert.equal(calls[0].params.department, undefined);
  assert.equal(calls[0].params.search, undefined);
  assert.equal(calls[0].params.createdFrom, undefined);
  assert.doesNotMatch(calls[0].text, /@department|@search|@createdFrom|@createdTo/);
  assert.deepEqual(result.rows[0], { usrUid: 9, name: null, department: null, createdAt: null, fingerprintCount: 0, csnCount: 0 });
});

test('credentialExport caps rows and reports truncation', async () => {
  const service = new BiostarService();
  const { pool, calls } = fakePool(() => ({ recordset: [row] }));
  service.biostarConnect = async () => pool;

  const result = await service.credentialExport({ search: ' bu ', createdFrom: '2026-01-01' });

  assert.equal(result.truncated, false);
  assert.deepEqual(result.rows, [row]);
  assert.equal(calls[0].params.limit, 50001);
  assert.equal(calls[0].params.search, '% bu %');
  assert.equal(calls[0].params.createdFrom, '2026-01-01');
});

test('userCsv quotes separators and stamps UTC dates', () => {
  const csv = userCsv([
    { ...row, name: 'Budi, S.Kom', department: 'IT "Ops"' },
    { usrUid: 8, name: null, department: null, createdAt: null, fingerprintCount: 0, csnCount: 0 },
  ]);
  const [header, first, second] = csv.trimEnd().split('\r\n');
  assert.equal(header, 'Nama,Department,Created,Finger,CSN');
  assert.equal(first, '"Budi, S.Kom","IT ""Ops""",2026-01-02 03:04:05,2,1');
  assert.equal(second, ',,,0,0');
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
require('reflect-metadata');
const { DbService } = require('../dist/db');
const { ApiController } = require('../dist/api');
const sql = require('mssql');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

function procedureSql(name) {
  const batches = readFileSync(join(__dirname, '../sql/hauling-productivity.sql'), 'utf8').split(/^\s*GO\s*$/im);
  const matches = batches.filter(batch => batch.includes(`CREATE OR ALTER PROCEDURE ${name}`));
  assert.equal(matches.length, 1, `expected one batch for ${name}`);
  return matches[0];
}

function executedSql(name, expected) {
  assert.equal(name, `dbo.usp_HaulingProductivity${expected}`);
  return procedureSql(name);
}

function rejectQuery() {
  assert.fail('productivity reads must execute stored procedures, not query SQL');
}

function assertLoadingCycleSql(statement) {
  assert.match(statement, /SELECT @rangeStart AS start, @rangeEnd AS \[end\], @asOf AS asOf;/);
  assert.match(statement, /IF @start IS NOT NULL AND @end IS NOT NULL BEGIN/);
  assert.doesNotMatch(statement, /DATEPART\((?:MINUTE|SECOND|MILLISECOND), @(?:start|end)\)/);
  assert.match(statement, /@start IS NULL AND @end IS NOT NULL/);
  assert.match(statement, /DATEDIFF_BIG\(MILLISECOND, @start, @end\) > 604800000/);
  assert.match(statement, /INTO #base\s+FROM dbo\.tabCTFinalLoadingTonnage k/);
  assert.match(statement, /OPTION \(RECOMPILE\);\s+CREATE CLUSTERED INDEX IX_base_LocationID ON #base \(LocationID\);/);
  assert.equal((statement.match(/FROM dbo\.tabCTFinalLoadingTonnage/g) || []).length, 1);
  assert.match(statement, /ORDER BY a\.strLocationName, a\.LocationID;\s*END;\s*$/);
  const cte = statement.slice(statement.indexOf('WITH agg AS ('), statement.lastIndexOf(';', statement.lastIndexOf('END') - 1));
  assert.doesNotMatch(cte, /;/, 'CTEs and consuming SELECT must remain one statement');
  assert.match(cte, /\)\s*SELECT a\.LocationID,[\s\S]*FROM agg a LEFT JOIN slow s ON s\.LocationID = a\.LocationID/);
  assert.match(statement, /CASE WHEN k\.dtEmpty < k\.dtLoaded THEN DATEDIFF_BIG\(MILLISECOND, k\.dtEmpty, k\.dtLoaded\) \/ 60000\.0 END AS durationMinutes/);
  assert.doesNotMatch(statement, /(?:WHERE|AND) k\.dtEmpty/, 'invalid durations remain in totalCount');
  assert.match(cte, /COUNT\(\*\) AS totalCount,\s*COUNT\(durationMinutes\) AS validCount, AVG\(durationMinutes\) AS averageMinutes/);
  assert.match(cte, /FROM #base\s*WHERE \(@companyId IS NULL OR ContractorCompanyID = @companyId\)\s*GROUP BY LocationID, strLocationName/);
  assert.match(cte, /FROM #base b JOIN agg a ON a\.LocationID = b\.LocationID\s*WHERE \(@companyId IS NULL OR b\.ContractorCompanyID = @companyId\)\s*AND b\.durationMinutes > a\.averageMinutes\s*GROUP BY b\.LocationID/);
}

test('company dropdown reads active tabCompany names independently of summary', async () => {
  const rows = [{ CompanyID: 7, companyName: 'PT A' }];
  const db = new DbService();
  db.read = async action => action({ execute() { assert.fail('company lookup must use direct SQL'); }, async query(statement) {
    assert.match(statement, /SELECT CompanyID, strCompany AS companyName\s+FROM dbo\.tabCompany\s+WHERE dtDeletedAt IS NULL\s+ORDER BY strCompany, CompanyID;/);
    assert.doesNotMatch(statement, /tabCTFinalLoadingTonnage|#base/);
    return { recordset: rows };
  } });
  const api = new ApiController(null, null, db);
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.productivityCompanies), ['monitoring.view']);
  assert.deepEqual(await api.productivityCompanies(), rows);
});

test('stored procedures validate direct-call parameters and preserve read-only result contracts', () => {
  for (const suffix of ['Summary', 'LoadingRecords', 'SlowRecords', 'Locations']) {
    const statement = procedureSql(`dbo.usp_HaulingProductivity${suffix}`);
    assert.match(statement, /SET NOCOUNT ON;/);
    assert.doesNotMatch(statement, /\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|EXECUTE|EXEC)\b/i);
    if (suffix !== 'Locations') assert.match(statement, /IF @locationId <= 0/);
    if (suffix === 'Summary') {
      assert.match(statement, /IF @period IS NULL OR @period NOT IN \('day', 'shift1', 'shift2'\)/);
    } else if (suffix !== 'Locations') {
      assert.match(statement, /@offset IS NULL OR @offset < 0 OR @offset > 249975 OR @offset % 25 <> 0/);
      assert.match(statement, /IF @start IS NULL OR @end IS NULL OR @asOf IS NULL/);
      assert.match(statement, /@start >= @end OR DATEDIFF_BIG\(MILLISECOND, @start, @end\) > 604800000/);
      assert.doesNotMatch(statement, /DATEPART\(|DATEDIFF_BIG\(MILLISECOND, @start, @asOf\)/);
      assert.match(statement, /THROW 50001/);
    }
  }
});

test('location arrivals and stored net kilograms include every active loaded SK, not only valid cycles', async () => {
  const db = new DbService();
  const rows = [
    { LocationID: 5, totalCount: 3, validCount: 1, averageMinutes: 20, slowCount: 0, arrivedCount: 2, pendingCount: 1, totalTonnes: 60.125, tonnageCount: 2 },
    { LocationID: 6, totalCount: 1, validCount: 0, averageMinutes: null, slowCount: 0, arrivedCount: 0, pendingCount: 1, totalTonnes: null, tonnageCount: 0 }
  ];
  db.read = async action => action({ input() { return this; }, query: rejectQuery, async execute(name) {
    const statement = executedSql(name, 'Summary');
    assert.match(statement, /k\.CTFinalDumpingTonnageID, k\.FLfinalTonnage/);
    assert.match(statement, /COUNT\(CTFinalDumpingTonnageID\) AS arrivedCount/);
    assert.match(statement, /COUNT\(\*\) - COUNT\(CTFinalDumpingTonnageID\) AS pendingCount/);
    assert.match(statement, /SUM\(CAST\(FLfinalTonnage AS decimal\(28, 6\)\)\) \/ 1000\.0 AS totalTonnes/);
    assert.match(statement, /COUNT\(FLfinalTonnage\) AS tonnageCount/);
    assert.match(statement, /WHERE k\.dtDeletedAt IS NULL/);
    assert.match(statement, /k\.dtLoaded >= @rangeStart AND k\.dtLoaded < @rangeEnd AND k\.dtLoaded <= @asOf/);
    assert.doesNotMatch(statement, /AND k\.dtEmpty < k\.dtLoaded|flLoadedTonnage/);
    return { recordsets: [[{ start: new Date(), end: new Date(), asOf: new Date(), companiesJson: JSON.stringify([{ id: 7, name: 'PT A' }]) }], rows.map(row => ({ ...row, equipmentIdsJson: '[]', destinationsJson: JSON.stringify([{ name: null, transactionCount: row.totalCount, equipmentIds: [] }]) }))] };
  } });
  const result = await db.loadingCycle(null);
  assert.equal('companies' in result, false);
  assert.deepEqual(result.rows, rows.map(row => ({ ...row, equipmentIds: [], destinations: [{ name: null, transactionCount: row.totalCount, equipmentIds: [] }] })));
  for (const row of result.rows) assert.equal(row.arrivedCount + row.pendingCount, row.totalCount);
  assert.equal(result.totalCount, 4); assert.equal(result.validCount, 1);
  assert.equal(result.rows[0].totalTonnes, 60125 / 1000);
  assert.equal(result.rows[1].totalTonnes, null);
});

test('destinations group within each loading location and preserve missing names and counts', async () => {
  const db = new DbService();
  const destinations = [
    [{ name: 'PORT "A"', transactionCount: 2, averageHaulingMinutes: 42.5, haulingCount: 2, arrivedCount: 2, pendingCount: 0, slowCount: 1 }, { name: null, transactionCount: 1, averageHaulingMinutes: null, haulingCount: 0, arrivedCount: 0, pendingCount: 1, slowCount: 0 }],
    [{ name: 'PORT "A"', transactionCount: 1, averageHaulingMinutes: 90, haulingCount: 1, arrivedCount: 1, pendingCount: 0, slowCount: 0 }, { name: 'CRUSHER', transactionCount: 1, averageHaulingMinutes: null, haulingCount: 0, arrivedCount: 0, pendingCount: 1, slowCount: 0 }]
  ].map((items, index) => items.map((item, route) => ({ ...item, equipmentIds: route ? [] : [index + 1, 2147483647], truckRunning: route ? 0 : 2 })));
  db.read = async action => action({ input() { return this; }, query: rejectQuery, async execute(name) {
    const statement = executedSql(name, 'Summary');
    assertLoadingCycleSql(statement);
    assert.match(statement, /COUNT\(FLfinalTonnage\) AS tonnageCount,\s*COUNT\(DISTINCT EquipmentID\) AS truckRunning/);
    assert.match(statement, /a\.tonnageCount, a\.truckRunning/);
    assert.match(statement, /LEFT JOIN dbo\.tabCTFinalDumpingTonnage d ON d\.CTFinalDumpingTonnageID = k\.CTFinalDumpingTonnageID/);
    assert.match(statement, /CASE WHEN k\.CTFinalDumpingTonnageID IS NOT NULL THEN DATEDIFF_BIG\(MILLISECOND, k\.dtLoaded, d\.dtLoaded\) \/ 60000\.0 END AS haulingMinutes/);
    assert.match(statement, /NULLIF\(LTRIM\(RTRIM\(k\.strDumpingLocationName\)\), ''\) AS destinationName/);
    assert.doesNotMatch(statement, /companiesJson/);
    assert.match(statement, /FROM #base\s*WHERE \(@companyId IS NULL OR ContractorCompanyID = @companyId\)\s*GROUP BY LocationID, strLocationName/);
    assert.match(statement, /route AS \(\s*SELECT LocationID, destinationName, COUNT\(\*\) AS transactionCount,\s*AVG\(haulingMinutes\) AS averageHaulingMinutes, COUNT\(haulingMinutes\) AS haulingCount,\s*COUNT\(CTFinalDumpingTonnageID\) AS arrivedCount,\s*COUNT\(\*\) - COUNT\(CTFinalDumpingTonnageID\) AS pendingCount,\s*COUNT\(DISTINCT EquipmentID\) AS truckRunning\s*FROM #base\s*WHERE \(@companyId IS NULL OR ContractorCompanyID = @companyId\)\s*GROUP BY LocationID, destinationName\s*\)/);
    assert.match(statement, /slowRoute AS \(\s*SELECT b\.LocationID, b\.destinationName, COUNT\(\*\) AS slowCount\s*FROM #base b JOIN route r ON r\.LocationID = b\.LocationID AND ISNULL\(r\.destinationName, ''\) = ISNULL\(b\.destinationName, ''\)\s*WHERE \(@companyId IS NULL OR b\.ContractorCompanyID = @companyId\)\s*AND b\.haulingMinutes > r\.averageHaulingMinutes\s*GROUP BY b\.LocationID, b\.destinationName\s*\)/);
    assert.match(statement, /SELECT r\.destinationName AS name, r\.transactionCount, r\.averageHaulingMinutes, r\.haulingCount,\s*r\.arrivedCount, r\.pendingCount, ISNULL\(sr\.slowCount, 0\) AS slowCount, r\.truckRunning,[\s\S]*?AS equipmentIds\s*FROM route r LEFT JOIN slowRoute sr ON sr\.LocationID = r\.LocationID AND ISNULL\(sr\.destinationName, ''\) = ISNULL\(r\.destinationName, ''\)\s*WHERE r\.LocationID = a\.LocationID\s*ORDER BY r\.transactionCount DESC, r\.destinationName\s*FOR JSON PATH, INCLUDE_NULL_VALUES/);
    // Mocked SQL result: verify grouping SQL above, response decoding below.
    return { recordsets: [[{ start: new Date(), end: new Date(), asOf: new Date(), companiesJson: JSON.stringify([{ id: 1, name: 'PT A' }, { id: 2, name: 'PT B' }]) }], destinations.map((items, index) => ({
      LocationID: index + 5, totalCount: index === 0 ? 3 : 2, validCount: 0, slowCount: 0, averageMinutes: null,
      equipmentIdsJson: JSON.stringify([index + 1, 2147483647]), destinationsJson: JSON.stringify(items)
    }))] };
  } });
  const result = await db.loadingCycle(null);
  assert.equal('companies' in result, false);
  assert.deepEqual(result.rows.map(row => row.destinations), destinations);
  assert.deepEqual(result.rows.map(row => row.equipmentIds), [[1, 2147483647], [2, 2147483647]]);
  for (const row of result.rows) {
    assert.ok(!('equipmentIdsJson' in row));
    assert.ok(row.equipmentIds.every(Number.isSafeInteger));
    assert.equal(row.destinations.reduce((sum, item) => sum + item.transactionCount, 0), row.totalCount);
    assert.ok(!('destinationsJson' in row));
  }
});

test('loading cycle validates period and location before querying', () => {
  const api = new ApiController(null, null, { loadingCycle: (...args) => args });
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.loadingCycle), ['monitoring.view']);
  assert.deepEqual(api.loadingCycle('6'), [6, 'day', undefined, undefined, undefined]);
  assert.deepEqual(api.loadingCycle(undefined, 'shift1'), [null, 'shift1', undefined, undefined, undefined]);
  assert.deepEqual(api.loadingCycle('6', 'day', undefined, undefined, '7'), [6, 'day', undefined, undefined, 7]);
  for (const bad of ['0', '-1', '1.2', 'x']) assert.throws(() => api.loadingCycle('6', 'day', undefined, undefined, bad), e => e.getStatus() === 400);
  for (const args of [['6', 'bad'], [undefined, ''], ['6', 'shift'], [undefined, []]]) assert.throws(() => api.loadingCycle(...args), e => e.getStatus() === 400);
  for (const id of ['', '0', '-1', '1.2', '2147483648', '1 OR 1=1', []]) assert.throws(() => api.loadingCycle(id), e => e.getStatus() === 400);
  const start = '2026-11-06T08:30:00.000Z';
  for (const end of ['2026-11-06T10:45:00.000Z', '2026-11-13T08:30:00.000Z']) {
    assert.deepEqual(api.loadingCycle('6', 'day', start, end), [6, 'day', new Date(start), new Date(end), undefined]);
  }
  for (const [s, e] of [[start, start], [start, '2026-11-13T08:30:00.001Z'], [start, '2026-11-06T08:29:00.000Z'], [null, start], [start, null], [undefined, start], [start, undefined], ['bad', start]]) {
    assert.throws(() => api.loadingCycle('6', 'day', s, e), error => error.getStatus() === 400);
  }
});

test('custom range binds exact times without rounding minutes', async () => {
  const db = new DbService();
  const start = new Date('2026-11-06T08:30:00.000Z'), end = new Date('2026-11-06T10:45:00.000Z');
  const inputs = {};
  db.read = async action => action({
    input(name, type, value) { inputs[name] = value; if (name === 'start' || name === 'end') assert.equal(type, sql.DateTime); return this; },
    query: rejectQuery,
    async execute(name) {
      assertLoadingCycleSql(executedSql(name, 'Summary'));
      assert.deepEqual(inputs, { start, end, locationId: null, period: 'day' });
      return { recordsets: [[{ start, end, asOf: end }], []] };
    }
  });
  const result = await db.loadingCycle(null, 'day', start, end);
  assert.deepEqual([result.start, result.end], [start, end]);
});

test('loading cycle binds parameters, aggregates valid durations and weights overall average by sample count', async () => {
  const db = new DbService();
  let rows = [{ LocationID: 5, strLocationName: 'Pit', totalCount: 4, validCount: 3, averageMinutes: 20, slowCount: 1 }, { LocationID: 6, strLocationName: 'Stockpile', totalCount: 1, validCount: 1, averageMinutes: 60, slowCount: 0 }];
  const start = new Date('2026-11-06T06:00:00Z'), end = new Date('2026-11-07T06:00:00Z'), asOf = new Date('2026-11-07T01:00:00Z');
  db.read = async action => action({
    input(name, type, value) {
      if (name === 'locationId') { assert.equal(type, sql.Int); assert.equal(value, null); }
      else if (name === 'period') { assert.deepEqual(type, sql.VarChar(6)); assert.ok(['day', 'shift1', 'shift2'].includes(value)); }
      else throw Error('unexpected input ' + name);
      return this;
    },
    query: rejectQuery,
    async execute(name) {
      const statement = executedSql(name, 'Summary');
      assert.match(statement, /DECLARE @asOf datetime = GETDATE\(\)/);
      assert.match(statement, /DECLARE @base datetime = DATEADD\(HOUR, 6, CASE WHEN DATEPART\(HOUR, @asOf\) < 6 THEN DATEADD\(DAY, -1, @day\) ELSE @day END\)/);
      assert.match(statement, /SET @rangeStart = CASE WHEN @period = 'shift2' THEN DATEADD\(HOUR, 12, @base\) ELSE @base END/);
      assert.match(statement, /SET @rangeEnd = DATEADD\(HOUR, CASE WHEN @period = 'shift1' THEN 12 ELSE 24 END, @base\)/);
      assertLoadingCycleSql(statement);
      assert.match(statement, /DATEDIFF_BIG\(MILLISECOND, k\.dtEmpty, k\.dtLoaded\) \/ 60000\.0[\s\S]*AS durationMinutes/);
      assert.match(statement, /k\.dtLoaded >= @rangeStart AND k\.dtLoaded < @rangeEnd/);
      assert.doesNotMatch(statement, /k\.dtEmpty >= @start|TOP|NOLOCK/);
      assert.match(statement, /k\.dtDeletedAt IS NULL AND l\.dtDeletedAt IS NULL AND l\.locationTypeID IN \(5, 6\)/);
      assert.match(statement, /l\.LocationID = k\.LoadingLocationID/);
      assert.match(statement, /@locationId IS NULL OR l\.LocationID = @locationId/);
      assert.match(statement, /k\.dtLoaded <= @asOf/);
      assert.match(statement, /AND b\.durationMinutes > a\.averageMinutes/);
      return { recordsets: [[{ start, end, asOf }], rows.map(row => ({ ...row, equipmentIdsJson: '[]', destinationsJson: JSON.stringify([{ name: null, transactionCount: row.totalCount, equipmentIds: [] }]) }))] };
    }
  });
  let result = await db.loadingCycle(null, 'day');
  assert.deepEqual([result.start, result.end, result.asOf, result.period], [start, end, asOf, 'day']);
  assert.equal(result.averageMinutes, 30); assert.equal(result.validCount, 4); assert.equal(result.totalCount, 5);
  assert.equal(result.slowCount, 1);
  rows = [{ LocationID: 5, strLocationName: 'Pit', totalCount: 2, validCount: 0, averageMinutes: null, slowCount: 0 }];
  result = await db.loadingCycle(null, 'shift1'); assert.equal(result.averageMinutes, null); assert.equal(result.totalCount, 2); assert.equal(result.slowCount, 0);
  rows = []; result = await db.loadingCycle(null, 'shift2'); assert.equal(result.averageMinutes, null); assert.equal(result.validCount, 0); assert.equal(result.slowCount, 0);
});

test('loading cycle retains a single sample without marking it slow against its own average', async () => {
  const db = new DbService();
  const start = new Date('2026-11-06T06:00:00Z'), end = new Date('2026-11-07T06:00:00Z'), asOf = new Date('2026-11-07T01:00:00Z');
  // Stockpile exceeds the global average, but its single SK equals its own location average.
  const rows = [{ LocationID: 5, strLocationName: 'Pit', totalCount: 4, validCount: 4, averageMinutes: 20, slowCount: 0 }, { LocationID: 6, strLocationName: 'Stockpile', totalCount: 1, validCount: 1, averageMinutes: 120, slowCount: 0 }];
  db.read = async action => action({
    input(name, type, value) {
      if (name === 'locationId') { assert.equal(type, sql.Int); assert.equal(value, null); }
      else if (name === 'period') { assert.deepEqual(type, sql.VarChar(6)); assert.equal(value, 'day'); }
      else throw Error('unexpected input ' + name);
      return this;
    },
    query: rejectQuery,
    async execute(name) {
      const statement = executedSql(name, 'Summary');
      assertLoadingCycleSql(statement);
      assert.match(statement, /DATEDIFF_BIG\(MILLISECOND, k\.dtEmpty, k\.dtLoaded\) \/ 60000\.0[\s\S]*AS durationMinutes/);
      assert.match(statement, /k\.dtLoaded >= @rangeStart AND k\.dtLoaded < @rangeEnd/);
      assert.doesNotMatch(statement, /k\.dtEmpty >= @start|TOP|NOLOCK/);
      assert.match(statement, /k\.dtDeletedAt IS NULL AND l\.dtDeletedAt IS NULL AND l\.locationTypeID IN \(5, 6\)/);
      assert.match(statement, /l\.LocationID = k\.LoadingLocationID/);
      assert.match(statement, /@locationId IS NULL OR l\.LocationID = @locationId/);
      assert.match(statement, /k\.dtLoaded <= @asOf/);
      assert.match(statement, /AND b\.durationMinutes > a\.averageMinutes/);
      return { recordsets: [[{ start, end, asOf }], rows.map(row => ({ ...row, equipmentIdsJson: '[]', destinationsJson: JSON.stringify([{ name: null, transactionCount: row.totalCount, equipmentIds: [] }]) }))] };
    }
  });
  const result = await db.loadingCycle(null, 'day');
  assert.equal(result.totalCount, 5); assert.equal(result.validCount, 5);
  assert.equal(result.averageMinutes, (20 * 4 + 120) / 5);
  assert.equal(result.slowCount, 0);
  const single = result.rows.find(row => row.LocationID === 6);
  assert.ok(single && single.averageMinutes === 120 && single.validCount === 1, 'single SK remains visible with its own duration');
  assert.equal(single.slowCount, 0);
  assert.ok(single.averageMinutes > result.averageMinutes, 'outlier exceeds the overall average');
});

test('two-location fixture uses local thresholds, excludes equality and invalid durations in summary and drilldown', async () => {
  const db = new DbService();
  const start = new Date('2026-11-06T06:00:00Z'), end = new Date('2026-11-07T06:00:00Z'), asOf = new Date('2026-11-07T01:00:00Z');
  const samples = [[5, [10, 20, 30, null, 0, -10]], [6, [80, 100, 120]]].flatMap(([LoadingLocationID, durations]) =>
    durations.map((durationMinutes, index) => ({ CTFinalLoadingTonnageID: LoadingLocationID * 10 + index, LoadingLocationID, durationMinutes })));
  const valid = samples.filter(row => row.durationMinutes !== null && row.durationMinutes > 0);
  const summaries = [5, 6].map(LocationID => {
    const local = valid.filter(row => row.LoadingLocationID === LocationID);
    const averageMinutes = local.reduce((sum, row) => sum + row.durationMinutes, 0) / local.length;
    return { LocationID, strLocationName: `Location ${LocationID}`, totalCount: samples.filter(row => row.LoadingLocationID === LocationID).length,
      validCount: local.length, averageMinutes, slowCount: local.filter(row => row.durationMinutes > averageMinutes).length };
  });
  const slow = valid.map(row => ({ ...row, avgMinutes: summaries.find(summary => summary.LocationID === row.LoadingLocationID).averageMinutes }))
    .filter(row => row.durationMinutes > row.avgMinutes).sort((a, b) => b.durationMinutes - a.durationMinutes);
  // SQL is mocked: verify SQL structure separately from this fixture's expected arithmetic.
  db.read = async action => action({
    input() { return this; },
    query: rejectQuery,
    async execute(name) {
      if (name === 'dbo.usp_HaulingProductivitySummary') {
        assertLoadingCycleSql(executedSql(name, 'Summary'));
        return { recordsets: [[{ start, end, asOf }], summaries.map(row => ({ ...row, equipmentIdsJson: '[]', destinationsJson: JSON.stringify([{ name: null, transactionCount: row.totalCount, equipmentIds: [] }]) }))] };
      }
      const statement = executedSql(name, 'SlowRecords');
      assert.match(statement, /AND k\.dtEmpty < k\.dtLoaded/);
      assert.match(statement, /locAvg AS \(\s*SELECT LoadingLocationID, AVG\(durationMinutes\) AS avgMinutes\s*FROM #valid GROUP BY LoadingLocationID\s*\)\s*SELECT/);
      assert.match(statement, /JOIN locAvg a ON a\.LoadingLocationID = v\.LoadingLocationID\s*WHERE v\.durationMinutes > a\.avgMinutes/);
      return { recordset: slow.map(row => ({ ...row, totalCount: slow.length })) };
    }
  });
  const summary = await db.loadingCycle(null);
  const detail = await db.slowRecords(start, asOf, null, 1, end);
  assert.deepEqual(summary.rows.map(row => [row.totalCount, row.validCount, row.averageMinutes, row.slowCount]), [[6, 3, 20, 1], [3, 3, 100, 1]]);
  assert.equal(summary.totalCount, 9); assert.equal(summary.validCount, 6); assert.equal(summary.averageMinutes, 60);
  assert.equal(summary.slowCount, 2); assert.equal(detail.totalCount, summary.slowCount);
  assert.deepEqual(detail.rows.map(row => [row.CTFinalLoadingTonnageID, row.durationMinutes, row.avgMinutes]), [[62, 120, 100], [52, 30, 20]]);
  assert.ok(detail.rows.some(row => row.durationMinutes < summary.averageMinutes), '30-minute SK is locally slow despite falling below global average');
  assert.deepEqual(valid.filter(row => row.durationMinutes > summary.averageMinutes).map(row => row.CTFinalLoadingTonnageID), [60, 61, 62], 'global threshold wrongly marks 80 and 100, and misses 30');
  assert.ok(!detail.rows.some(row => [51, 61].includes(row.CTFinalLoadingTonnageID)), 'equal-to-local-average SK excluded');
  assert.ok(!detail.rows.some(row => [53, 54, 55].includes(row.CTFinalLoadingTonnageID)), 'null, zero and negative durations excluded');
});

test('detail procedures expose truck, company, loading origin, destination and both durations', () => {
  const loading = procedureSql('dbo.usp_HaulingProductivityLoadingRecords');
  assert.match(loading, /SELECT k\.\*, d\.dtLoaded AS dumpingLoadedAt, d\.dtEmpty AS dumpingEmptyAt,/);
  assert.match(loading, /DATEDIFF_BIG\(MILLISECOND, k\.dtEmpty, k\.dtLoaded\) \/ 60000\.0 AS loadingMinutes/);
  assert.match(loading, /CASE WHEN k\.CTFinalDumpingTonnageID IS NOT NULL THEN DATEDIFF_BIG\(MILLISECOND, k\.dtLoaded, d\.dtLoaded\) \/ 60000\.0 END AS haulingMinutes/);
  assert.match(loading, /LEFT JOIN dbo\.tabCTFinalDumpingTonnage d ON d\.CTFinalDumpingTonnageID = k\.CTFinalDumpingTonnageID/);
  for (const [table, loading] of [['dbo.usp_HaulingProductivitySlowRecords', 'durationMinutes'], ['dbo.usp_HaulingProductivityHaulingSlowRecords', 'loadingMinutes']]) {
    const slow = procedureSql(table);
    for (const field of ['strEquipmentName', 'strContractorName', 'strStockPileName', 'strDumpingLocationName']) {
      assert.ok(slow.includes('k.' + field), table + ' ' + field + ' materialized');
      assert.ok(slow.includes('v.' + field), table + ' ' + field + ' returned');
    }
    assert.match(slow, /d\.dtLoaded AS dumpingLoadedAt, d\.dtEmpty AS dumpingEmptyAt/);
    assert.match(slow, /v\.dumpingLoadedAt, v\.dumpingEmptyAt/);
    assert.match(slow, /AS haulingMinutes/);
    assert.match(slow, new RegExp(loading));
  }
});

test('both detail endpoints accept custom windows and SQL snapshot outside the selected range', () => {
  const api = new ApiController(null, null, { loadingRecords: (...args) => args, slowRecords: (...args) => args });
  const start = '2026-10-01T08:30:00.000Z';
  for (const method of ['loadingRecords', 'slowRecords']) {
    for (const end of ['2026-10-01T10:45:00.000Z', '2026-10-08T08:30:00.000Z']) {
      for (const asOf of ['2026-09-30T12:00:00.000Z', '2026-10-01T09:00:00.000Z', '2026-11-08T12:00:00.000Z']) {
        assert.deepEqual(api[method](start, asOf, '6', '2', end), [new Date(start), new Date(asOf), 6, 2, new Date(end), undefined, undefined, undefined].slice(0, method === 'slowRecords' ? 6 : 8));
      }
    }
  }
});

test('FinalLoading drilldown validates shift filters and binds paginated read', async () => {
  const api = new ApiController(null, null, { loadingRecords: (...args) => args });
  const start = '2026-11-06T06:00:00.000Z', end = '2026-11-07T06:00:00.000Z', asOf = '2026-11-07T01:00:00.123Z';
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.loadingRecords), ['monitoring.view']);
  assert.deepEqual(api.loadingRecords(start, asOf, '6', '2', end), [new Date(start), new Date(asOf), 6, 2, new Date(end), undefined, undefined, undefined]);
  assert.deepEqual(api.loadingRecords(start, asOf, '6', '2', end, undefined, undefined, '7'), [new Date(start), new Date(asOf), 6, 2, new Date(end), undefined, undefined, 7]);
  assert.throws(() => api.loadingRecords(start, asOf, '6', '2', end, undefined, undefined, '0'), e => e.getStatus() === 400);
  for (const args of [[start, asOf], [start, asOf, 'bad'], [start, asOf, '0'], [start, asOf, '6', '0'], [start, asOf, '6', '10001'], [start, asOf, '6', '2', 'bad'], [end, asOf, '6', '2', start], [start, asOf, '6', '2', start], [start, asOf, '6', '2', '2026-11-13T06:00:00.001Z'], [start, 'bad', '6', '2', end]]) assert.throws(() => api.loadingRecords(...args), e => e.getStatus() === 400);
  // Both overtime windows must use the same bounds as the dashboard SQL.
  for (const [from, to, sample] of [
    ['2026-11-06T06:00:00.000Z', '2026-11-06T18:00:00.000Z', '2026-11-06T06:30:00.000Z'],
    ['2026-11-06T18:00:00.000Z', '2026-11-07T06:00:00.000Z', '2026-11-06T18:30:00.000Z']
  ]) {
    assert.deepEqual(api.loadingRecords(from, sample, '6', '1', to), [new Date(from), new Date(sample), 6, 1, new Date(to), undefined, undefined, undefined]);
  }
  const db = new DbService();
  db.read = async action => action({ input(name, type, value) {
    assert.equal(type, ['start', 'asOf', 'end'].includes(name) ? sql.DateTime : sql.Int);
    assert.deepEqual(value, { start: new Date(start), end: new Date(end), asOf: new Date(asOf), locationId: 6, offset: 25 }[name]); return this;
  }, query: rejectQuery, async execute(name) {
    const statement = executedSql(name, 'LoadingRecords');
    assert.match(statement, /SELECT k\.\*,/);
    assert.match(statement, /@companyId IS NULL OR k\.ContractorCompanyID = @companyId/);
    assert.doesNotMatch(statement, /k\.dtEmpty < k\.dtLoaded/);
    assert.match(statement, /k\.dtLoaded >= @start AND k\.dtLoaded < @end AND k\.dtLoaded <= @asOf/);
    assert.match(statement, /locationTypeID IN \(5, 6\)/);
    assert.match(statement, /OFFSET @offset ROWS FETCH NEXT 26 ROWS ONLY/);
    assert.doesNotMatch(statement, /IsValid|UPDATE|DELETE|INSERT/);
    return { recordset: Array.from({ length: 26 }, (_, id) => ({ CTFinalLoadingTonnageID: id })) };
  } });
  const result = await db.loadingRecords(new Date(start), new Date(asOf), 6, 2, new Date(end));
  assert.equal(result.rows.length, 25); assert.equal(result.hasMore, true); assert.equal(result.page, 2);
});

test('destination drilldown validates scope and binds names including empty and special characters', async () => {
  const start = '2026-11-06T06:00:00.000Z', end = '2026-11-07T06:00:00.000Z', asOf = '2026-11-06T12:00:00.000Z';
  const api = new ApiController(null, null, { loadingRecords: (...args) => args });
  for (const destination of ['', 'PORT A', "港 & O'Brien %_"]) {
    assert.deepEqual(api.loadingRecords(start, asOf, '6', '2', end, destination), [new Date(start), new Date(asOf), 6, 2, new Date(end), destination, undefined, undefined]);
    const db = new DbService();
    const parameters = {};
    db.read = async action => action({ input(name, type, value) {
      parameters[name] = value;
      if (name === 'destination') assert.deepEqual(type, sql.NVarChar(4000));
      return this;
    }, query: rejectQuery, async execute(name) {
      const statement = executedSql(name, 'LoadingRecords');
      assert.match(statement, /@destination nvarchar\(4000\) = NULL/);
      assert.match(statement, /IF @destination IS NOT NULL AND @locationId IS NULL/);
      assert.match(statement, /NULLIF\(LTRIM\(RTRIM\(k\.strDumpingLocationName\)\), ''\) = NULLIF\(LTRIM\(RTRIM\(@destination\)\), ''\)/);
      assert.match(statement, /NULLIF\(LTRIM\(RTRIM\(@destination\)\), ''\) IS NULL AND NULLIF\(LTRIM\(RTRIM\(k\.strDumpingLocationName\)\), ''\) IS NULL/);
      assert.doesNotMatch(statement, /\bLIKE\b/);
      assert.equal(parameters.destination, destination);
      assert.equal(parameters.locationId, 6);
      assert.equal(parameters.offset, 25);
      return { recordset: [] };
    } });
    await db.loadingRecords(new Date(start), new Date(asOf), 6, 2, new Date(end), destination);
  }
  for (const destination of [[], {}, null, 'x'.repeat(4001), 'bad\nname']) {
    assert.throws(() => api.loadingRecords(start, asOf, '6', '1', end, destination), e => e.getStatus() === 400);
  }
  assert.throws(() => api.loadingRecords(start, asOf, undefined, '1', end, 'PORT'), e => e.getStatus() === 400);
});

test('arrival drilldown validates status and binds dumping relationship filter before pagination', async () => {
  const start = '2026-11-06T06:00:00.000Z', end = '2026-11-07T06:00:00.000Z', asOf = '2026-11-06T12:00:00.000Z';
  const api = new ApiController(null, null, { loadingRecords: (...args) => args });
  for (const status of ['arrived', 'pending']) {
    assert.deepEqual(api.loadingRecords(start, asOf, '6', '2', end, undefined, status), [new Date(start), new Date(asOf), 6, 2, new Date(end), undefined, status, undefined]);
    assert.equal(api.loadingRecords(start, asOf, '6', '1', end, 'PORT', status)[5], 'PORT');
    const db = new DbService();
    const parameters = {};
    db.read = async action => action({ input(name, type, value) {
      parameters[name] = value;
      if (name === 'arrivalStatus') assert.deepEqual(type, sql.VarChar(7));
      return this;
    }, query: rejectQuery, async execute(name) {
      const statement = executedSql(name, 'LoadingRecords');
      assert.match(statement, /@arrivalStatus varchar\(7\) = NULL/);
      assert.match(statement, /@arrivalStatus NOT IN \('arrived', 'pending'\) OR @locationId IS NULL/);
      assert.match(statement, /@arrivalStatus = 'arrived' AND k\.CTFinalDumpingTonnageID IS NOT NULL/);
      assert.match(statement, /@arrivalStatus = 'pending' AND k\.CTFinalDumpingTonnageID IS NULL/);
      assert.ok(statement.indexOf("@arrivalStatus = 'pending'") < statement.indexOf('OFFSET @offset'));
      assert.equal(parameters.arrivalStatus, status);
      assert.equal(parameters.locationId, 6);
      assert.equal(parameters.offset, 25);
      return { recordset: [] };
    } });
    await db.loadingRecords(new Date(start), new Date(asOf), 6, 2, new Date(end), undefined, status);
  }
  for (const status of ['', 'all', 'ARRIVED', [], {}, null, 'pending; DROP TABLE x']) {
    assert.throws(() => api.loadingRecords(start, asOf, '6', '1', end, undefined, status), e => e.getStatus() === 400);
  }
  assert.throws(() => api.loadingRecords(start, asOf, undefined, '1', end, undefined, 'arrived'), e => e.getStatus() === 400);
});

test('slowRecords endpoint validates shift windows, pagination and permissions', async () => {
  const api = new ApiController(null, null, { slowRecords: (...args) => args });
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.slowRecords), ['monitoring.view']);
  const start = '2026-11-06T06:00:00.000Z', end = '2026-11-07T06:00:00.000Z', asOf = '2026-11-07T01:00:00.123Z';
  assert.deepEqual(api.slowRecords(start, asOf, '6', '2', end), [new Date(start), new Date(asOf), 6, 2, new Date(end), undefined]);
  assert.deepEqual(api.slowRecords(start, asOf, '6', '2', end, '7'), [new Date(start), new Date(asOf), 6, 2, new Date(end), 7]);
  for (const args of [[start, asOf], [start, asOf, 'bad'], [start, asOf, '0'], [start, asOf, '6', '0'], [start, asOf, '6', '10001'], [start, asOf, '6', '2', 'bad'], [end, asOf, '6', '2', start], [start, asOf, '6', '2', start], [start, asOf, '6', '2', '2026-11-13T06:00:00.001Z'], [start, 'bad', '6', '2', end]]) assert.throws(() => api.slowRecords(...args), e => e.getStatus() === 400);
  for (const [from, to, sample] of [
    ['2026-11-06T06:00:00.000Z', '2026-11-06T18:00:00.000Z', '2026-11-06T06:30:00.000Z'],
    ['2026-11-06T18:00:00.000Z', '2026-11-07T06:00:00.000Z', '2026-11-06T18:30:00.000Z']
  ]) {
    assert.deepEqual(api.slowRecords(from, sample, '6', '1', to), [new Date(from), new Date(sample), 6, 1, new Date(to), undefined]);
  }
});

test('slowRecords binds pagination and filters above-average SK with stable ordering', async () => {
  const db = new DbService();
  const start = new Date('2026-11-06T06:00:00Z'), end = new Date('2026-11-07T06:00:00Z'), asOf = new Date('2026-11-07T01:00:00Z');
  db.read = async action => action({
    input(name, type, value) {
      assert.equal(type, ['start', 'asOf', 'end'].includes(name) ? sql.DateTime : sql.Int);
      assert.deepEqual(value, { start, end, asOf, locationId: 6, offset: 25 }[name]);
      return this;
    },
    query: rejectQuery,
    async execute(name) {
      const statement = executedSql(name, 'SlowRecords');
      assert.match(statement, /INTO #valid\s+FROM dbo\.tabCTFinalLoadingTonnage k/);
      assert.match(statement, /OPTION \(RECOMPILE\);\s+CREATE CLUSTERED INDEX IX_valid_LoadingLocationID ON #valid \(LoadingLocationID\);/);
      assert.equal((statement.match(/FROM dbo\.tabCTFinalLoadingTonnage/g) || []).length, 1);
      assert.match(statement, /FROM #valid v/);
      assert.match(statement, /DATEDIFF_BIG\(MILLISECOND, k\.dtEmpty, k\.dtLoaded\) \/ 60000\.0[\s\S]*AS durationMinutes/);
      assert.match(statement, /locAvg AS \(/);
      assert.match(statement, /SELECT LoadingLocationID, AVG\(durationMinutes\) AS avgMinutes/);
      assert.match(statement, /FROM #valid GROUP BY LoadingLocationID/);
      assert.match(statement, /JOIN locAvg a ON a\.LoadingLocationID = v\.LoadingLocationID/);
      assert.match(statement, /AND k\.dtEmpty < k\.dtLoaded/);
      assert.match(statement, /k\.dtLoaded >= @start AND k\.dtLoaded < @end AND k\.dtLoaded <= @asOf/);
      assert.match(statement, /@locationId IS NULL OR l\.LocationID = @locationId/);
      assert.match(statement, /WHERE v\.durationMinutes > a\.avgMinutes/);
      assert.match(statement, /ORDER BY v\.durationMinutes DESC, v\.dtLoaded DESC, v\.CTFinalLoadingTonnageID DESC/);
      assert.match(statement, /OFFSET @offset ROWS FETCH NEXT 26 ROWS ONLY/);
      assert.doesNotMatch(statement, /IsValid|UPDATE|DELETE|INSERT/);
      return { recordset: [{ CTFinalLoadingTonnageID: 77, CoalDeliveryNumber: 'FINAL-77', EquipmentID: 12, dtEmpty: '2026-11-06T18:00:00Z', dtLoaded: '2026-11-06T19:00:00Z', durationMinutes: 60, avgMinutes: 40, totalCount: 2 }] };
    }
  });
  const result = await db.slowRecords(start, asOf, 6, 2, end);
  assert.equal(result.rows.length, 1); assert.equal(result.hasMore, false); assert.equal(result.page, 2);
  assert.equal(result.totalCount, 2);
  assert.equal(result.rows[0].durationMinutes, 60); assert.equal(result.rows[0].avgMinutes, 40);
  assert.equal('averageMinutes' in result, false, 'per-location average no longer returned from slowRecords');
});

test('slowRecords returns zero slowCount when no slow SK exist', async () => {
  const db = new DbService();
  const start = new Date('2026-11-06T06:00:00Z'), end = new Date('2026-11-07T06:00:00Z'), asOf = new Date('2026-11-07T01:00:00Z');
  db.read = async action => action({
    input(name, type, value) { return this; },
    query: rejectQuery,
    async execute(name) { executedSql(name, 'SlowRecords'); return { recordset: [] }; }
  });
  const result = await db.slowRecords(start, asOf, null, 1, end);
  assert.equal(result.rows.length, 0); assert.equal(result.totalCount, 0);
});

test('haulingSlowRecords scopes a route, averages paired dumping time and orders slowest first', async () => {
  const api = new ApiController(null, null, { haulingSlowRecords: (...args) => args });
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.haulingSlowRecords), ['monitoring.view']);
  const start = '2026-11-06T06:00:00.000Z', end = '2026-11-07T06:00:00.000Z', asOf = '2026-11-07T01:00:00.123Z';
  assert.deepEqual(api.haulingSlowRecords(start, asOf, '6', '2', end, 'PORT A'), [new Date(start), new Date(asOf), 6, 2, new Date(end), 'PORT A', undefined]);
  assert.deepEqual(api.haulingSlowRecords(start, asOf, '6', '2', end, 'PORT A', '7'), [new Date(start), new Date(asOf), 6, 2, new Date(end), 'PORT A', 7]);
  for (const args of [[start, asOf], [start, asOf, 'bad', '2', end, 'PORT A'], [start, asOf, '6', '2', end], [start, asOf, '6', '2', end, 'x'.repeat(4001)], [end, asOf, '6', '2', start, 'PORT A']]) assert.throws(() => api.haulingSlowRecords(...args), e => e.getStatus() === 400);

  const db = new DbService();
  db.read = async action => action({
    input(name, type, value) {
      assert.equal(name === 'destination' ? type.type === sql.NVarChar : type === (['start', 'asOf', 'end'].includes(name) ? sql.DateTime : sql.Int), true); if (name === 'destination') assert.equal(type.length, 4000);
      assert.deepEqual(value, { start: new Date(start), end: new Date(end), asOf: new Date(asOf), locationId: 6, offset: 25, destination: '' }[name]);
      return this;
    },
    query: rejectQuery,
    async execute(name) {
      const statement = executedSql(name, 'HaulingSlowRecords');
      assert.match(statement, /JOIN dbo\.tabCTFinalDumpingTonnage d ON d\.CTFinalDumpingTonnageID = k\.CTFinalDumpingTonnageID/);
      assert.match(statement, /DATEDIFF_BIG\(MILLISECOND, k\.dtLoaded, d\.dtLoaded\) \/ 60000\.0 AS haulingMinutes/);
      assert.match(statement, /ISNULL\(NULLIF\(LTRIM\(RTRIM\(k\.strDumpingLocationName\)\), ''\), ''\) = ISNULL\(NULLIF\(LTRIM\(RTRIM\(@destination\)\), ''\), ''\)/);
      assert.match(statement, /WITH routeAvg AS \(\s*SELECT LoadingLocationID, AVG\(haulingMinutes\) AS avgMinutes\s*FROM #route GROUP BY LoadingLocationID\s*\)/);
      assert.match(statement, /WHERE v\.haulingMinutes > a\.avgMinutes/);
      assert.match(statement, /ORDER BY v\.haulingMinutes DESC, v\.dtLoaded DESC, v\.CTFinalLoadingTonnageID DESC/);
      assert.doesNotMatch(statement, /dtEmpty < k\.dtLoaded|IsValid|UPDATE|DELETE|INSERT/);
      return { recordset: [{ CTFinalLoadingTonnageID: 77, CoalDeliveryNumber: 'HAUL-77', haulingMinutes: 130, avgMinutes: 90, totalCount: 1 }] };
    }
  });
  const result = await db.haulingSlowRecords(new Date(start), new Date(asOf), 6, 2, new Date(end), '');  assert.equal(result.totalCount, 1);
  assert.equal(result.rows[0].haulingMinutes, 130);
  assert.equal(result.rows[0].avgMinutes, 90);
});

test('runningTrucks POST validates unique positive SQL int IDs and monitoring permission', () => {
  let calls = 0;
  const api = new ApiController(null, null, { runningTrucks: ids => { calls++; return ids; } });
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.runningTrucks), ['monitoring.view']);
  assert.equal(Reflect.getMetadata('path', api.runningTrucks), 'productivity/running-trucks');
  assert.equal(Reflect.getMetadata('method', api.runningTrucks), require('@nestjs/common').RequestMethod.POST);
  for (const equipmentIds of [[1], [2147483647, 2], Array.from({ length: 1000 }, (_, i) => 2147483647 - i)]) {
    assert.deepEqual(api.runningTrucks({ equipmentIds }), equipmentIds);
    assert.ok(Buffer.byteLength(JSON.stringify({ equipmentIds })) < 32 * 1024, 'maximum compact request fits server body limit');
  }
  const invalid = [undefined, null, [], '1', {}, { start: '2026-11-06T06:00:00.000Z' },
    ...[undefined, null, {}, '1', [], [1, 1], Array.from({ length: 1001 }, (_, i) => i + 1),
      ...[0, -1, 1.2, 2147483648, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1', '1 OR 1=1', null, true, {}, []].map(id => [id])
    ].map(equipmentIds => ({ equipmentIds }))];
  for (const body of invalid) assert.throws(() => api.runningTrucks(body), error => error.getStatus() === 400);
  assert.equal(calls, 3, 'invalid bodies never reach database');
});

test('running trucks uses one XML parameter and master equipment/company lookup without pagination', async () => {
  const db = new DbService();
  const equipment = Array.from({ length: 30 }, (_, i) => ({ EquipmentID: i + 1, strTruckCN: 'SAME NAME', CompanyID: 7 }));
  equipment[0].strTruckCN = null;
  equipment[1].strTruckCN = '';
  equipment[2].CompanyID = 99;
  const companies = new Map([[7, 'PT Master']]);
  db.read = async action => {
    const params = {};
    return action({ input(name, type, value) {
      assert.equal(name, 'equipmentIds');
      assert.equal(type, sql.Xml);
      params[name] = value;
      return this;
    }, execute() { assert.fail('lookup must not execute obsolete running-trucks SP'); }, async query(statement) {
      assert.deepEqual(Object.keys(params), ['equipmentIds']);
      assert.match(statement, /SELECT e\.EquipmentID, e\.strTruckCN AS strEquipmentName, c\.strCompany AS companyName/);
      assert.match(statement, /DECLARE @ids xml = CAST\(@equipmentIds AS xml\);/);
      assert.match(statement, /FROM @ids\.nodes\('\/ids\/id'\) ids\(id\)/);
      assert.match(statement, /JOIN dbo\.tabEquipment e ON e\.EquipmentID = ids\.id\.value\('\.', 'int'\)/);
      assert.doesNotMatch(statement, /OPENJSON|<ids>|<id>/);
      assert.match(statement, /LEFT JOIN dbo\.tabCompany c ON c\.CompanyID = e\.CompanyID/);
      assert.match(statement, /ORDER BY e\.strTruckCN, e\.EquipmentID/);
      assert.doesNotMatch(statement, /\b(?:INSERT|UPDATE|DELETE|MERGE|TRUNCATE|EXECUTE|EXEC|OFFSET|FETCH|DISTINCT)\b|tabCTFinal|dtDeletedAt|@start|@asOf|@companyId|@destination/i);
      assert.match(params.equipmentIds, /^<ids>(?:<id>[1-9]\d*<\/id>)+<\/ids>$/);
      const ids = [...params.equipmentIds.matchAll(/<id>(\d+)<\/id>/g)].map(match => Number(match[1]));
      assert.ok(ids.every(Number.isSafeInteger));
      // Mocked master join; missing company must preserve equipment, missing equipment yields no row.
      return { recordset: equipment.filter(row => ids.includes(row.EquipmentID)).map(row => ({
        EquipmentID: row.EquipmentID, strEquipmentName: row.strTruckCN, companyName: companies.get(row.CompanyID) ?? null
      })) };
    } });
  };
  const api = new ApiController(null, null, db);
  const result = await api.runningTrucks({ equipmentIds: [...equipment.map(row => row.EquipmentID), 999] });
  assert.deepEqual(Object.keys(result), ['rows']);
  assert.equal(result.rows.length, 30, 'same name never merges distinct EquipmentIDs; no 25-row limit');
  assert.deepEqual(result.rows.slice(0, 3), [
    { EquipmentID: 1, strEquipmentName: null, companyName: 'PT Master' },
    { EquipmentID: 2, strEquipmentName: '', companyName: 'PT Master' },
    { EquipmentID: 3, strEquipmentName: 'SAME NAME', companyName: null }
  ]);
  assert.deepEqual(await api.runningTrucks({ equipmentIds: [999] }), { rows: [] });
});

test('running trucks database failure returns 503 instead of an empty list', async () => {
  const db = new DbService();
  db.connect = async () => { throw new Error('offline'); };
  db.logger.error = () => {};
  await assert.rejects(db.runningTrucks([1]), error => error.getStatus() === 503);
});

test('productivity fronts require monitoring access and select active type 5/6 without changing equipment locations', async () => {
  const api = new ApiController(null, null, { productivityLocations: () => ['front'] });
  assert.deepEqual(Reflect.getMetadata('auth.permissions', api.productivityLocations), ['monitoring.view']);
  assert.deepEqual(api.productivityLocations(), ['front']);
  const db = new DbService();
  db.query = async statement => statement;
  db.read = async action => action({ query: rejectQuery, async execute(name) {
    const statement = executedSql(name, 'Locations');
    assert.match(statement, /SELECT LocationID, strLocationName FROM dbo\.tabLocation\s+WHERE locationTypeID IN \(5, 6\) AND dtDeletedAt IS NULL\s+ORDER BY strLocationName, LocationID;/);
    return { recordset: [{ LocationID: 6, strLocationName: 'Stockpile' }] };
  } });
  assert.deepEqual(await db.productivityLocations(), [{ LocationID: 6, strLocationName: 'Stockpile' }]);
  assert.match(await db.locations(), /locationTypeID = 7 AND dtDeletedAt IS NULL/);
});

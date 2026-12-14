const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { crc32 } = require('node:zlib');
const { BiostarService } = require('../dist/biostar');

function packageZip(indexValues = null, overrides = {}) {
  const files = new Map(Object.entries({
    'users.csv': indexValues
      ? `source_usr_uid,USRID,NM,USRIDORD,IDXUSRID,IDXUSRIDNUM\n1006,4,Fixture,ignored,${indexValues.join(',')}\n`
      : 'source_usr_uid,USRID,NM\n1006,4,Fixture\n',
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n',
    'cards.csv': 'source_crd_uid,CRDTYPUID,CRDCSN,ASMUID,WGDFMUID,WGDFMTVER\n',
    'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n',
    ...overrides,
  }).map(([name, text]) => [name, Buffer.from(text)]));
  files.set('manifest.json', Buffer.from(JSON.stringify({
    format_version: 1, schema_contract_id: 'fixture', package_id: 'fixture', exported_at_utc: '2026-11-03T00:00:00Z', exporter_version: 'test', totals: {},
    files: [...files].map(([name, data]) => ({ name, size: data.length, records: data.toString().trimEnd().split('\n').length - 1, sha256: createHash('sha256').update(data).digest('hex') })),
  })));
  const local = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const filename = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(data), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(20, 4);
    directory.writeUInt16LE(20, 6);
    directory.writeUInt32LE(crc32(data), 16);
    directory.writeUInt32LE(data.length, 20);
    directory.writeUInt32LE(data.length, 24);
    directory.writeUInt16LE(filename.length, 28);
    directory.writeUInt32LE(offset, 42);
    local.push(header, filename, data);
    central.push(directory, filename);
    offset += header.length + filename.length + data.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.size, 8);
  end.writeUInt16LE(files.size, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

for (const [existing, expected] of [[[], '4'], [['4'], '40001'], [['4', '40001'], '40002']]) {
  test(`preview uses target IDs ${existing.join(',')} and plans ${expected}`, async () => {
    const service = new BiostarService();
    const queries = [];
    service.biostarConnect = async () => ({ request: () => ({ query: async sql => {
      queries.push(sql);
      assert.match(sql, /^SELECT /);
      return { recordset: sql.includes('dbo.T_USR') ? existing.map(USRID => ({ USRID })) : [] };
    } }) });
    const job = service.createJob('fixture', 'fixture-target');
    await service.parsePackage(job.id, packageZip());
    assert.equal(job.status, 'READY');
    assert.ok(queries.some(sql => sql.includes('dbo.T_USR')));
    assert.equal(job.preview.users[0].targetUsrId, expected);
    assert.equal(job.parsed.users[0].targetUsrId, expected);
    assert.equal(job.preview.changedCount, expected === '4' ? 0 : 1);
  });
}

test('index columns preserve bigint values, blank or missing becomes null; USRIDORD stays ignored', async () => {
  const parse = async values => {
    const service = new BiostarService();
    service.biostarConnect = async () => ({ request: () => ({ query: async () => ({ recordset: [] }) }) });
    const job = service.createJob('fixture', 'fixture-target');
    await service.parsePackage(job.id, packageZip(values));
    assert.equal(job.status, 'READY');
    return job.parsed.users[0];
  };
  const missing = await parse(null);
  assert.equal(missing.idxUsrId, null);
  assert.equal(missing.idxUsrIdNum, null);
  assert.deepEqual(await parse(['', ' ']), missing);
  assert.deepEqual(await parse(['\\N', '\\N']), missing);
  const filled = await parse(['333000', '3000']);
  assert.equal(filled.idxUsrId, '333000');
  assert.equal(filled.idxUsrIdNum, '3000');
  const limits = await parse(['9223372036854775807', '-9223372036854775808']);
  assert.equal(limits.idxUsrId, '9223372036854775807');
  assert.equal(limits.idxUsrIdNum, '-9223372036854775808');
  const zero = await parse(['0', '0']);
  assert.equal(zero.idxUsrId, '0');
  assert.equal(zero.idxUsrIdNum, '0');
  for (const invalid of ['abc', '1.5', '9223372036854775808']) await assert.rejects(parse([invalid, '0']), /IDXUSRID/);
  assert.equal('usrIdOrd' in filled, false);
  const insert = BiostarService.prototype.startImport.toString();
  assert.doesNotMatch(insert, /USRIDORD/);
  assert.match(insert, /cols.push\('IDXUSRID', 'IDXUSRIDNUM'\)/);
  assert.match(insert, /vals.push\(u.idxUsrId \?\? null, u.idxUsrIdNum \?\? null\)/);
});

function mergeTarget() {
  return {
    users: [{ USRUID: 90, USRID: '900', NM: 'Fixture', DEL: 'N', ISUSRGR: 'N' }],
    fingerprints: [{ USRUID: 90, FNGPIDX: 0, TMPL0: Buffer.from('a'), TMPL1: Buffer.from('b') }],
    cards: [{ CRDUID: 80, CRDCSN: 'EXISTING' }],
    relations: [{ USRUID: 90, CRDUID: 80, CRDCSN: 'EXISTING', IDX: 0 }],
  };
}

function targetQuery(target, text) {
  if (text.startsWith('SELECT USRID')) return { recordset: target.users };
  if (text.startsWith('SELECT TMPL0')) return { recordset: target.fingerprints };
  if (text.includes('dbo.T_USRCRD')) return { recordset: target.relations };
  if (text.startsWith('SELECT CRDCSN')) return { recordset: target.cards };
  throw Error(`Unexpected query: ${text}`);
}

const mergeFiles = {
  'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1006,0,N,YQ==,Yg==,,\n1006,1,N,Yw==,ZA==,,\n',
  'cards.csv': 'source_crd_uid,CRDTYPUID,CRDCSN,ASMUID,WGDFMUID,WGDFMTVER\n10,0,EXISTING,,,\n11,0,NEW,,,\n',
  'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n1006,10,0,,,,,,\n1006,11,1,,,,,,\n',
};

async function parseMerge(target = mergeTarget(), overrides = mergeFiles) {
  const service = new BiostarService();
  service.biostarConnect = async () => ({ request: () => ({ query: async text => targetQuery(target, text) }) });
  const job = service.createJob('merge-fixture', 'fixture-target');
  await service.parsePackage(job.id, packageZip(null, overrides));
  return { service, job, target };
}

async function withTransaction(target, run) {
  const sql = require('mssql');
  const originals = { begin: sql.Transaction.prototype.begin, commit: sql.Transaction.prototype.commit, rollback: sql.Transaction.prototype.rollback, query: sql.Request.prototype.query };
  const state = { inserts: [], committed: false, rolledBack: false };
  sql.Transaction.prototype.begin = async function () {};
  sql.Transaction.prototype.commit = async function () { state.committed = true; };
  sql.Transaction.prototype.rollback = async function () { state.rolledBack = true; };
  sql.Request.prototype.query = async function (text) {
    if (text.startsWith('SELECT')) {
      assert.ok(this.parent instanceof sql.Transaction);
      assert.match(text, /WITH \(UPDLOCK, HOLDLOCK\)/);
      return targetQuery(target, text);
    }
    if (text.startsWith('SET XACT_ABORT')) return { recordset: [] };
    assert.match(text, /^INSERT /, 'merge must never update/delete existing records');
    state.inserts.push({ text, params: Object.fromEntries(Object.entries(this.parameters).map(([key, p]) => [key, p.value])) });
    return { recordset: [{ newId: 200 + state.inserts.length }] };
  };
  try { await run(state); }
  finally {
    Object.assign(sql.Transaction.prototype, { begin: originals.begin, commit: originals.commit, rollback: originals.rollback });
    sql.Request.prototype.query = originals.query;
  }
}

test('unique exact name match merges new fingerprint and CSN into confirmed target UID only', async () => {
  const target = mergeTarget();
  target.users[0].NM = 'abcdefghijklmnopqrst';
  target.users.push({ ...target.users[0], NM: 'Unrelated', USRID: '901', USRUID: 91 });
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,ABCDEFGHIJKLMNOPQRST\n', // exact after normalization
    'fingerprints.csv': mergeFiles['fingerprints.csv'].replace('1006,0,N', '1006,2,N'), // identical pair, different index
  });
  const preview = job.preview.users[0];
  assert.equal(preview.status, 'Digabung');
  assert.equal(preview.targetUsrId, '900');
  assert.equal(preview.targetUsrUid, 90);
  assert.equal(preview.targetName, target.users[0].NM);
  assert.equal(job.preview.mergeCount, 1);
  assert.equal(job.preview.changedCount + job.preview.unchangedCount, 0);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 1, card: 1, relation: 1 });
  assert.deepEqual(job.parsed.fingerprints.map(f => f.fngpIdx), [1]);
  assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['NEW']);
  assert.equal(job.summary.fingerprintCount, 2);
  await assert.rejects(service.confirm(job.id, 1), /konfirmasi|persetujuan/i);
  await assert.rejects(service.confirm(job.id, 1, 'true'), /konfirmasi|boolean|persetujuan/i);
  await service.confirm(job.id, 1, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.ok(state.committed && !state.rolledBack);
    assert.equal(state.inserts.length, 3);
    assert.ok(!state.inserts.some(i => i.text.startsWith('INSERT INTO dbo.T_USR (')));
    const fp = state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_FNGPTMPL')).params;
    assert.deepEqual([fp.usrUid, fp.fngpIdx, fp.tml0.toString(), fp.tml1.toString()], [90, 1, 'c', 'd']);
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD')).params.usrUid, 90);
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_CRD')).params.crdCsn, 'NEW');
  });
});

test('near match below exact equality creates a new user instead of merging credentials', async () => {
  const target = mergeTarget();
  target.users[0].NM = 'abcdefghijklm';
  const { job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,abcdefghijkxy\n', // 11/13 characters match, not exact
  });
  assert.equal(job.preview.users[0].status, 'Tetap');
  assert.equal(job.preview.users[0].targetUsrId, '4');
  assert.equal(job.preview.mergeCount, 0);
});

test('exact name after normalization merges, differing case and spacing ignored', async () => {
  const target = mergeTarget();
  target.users[0].NM = '  Budi   Santoso ';
  const { job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,budi santoso\n',
  });
  assert.equal(job.preview.users[0].status, 'Digabung');
  assert.equal(job.preview.users[0].targetUsrUid, 90);
});

test('excluded users are never imported and their consents are not required', async () => {
  const target = mergeTarget();
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Fixture\n1007,5,New Guy\n',
  });
  assert.deepEqual(job.preview.users.map(u => u.status), ['Digabung', 'Tetap']);
  await assert.rejects(service.confirm(job.id, 1, false, false, ['nope']), /tidak ada di preview/i);
  await service.confirm(job.id, 1, false, false, ['1006']); // merge excluded: no merge consent needed
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    const users = state.inserts.filter(i => i.text.startsWith('INSERT INTO dbo.T_USR'));
    assert.equal(users.length, 1);
    assert.equal(users[0].params.u0, '5');
    assert.ok(!state.inserts.some(i => /T_FNGPTMPL|T_CRD|T_USRCRD/.test(i.text)));
    assert.ok(state.committed);
  });
});

test('new fingerprint alone on a free index is enough to merge', async () => {
  const { service, job, target } = await parseMerge(mergeTarget(), { 'fingerprints.csv': mergeFiles['fingerprints.csv'] });
  assert.equal(job.preview.users[0].status, 'Digabung');
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 1, card: 0, relation: 0 });
  await service.confirm(job.id, 1, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.ok(state.committed && !state.rolledBack);
    assert.equal(state.inserts.length, 1);
    assert.match(state.inserts[0].text, /^INSERT INTO dbo.T_FNGPTMPL/);
    assert.equal(state.inserts[0].params.usrUid, 90);
  });
});

test('all four occupied fingerprint slots skip user without blocking other users', async () => {
  const target = mergeTarget();
  target.fingerprints = [0, 1, 2, 3].map(FNGPIDX => ({ USRUID: 90, FNGPIDX, TMPL0: Buffer.from('x'), TMPL1: Buffer.from('y') }));
  const { service, job } = await parseMerge(target, {
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Fixture\n1007,5,Other\n',
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n'
      + [0, 1, 2, 3].map(i => `1006,${i},N,YQ==,Yg==,,\n`).join(''),
  });
  assert.deepEqual(job.preview.users.map(u => u.status), ['Dilewati', 'Tetap']);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 0, relation: 0 });
  assert.equal(job.status, 'READY');
  assert.deepEqual(job.parsed.fingerprints, []);
  assert.deepEqual(job.parsed.users.map(u => u.sourceUsrUid), ['1007']);
  await service.confirm(job.id, 1);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.ok(state.committed && !state.rolledBack);
    assert.equal(state.inserts.length, 1);
    assert.match(state.inserts[0].text, /^INSERT INTO dbo.T_USR \(/);
  });
});

test('merge and foreign fingerprint need separate approvals; duplicate and occupied slots stay skipped', async () => {
  const target = mergeTarget();
  target.fingerprints.push(
    { USRUID: 91, FNGPIDX: 3, TMPL0: Buffer.from('c'), TMPL1: Buffer.from('d') },
    { USRUID: 91, FNGPIDX: 4, TMPL0: Buffer.from('e'), TMPL1: Buffer.from('f') },
  );
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'fingerprints.csv': mergeFiles['fingerprints.csv'].replace('1006,0,N', '1006,2,N') + '1006,0,N,ZQ==,Zg==,,\n',
  });
  assert.equal(job.preview.users[0].status, 'Digabung');
  assert.deepEqual(job.preview.users[0].fingerprintConflicts, [{ slot: 1, owners: [91] }]);
  assert.deepEqual(job.parsed.fingerprints.map(f => f.fngpIdx), [1]);
  await assert.rejects(service.confirm(job.id, 1, true));
  await assert.rejects(service.confirm(job.id, 1, false, true));
  await service.confirm(job.id, 1, true, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.equal(state.inserts.length, 3);
    const fps = state.inserts.filter(i => i.text.includes('T_FNGPTMPL'));
    assert.deepEqual(fps.map(i => [i.params.usrUid, i.params.fngpIdx, i.params.tml0.toString()]), [[90, 1, 'c']]);
    assert.ok(state.committed && !state.rolledBack);
  });
});

function parseHendra(overrides = {}) {
  const target = mergeTarget();
  target.users[0].USRID = '4';
  target.fingerprints.push({ USRUID: null, FNGPIDX: 7, TMPL0: Buffer.from('c'), TMPL1: Buffer.from('d') });
  return parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Hendra\n',
    'cards.csv': mergeFiles['cards.csv'].replace('10,0,EXISTING,,,\n', ''),
    'user_cards.csv': mergeFiles['user_cards.csv'].replace('1006,10,0,,,,,,\n', ''),
    ...overrides,
  });
}

test('verified Hendra conflicts insert both fingerprints and card under new Diganti user only', async () => {
  const { service, job, target } = await parseHendra();
  const [u] = job.preview.users;
  assert.deepEqual([u.status, u.targetUsrId, u.fingerprintCount, u.csnCount], ['Diganti', '40001', 2, 1]);
  assert.deepEqual(u.fingerprintConflicts, [{ slot: 0, owners: [90] }, { slot: 1, owners: [null] }]);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 2, card: 1, relation: 1 });
  await assert.rejects(service.confirm(job.id, 1, true));
  for (const invalid of [false, 'true', 1, null, {}]) await assert.rejects(service.confirm(job.id, 1, false, invalid));
  assert.equal(job.status, 'READY');
  await service.confirm(job.id, 1, false, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    const inserted = table => state.inserts.filter(i => i.text.startsWith(`INSERT INTO dbo.${table}(`) || i.text.startsWith(`INSERT INTO dbo.${table} (`));
    const [user] = inserted('T_USR');
    assert.deepEqual([user.params.u0, user.params.u1], ['40001', 'Hendra']);
    const uid = 201 + state.inserts.indexOf(user);
    assert.deepEqual(inserted('T_FNGPTMPL').map(({ params: p }) => [p.usrUid, p.fngpIdx, p.tml0.toString(), p.tml1.toString()]), [[uid, 0, 'a', 'b'], [uid, 1, 'c', 'd']]);
    const [card] = inserted('T_CRD');
    assert.equal(card.params.crdCsn, 'NEW');
    const [rel] = inserted('T_USRCRD');
    assert.deepEqual([rel.params.usrUid, rel.params.crdUid], [uid, 201 + state.inserts.indexOf(card)]);
    assert.equal(state.inserts.length, 5);
    assert.ok(state.committed && !state.rolledBack);
  });
});

for (const [label, mutate] of [
  ['owner sets swap slots', fps => { [fps[0].USRUID, fps[1].USRUID] = [fps[1].USRUID, fps[0].USRUID]; }],
  ['another owner added', fps => fps.push({ ...fps[0], USRUID: 92 })],
  ['unknown owner resolved', fps => { fps[1].USRUID = 92; }],
  ['conflict disappears', fps => fps.pop()],
]) test(`Hendra approval invalid after ${label}; no writes`, async () => {
  const { service, job, target } = await parseHendra();
  await service.confirm(job.id, 1, false, true);
  mutate(target.fingerprints);
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id), /preview/i);
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

test('verified conflicts do not grant blanket approval for other slots', async () => {
  const { service, job, target } = await parseHendra({
    'fingerprints.csv': mergeFiles['fingerprints.csv'] + '1006,2,N,ZQ==,Zg==,,\n',
  });
  await service.confirm(job.id, 1, false, true);
  target.fingerprints.push({ USRUID: 90, FNGPIDX: 2, TMPL0: Buffer.from('e'), TMPL1: Buffer.from('f') });
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id), /preview/i);
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

test('verification cannot override two package users claiming same template pair', async () => {
  const target = mergeTarget();
  target.fingerprints.push({ USRUID: 90, FNGPIDX: 1, TMPL0: Buffer.from('c'), TMPL1: Buffer.from('d') });
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Hendra\n1007,5,Other\n',
    'fingerprints.csv': mergeFiles['fingerprints.csv'] + '1007,2,N,YQ==,Yg==,,\n',
  });
  assert.deepEqual(job.preview.users.map(u => u.fingerprintConflicts ?? []), [[{ slot: 1, owners: [90] }], []]);
  await service.confirm(job.id, 1, false, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    const fps = state.inserts.filter(i => i.text.includes('T_FNGPTMPL'));
    assert.deepEqual(fps.map(i => i.params.tml0.toString()), ['c']);
    assert.ok(state.committed);
  });
});

test('mixed new and merged users preserve credential identity mapping', async () => {
  const { service, job, target } = await parseMerge(mergeTarget(), {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Fixture\n1007,900,Other\n',
    'fingerprints.csv': mergeFiles['fingerprints.csv'] + '1007,0,N,ZQ==,Zg==,,\n',
  });
  assert.deepEqual(job.preview.users.map(u => u.status), ['Digabung', 'Diganti']);
  assert.equal(job.preview.users[1].targetUsrId, '9000001');
  await service.confirm(job.id, 1, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.equal(state.inserts.filter(i => i.text.startsWith('INSERT INTO dbo.T_USR (')).length, 1);
    const fps = state.inserts.filter(i => i.text.startsWith('INSERT INTO dbo.T_FNGPTMPL'));
    assert.equal(fps.length, 2);
    const owner = template => fps.find(fp => fp.params.tml0.toString() === template).params.usrUid;
    const userInsert = state.inserts.findIndex(i => i.text.startsWith('INSERT INTO dbo.T_USR ('));
    assert.equal(owner('e'), 201 + userInsert);
    assert.equal(owner('c'), 90);
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD')).params.usrUid, 90);
    assert.ok(state.committed);
  });
});

test('normalized name matches; existing owner with only duplicate credentials skips', async () => {
  const { job } = await parseMerge(mergeTarget(), {
    'users.csv': 'source_usr_uid,USRID,NM\n1,4, fIXtURe \n2,5,Other\n3,6,Third\n',
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1,7,N,YQ==,Yg==,,\n',
    'cards.csv': mergeFiles['cards.csv'].replace('11,0,NEW,,,\n', ''),
    'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n1,10,7,,,,,,\n',
  });
  assert.deepEqual(job.preview.users.map(u => u.status), ['Dilewati', 'Tetap', 'Tetap']);
  assert.equal(job.preview.mergeCount, 0);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 0, relation: 0 });
  const all = await parseMerge(mergeTarget(), {});
  assert.equal(all.job.status, 'READY');
  assert.equal(all.job.preview.users[0].status, 'Dilewati');
  await assert.rejects(all.service.confirm(all.job.id, 1, true), /Tidak ada/);
});

for (const [label, mutate] of [
  ['ambiguous name despite exact match', t => t.users.push({ ...t.users[0], NM: 'Fixture', USRUID: 91, USRID: '901' })],
  ['inactive user', t => { t.users[0].DEL = 'Y'; }],
  ['group user', t => { t.users[0].ISUSRGR = 'Y'; }],
  ['invalid identity', t => { t.users[0].USRUID = null; }],
  ['zero UID', t => { t.users[0].USRUID = 0; }],
  ['fractional UID', t => { t.users[0].USRUID = 90.5; }],
  ['missing USRID', t => { t.users[0].USRID = null; }],
  ['duplicate UID', t => t.users.push({ ...t.users[0], USRID: '901', NM: 'Different' })],
  ['duplicate USRID', t => t.users.push({ ...t.users[0], USRUID: 91, NM: 'Different' })],
]) test(`unsafe target skips whole user and preserves shared cards for safe user: ${label}`, async () => {
  const target = mergeTarget();
  mutate(target);
  const skipped = await parseMerge(target);
  assert.equal(skipped.job.status, 'READY');
  assert.equal(skipped.job.preview.users[0].status, 'Dilewati');
  assert.deepEqual(skipped.job.parsed.users, []);
  assert.deepEqual(skipped.job.parsed.fingerprints, []);
  assert.deepEqual(skipped.job.parsed.cards, []);
  assert.deepEqual(skipped.job.parsed.relations, []);
  await assert.rejects(skipped.service.confirm(skipped.job.id, 1, true), /Tidak ada|semua user dilewati/);
  skipped.job.status = 'QUEUED';
  await withTransaction(target, async state => {
    await assert.rejects(skipped.service.startImport(skipped.job.id));
    assert.equal(state.inserts.length, 0);
    assert.equal(state.committed, false);
  });
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Fixture\n1007,5,Other\n',
    'cards.csv': mergeFiles['cards.csv'] + '12,0,UNSAFE_ONLY,,,\n',
    'user_cards.csv': mergeFiles['user_cards.csv'] + '1006,12,2,,,,,,\n1007,11,0,,,,,,\n',
  });
  assert.equal(job.status, 'READY');
  assert.deepEqual(job.preview.users.map(u => u.status), ['Dilewati', 'Tetap']);
  assert.ok(job.preview.users[0].reason);
  assert.deepEqual(job.parsed.users.map(u => u.sourceUsrUid), ['1007']);
  assert.deepEqual(job.parsed.fingerprints, []);
  assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['NEW']);
  assert.deepEqual(job.parsed.relations.map(r => r.sourceUsrUid), ['1007']);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 1, relation: 1 });
  await service.confirm(job.id, 1);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.equal(state.inserts.length, 3);
    assert.ok(state.committed && !state.rolledBack);
    const userInsert = state.inserts.findIndex(i => i.text.startsWith('INSERT INTO dbo.T_USR ('));
    assert.ok(userInsert >= 0);
    assert.equal(state.inserts[userInsert].params.u1, 'Other');
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_CRD')).params.crdCsn, 'NEW');
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD')).params.usrUid, 201 + userInsert);
  });
});

for (const [label, mutate] of [
  ['same-owner CSN', () => {}],
  ['foreign CSN', t => { t.relations[0].USRUID = 91; }],
  ['unassigned CSN', t => { t.relations = []; }],
  ['shared CSN with foreign user', t => t.relations.push({ ...t.relations[0], USRUID: 91 })],
]) test(`existing CSN skips without ownership move; other new card merges: ${label}`, async () => {
  const target = mergeTarget();
  mutate(target);
  const before = structuredClone(target);
  const { service, job } = await parseMerge(target, {
    'cards.csv': mergeFiles['cards.csv'], 'user_cards.csv': mergeFiles['user_cards.csv'],
  });
  assert.equal(job.status, 'READY');
  assert.equal(job.preview.users[0].status, 'Digabung');
  assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['NEW']);
  assert.deepEqual(job.parsed.relations.map(r => r.sourceCrdUid), ['11']);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 1, relation: 1 });
  await assert.rejects(service.confirm(job.id, 1, false), /konfirmasi|persetujuan/i);
  await service.confirm(job.id, 1, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.equal(state.inserts.length, 2);
    assert.ok(state.committed && !state.rolledBack);
    const cardIndex = state.inserts.findIndex(i => i.text.startsWith('INSERT INTO dbo.T_CRD'));
    assert.equal(state.inserts[cardIndex].params.crdCsn, 'NEW');
    const relation = state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD'));
    assert.equal(relation.params.usrUid, 90);
    assert.equal(relation.params.crdUid, 201 + cardIndex);
    assert.notEqual(relation.params.crdUid, 80);
  });
  assert.deepEqual(structuredClone(target), before);
});

test('occupied card IDX skips that card and relation while preserving another new CSN', async () => {
  const target = mergeTarget();
  target.relations.push({ USRUID: 90, CRDUID: 81, CRDCSN: 'OTHER', IDX: 1 });
  target.cards.push({ CRDUID: 81, CRDCSN: 'OTHER' });
  const { service, job } = await parseMerge(target, {
    'cards.csv': mergeFiles['cards.csv'] + '12,0,SAFE,,,\n',
    'user_cards.csv': mergeFiles['user_cards.csv'] + '1006,12,2,,,,,,\n',
  });
  assert.equal(job.status, 'READY');
  assert.equal(job.preview.users[0].status, 'Digabung');
  assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['SAFE']);
  assert.deepEqual(job.parsed.relations.map(r => [r.sourceCrdUid, r.idx]), [['12', 2]]);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 1, relation: 1 });
  await service.confirm(job.id, 1, true);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.ok(state.committed && !state.rolledBack);
    assert.equal(state.inserts.length, 2);
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_CRD')).params.crdCsn, 'SAFE');
    const relation = state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD'));
    assert.equal(relation.params.usrUid, 90);
    assert.equal(relation.params.idx, 2);
  });
});

for (const [label, mutate] of [
  ['target UID changed', t => { t.users[0].USRUID = 91; }],
  ['target USRID changed', t => { t.users[0].USRID = '901'; }],
  ['target removed', t => { t.users = []; }],
  ['target renamed below threshold', t => { t.users[0].NM = 'Renamed'; }],
  ['target renamed but still above threshold', t => { t.users[0].NM = 'Fixtura'; }],
  ['target deactivated', t => { t.users[0].DEL = 'Y'; }],
  ['name became ambiguous', t => t.users.push({ ...t.users[0], USRUID: 91, USRID: '901' })],
  ['previously skipped CSN moved', t => { t.relations[0].USRUID = 91; }],
  ['new CSN appeared on foreign user', t => {
    t.cards.push({ CRDUID: 81, CRDCSN: 'NEW' });
    t.relations.push({ USRUID: 91, CRDUID: 81, CRDCSN: 'NEW', IDX: 1 });
  }],
  ['new CSN appeared unassigned', t => t.cards.push({ CRDUID: 81, CRDCSN: 'NEW' })],
  ['new CSN appeared on same user', t => {
    t.cards.push({ CRDUID: 81, CRDCSN: 'NEW' });
    t.relations.push({ USRUID: 90, CRDUID: 81, CRDCSN: 'NEW', IDX: 1 });
  }],
  ['previously skipped CSN removed', t => { t.cards = []; t.relations = []; }],
  ['existing card IDX changed', t => { t.relations[0].IDX = 2; }],
  ['card slot occupied late', t => {
    t.cards.push({ CRDUID: 81, CRDCSN: 'OTHER' });
    t.relations.push({ USRUID: 90, CRDUID: 81, CRDCSN: 'OTHER', IDX: 1 });
  }],
]) test(`transaction refuses stale card merge: ${label}`, async () => {
  const { service, job, target } = await parseMerge(mergeTarget(), {
    'cards.csv': mergeFiles['cards.csv'], 'user_cards.csv': mergeFiles['user_cards.csv'],
  });
  await service.confirm(job.id, 1, true);
  mutate(target);
  await withTransaction(target, async state => {
    const newlyExisting = label === 'new CSN appeared on foreign user' || label === 'new CSN appeared unassigned';
    await assert.rejects(service.startImport(job.id), newlyExisting ? /Tidak ada user baru atau credential baru/ : /preview ulang/i);
    if (newlyExisting) assert.equal(job.preview.users[0].status, 'Dilewati');
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

test('merge execution cannot bypass explicit approval by queueing job', async () => {
  const { service, job, target } = await parseMerge();
  job.status = 'QUEUED';
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id));
    assert.equal(state.inserts.length, 0);
    assert.equal(state.committed, false);
  });
});

test('controller validates explicit merge confirmation boolean', async () => {
  const { BiostarImportController } = require('../dist/biostar.controller');
  const { biostarService } = require('../dist/biostar');
  const original = biostarService.confirm;
  const calls = [];
  biostarService.confirm = async (...args) => { calls.push(args); return {}; };
  try {
    const controller = new BiostarImportController();
    for (const field of ['confirmMerge', 'confirmFingerprintConflicts']) {
      for (const invalid of ['true', 1, null, {}]) await assert.rejects(controller.confirm('fixture', { revision: 1, [field]: invalid }));
    }
    assert.equal(calls.length, 0);
    await controller.confirm('fixture', { revision: 1, confirmMerge: true });
    await controller.confirm('fixture', { revision: 1, confirmFingerprintConflicts: true });
    assert.deepEqual(calls, [['fixture', 1, true, false, []], ['fixture', 1, false, true, []]]);
  } finally { biostarService.confirm = original; }
});

test('new user cannot become an unapproved merge during execution', async () => {
  const target = mergeTarget();
  target.users = [];
  target.fingerprints = [];
  target.cards = [];
  target.relations = [];
  const { service, job } = await parseMerge(target);
  assert.equal(job.preview.users[0].status, 'Tetap');
  await service.confirm(job.id, 1);
  target.users = mergeTarget().users;
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id), /preview ulang/i);
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

for (const [label, mutate] of [
  ['same-owner duplicate added', t => t.fingerprints.push({ USRUID: 90, FNGPIDX: 1, TMPL0: Buffer.from('c'), TMPL1: Buffer.from('d') })],
  ['previously skipped fingerprint moved', t => { t.fingerprints[0].USRUID = 91; }],
  ['fingerprint slot occupied late', t => t.fingerprints.push({ USRUID: 90, FNGPIDX: 1, TMPL0: Buffer.from('x'), TMPL1: Buffer.from('y') })],
  ['existing template changed', t => { t.fingerprints[0].TMPL0 = Buffer.from('changed'); }],
  ['all fingerprints removed', t => { t.fingerprints = []; }],
]) test(`matched owner fingerprint changes invalidate approved merge: ${label}`, async () => {
  const { service, job, target } = await parseMerge();
  await service.confirm(job.id, 1, true);
  mutate(target);
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id), /preview ulang/i);
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

test('foreign fingerprint appearing after confirmation blocks even safe CSN before writes', async () => {
  const { service, job, target } = await parseMerge();
  await service.confirm(job.id, 1, true);
  target.fingerprints.push({ USRUID: 91, FNGPIDX: 1, TMPL0: Buffer.from('c'), TMPL1: Buffer.from('d') });
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id), /preview/i);
    assert.equal(state.inserts.length, 0);
    assert.ok(state.rolledBack && !state.committed);
  });
});

test('multiple source users mapping to one target skip both whole users; safe user retains shared card', async () => {
  const { service, job, target } = await parseMerge(mergeTarget(), {
    'users.csv': 'source_usr_uid,USRID,NM\n1,4,Fixture\n2,5,Fixture\n3,6,Other\n',
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1,1,N,Yw==,ZA==,,\n2,2,N,ZQ==,Zg==,,\n',
    'cards.csv': 'source_crd_uid,CRDTYPUID,CRDCSN,ASMUID,WGDFMUID,WGDFMTVER\n10,0,SHARED,,,\n11,0,UNSAFE_ONLY,,,\n',
    'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n1,10,1,,,,,,\n2,11,2,,,,,,\n3,10,0,,,,,,\n',
  });
  assert.equal(job.status, 'READY');
  assert.deepEqual(job.preview.users.map(u => u.status), ['Dilewati', 'Dilewati', 'Tetap']);
  assert.deepEqual(job.parsed.users.map(u => u.sourceUsrUid), ['3']);
  assert.deepEqual(job.parsed.fingerprints, []);
  assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['SHARED']);
  assert.deepEqual(job.parsed.relations.map(r => r.sourceUsrUid), ['3']);
  assert.equal(job.preview.mergeCount, 0);
  await service.confirm(job.id, 1);
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.ok(state.committed && !state.rolledBack);
    assert.equal(state.inserts.length, 3);
    const userIndex = state.inserts.findIndex(i => i.text.startsWith('INSERT INTO dbo.T_USR ('));
    assert.ok(userIndex >= 0);
    assert.equal(state.inserts[userIndex].params.u1, 'Other');
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_CRD')).params.crdCsn, 'SHARED');
    assert.equal(state.inserts.find(i => i.text.startsWith('INSERT INTO dbo.T_USRCRD')).params.usrUid, 201 + userIndex);
  });
});

for (const idx of ['0', '\\N', '255']) test(`all skipped fingerprints leave READY preview with no work or writes: FNGPIDX ${idx}`, async () => {
  const { service, job, target } = await parseMerge(mergeTarget(), {
    'fingerprints.csv': `source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1006,${idx},N,Yw==,ZA==,,\n`,
  });
  assert.equal(job.status, 'READY');
  assert.equal(job.preview.users[0].status, 'Dilewati');
  assert.deepEqual(job.parsed.users, []);
  assert.deepEqual(job.parsed.fingerprints, []);
  assert.deepEqual(job.parsed.cards, []);
  assert.deepEqual(job.parsed.relations, []);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 0, card: 0, relation: 0 });
  await assert.rejects(service.confirm(job.id, 1, true), /Tidak ada|semua user dilewati/);
  job.status = 'QUEUED';
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id));
    assert.equal(state.inserts.length, 0);
    assert.equal(state.committed, false);
  });
});

test('existing and late CSNs skip individually; other new users retain credentials', async () => {
  const target = mergeTarget();
  const { service, job } = await parseMerge(target, {
    ...mergeFiles,
    'users.csv': 'source_usr_uid,USRID,NM\n1006,4,Hendra\n1007,5,Shared\n1008,6,Late\n',
    'cards.csv': mergeFiles['cards.csv'] + '12,0,LATE,,,\n',
    'user_cards.csv': mergeFiles['user_cards.csv'] + '1007,10,0,,,,,,\n1008,12,0,,,,,,\n',
  });
  assert.deepEqual(job.preview.users.map(u => u.status), ['Tetap', 'Dilewati', 'Tetap']);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 2, card: 2, relation: 2 });
  await service.confirm(job.id, 1, false, true);
  target.cards.push({ CRDUID: 81, CRDCSN: 'LATE' });
  await withTransaction(target, async state => {
    await service.startImport(job.id);
    assert.deepEqual(job.preview.users.map(u => u.status), ['Tetap', 'Dilewati', 'Dilewati']);
    assert.deepEqual(job.preview.credentialCount, { fingerprint: 2, card: 1, relation: 1 });
    assert.deepEqual(job.parsed.cards.map(c => c.crdCsn), ['NEW']);
    assert.equal(state.inserts.length, 5);
    assert.ok(state.committed && !state.rolledBack);
  });
});

test('fingerprint dedup compares ordered complete pairs, preserves null/empty and ignores empty pairs', async () => {
  const service = new BiostarService();
  service.biostarConnect = async () => ({ request: () => ({ query: async text => ({
    recordset: text.startsWith('SELECT TMPL0') ? [
      { TMPL0: Buffer.from('a'), TMPL1: Buffer.from('b') },
      { TMPL0: Buffer.from('c'), TMPL1: null },
      { TMPL0: null, TMPL1: Buffer.from('d') },
      { TMPL0: Buffer.alloc(0), TMPL1: Buffer.alloc(0) },
    ] : [],
  }) }) });
  const job = service.createJob('pairs', 'fixture-target');
  await service.parsePackage(job.id, packageZip(null, {
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n'
      + '1006,0,N,YQ==,Yg==,,\n' // identical pair
      + '1006,1,N,YQ==,Yw==,,\n' // only first slot matches
      + '1006,2,N,Yg==,YQ==,,\n' // swapped slots
      + '1006,3,N,Yw==,\\N,,\n' // null slot matches
      + '1006,4,N,Yw==,,,\n' // empty differs from null
      + '1006,5,N,\\N,ZA==,,\n'
      + '1006,6,N,,ZA==,,\n'
      + '1006,7,N,,,,\n' // no real template: never considered duplicate
      + '1006,8,N,\\N,\\N,,\n',
  }));
  assert.deepEqual(job.preview.users[0].fingerprintConflicts, [0, 3, 5].map(slot => ({ slot, owners: [null] })));
  assert.deepEqual(job.parsed.fingerprints.map(f => f.fngpIdx), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(job.preview.users[0].fingerprintCount, 9);
  assert.equal(job.parsed.users[0].fingerprintCount, 9);
});

test('users with only foreign fingerprints retain ID allocation; malformed data rejects before filtering', async () => {
  const service = new BiostarService();
  service.biostarConnect = async () => ({ request: () => ({ query: async text => ({
    recordset: text.startsWith('SELECT TMPL0') ? [{ TMPL0: Buffer.from('a'), TMPL1: Buffer.from('b') }]
      : text.startsWith('SELECT USRID') ? [{ USRID: '4' }]
      : [{ CRDCSN: 'EXISTING' }],
  }) }) });
  const job = service.createJob('allocation', 'fixture-target');
  await service.parsePackage(job.id, packageZip(null, {
    'users.csv': 'source_usr_uid,USRID,NM\n1,40001,Duplicate\n2,4,New\n',
    'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1,0,N,YQ==,Yg==,,\n',
  }));
  assert.deepEqual(job.preview.users.map(u => [u.status, u.targetUsrId]), [['Tetap', '40001'], ['Diganti', '40002']]);
  assert.deepEqual(job.preview.users[0].fingerprintConflicts, [{ slot: 0, owners: [null] }]);
  assert.deepEqual(job.preview.credentialCount, { fingerprint: 1, card: 0, relation: 0 });
  for (const [overrides, message] of [
    [{ 'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n999,0,N,YQ==,Yg==,,\n' }, /Fingerprint merujuk/],
    [{ 'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n1006,999,0,,,,,,\n' }, /Relasi merujuk/],
    [{ 'cards.csv': 'source_crd_uid,CRDTYPUID,CRDCSN,ASMUID,WGDFMUID,WGDFMTVER\n10,0,EXISTING,,,\n',
      'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n999,10,0,,,,,,\n' }, /Relasi merujuk/],
    [{ 'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1006,0,N,YQ==!,Yg==,,\n' }, /Base64/],
  ]) {
    const invalid = service.createJob('invalid', 'fixture-target');
    await assert.rejects(service.parsePackage(invalid.id, packageZip(null, overrides)), message);
    assert.equal(invalid.status, 'REJECTED');
  }
  service.biostarConnect = async () => ({ request: () => ({ query: async text => {
    if (text.startsWith('SELECT TMPL0')) throw Error('Fingerprint read denied');
    return { recordset: [] };
  } }) });
  const failed = service.createJob('read-failed', 'fixture-target');
  await assert.rejects(service.parsePackage(failed.id, packageZip()), /Fingerprint read denied/);
  assert.equal(failed.status, 'REJECTED');
});

for (const [overrides, message] of [
  [{ 'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n1006,0,N,YQ==!,Yg==,,\n' }, /Base64/],
  [{ 'fingerprints.csv': 'source_usr_uid,FNGPIDX,DUR,TMPL0,TMPL1,CHS,LSTMOD\n999,0,N,YQ==,Yg==,,\n' }, /Fingerprint merujuk/],
  [{ 'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n1006,999,0,,,,,,\n' }, /Relasi merujuk/],
  [{ 'user_cards.csv': 'source_usr_uid,source_crd_uid,IDX,ISSDDT,EXPDT,ISSDCNT,CRDMSK,PRDSTDT,PRDEDDT\n999,10,0,,,,,,\n' }, /Relasi merujuk/],
]) test(`exact-name skip policy still rejects malformed package: ${Object.keys(overrides)[0]} ${message}`, async () => {
  const { service, target } = await parseMerge();
  const job = service.createJob('invalid-merge', 'fixture-target');
  await assert.rejects(service.parsePackage(job.id, packageZip(null, { ...mergeFiles, ...overrides })), message);
  assert.equal(job.status, 'REJECTED');
  await assert.rejects(service.confirm(job.id, 1, true));
  await withTransaction(target, async state => {
    await assert.rejects(service.startImport(job.id));
    assert.equal(state.inserts.length, 0);
    assert.equal(state.committed, false);
  });
});

test('failed target query rejects preview instead of treating target as empty', async () => {
  const service = new BiostarService();
  service.biostarConnect = async () => ({ request: () => ({ query: async () => { throw Error('Fixture DB read failed'); } }) });
  const job = service.createJob('fixture', 'fixture-target');
  await assert.rejects(service.parsePackage(job.id, packageZip()), /Fixture DB read failed/);
  assert.equal(job.status, 'REJECTED');
  assert.equal(job.preview, null);
});

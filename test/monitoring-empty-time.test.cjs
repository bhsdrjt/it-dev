const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const sql = readFileSync(join(__dirname, '../sql/usp_MonitoringAnomali.sql'), 'utf8');
const block = sql.slice(sql.indexOf('/* 8.'), sql.indexOf('/* 9.'));

test('receipt loaded before paired active loading is a time warning scoped by loading date', () => {
  const receipt = sql.slice(sql.indexOf('/* 9.'), sql.indexOf('SELECT TOP (@Limit)'));
  assert.match(receipt, /'TIDAK_TIMBANG_MUAT_TERIMA',\s*'warning',\s*'time',\s*'Tidak timbang muat terima'/);
  assert.match(receipt, /ON d\.CTFinalDumpingTonnageID = l\.CTFinalDumpingTonnageID/);
  assert.match(receipt, /WHERE l\.dtDeletedAt IS NULL\s*AND d\.dtDeletedAt IS NULL\s*AND d\.dtLoaded < l\.dtLoaded\s*AND l\.dtLoaded >= @Mulai\s*AND l\.dtLoaded <\s*@Selesai/);
  for (const alias of ['l', 'd']) assert.ok(receipt.includes(`CONVERT(varchar(23), ${alias}.dtLoaded, 121)`));
  assert.match(receipt, /l\.CoalDeliveryNumber, l\.strEquipmentName, l\.EquipmentID,\s*l\.CTFinalLoadingTonnageID, l\.CTFinalDumpingTonnageID, l\.dtLoaded/);
  assert.doesNotMatch(receipt, /NOLOCK|DATEDIFF|d\.dtLoaded\s*<=|d\.dtEmpty/);
});

test('reused empty time compares the immediate active predecessor, including outside the window', () => {
  assert.match(block, /'TIDAK_TIMBANG_KOSONG_KIRIM',\s*'warning',\s*'time'/);
  const previous = block.match(/CROSS APPLY \(([\s\S]*?)\) AS prev/)[1];
  const query = previous.replace(/--[^\r\n]*/g, '');
  assert.match(query, /SELECT TOP \(1\) p\.CTFinalLoadingTonnageID, p\.CoalDeliveryNumber, p\.dtEmpty/);
  assert.match(query, /p\.EquipmentID = l\.EquipmentID/);
  assert.match(query, /p\.dtDeletedAt IS NULL/);
  assert.match(query, /p\.dtLoaded < l\.dtLoaded\s*OR \(p\.dtLoaded = l\.dtLoaded AND p\.CTFinalLoadingTonnageID < l\.CTFinalLoadingTonnageID\)/);
  assert.match(query, /ORDER BY p\.dtLoaded DESC, p\.CTFinalLoadingTonnageID DESC/);
  assert.doesNotMatch(query, /@Mulai|@Selesai|p\.dtEmpty\s*(?:=|IS|<|>)/);
  assert.match(block, /WHERE l\.dtDeletedAt IS NULL\s*AND l\.EquipmentID IS NOT NULL\s*AND l\.dtEmpty IS NOT NULL\s*AND l\.dtEmpty = prev\.dtEmpty\s*AND l\.dtLoaded >= @Mulai\s*AND l\.dtLoaded <\s*@Selesai/);
  assert.doesNotMatch(block, /NOLOCK|DATEDIFF/);
});

test('finding identifies current SK, previous SK and exact empty timestamp', () => {
  assert.match(block, /CONVERT\(varchar\(23\), l\.dtEmpty, 121\)/);
  assert.match(block, /prev\.CTFinalLoadingTonnageID/);
  assert.match(block, /prev\.CoalDeliveryNumber/);
  assert.match(block, /l\.CoalDeliveryNumber, l\.strEquipmentName, l\.EquipmentID,\s*l\.CTFinalLoadingTonnageID, l\.CTFinalDumpingTonnageID, l\.dtLoaded/);
  assert.match(sql, /@Kode\s+IS NULL OR code\s*= @Kode/);
  assert.match(sql, /@Kategori IS NULL OR category = @Kategori/);
});

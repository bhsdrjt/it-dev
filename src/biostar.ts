import { BadRequestException, Injectable, Logger, NotFoundException, OnModuleDestroy, ServiceUnavailableException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import sql from 'mssql';

// Ponytail: parser ZIP ini membaca seluruh arsip ke memori dengan batas ukuran.
// Tingkatkan ke streaming parser (node:zlib + central directory scan) saat paket besar menjadi risiko memori.
const ZIP_LOCAL = 0x04034b50;
const ZIP_CENTRAL = 0x02014b50;
const ZIP_EOCD = 0x06054b50;
const METHOD_STORED = 0;
const METHOD_DEFLATE = 8;
const MAX_ZIP_BYTES = 100 * 1024 * 1024; // 100 MB batas upload terkompresi.
const REQUIRED_FILES = ['users.csv', 'fingerprints.csv', 'cards.csv', 'user_cards.csv'] as const;
type RequiredFile = (typeof REQUIRED_FILES)[number];

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  dataOffset: number;
}

function readUInt32LE(buffer: Buffer, offset: number): number { return buffer.readUInt32LE(offset); }
function readUInt16LE(buffer: Buffer, offset: number): number { return buffer.readUInt16LE(offset); }

function parseZip(buffer: Buffer): ZipEntry[] {
  if (!buffer || buffer.length === 0) throw new BadRequestException('Berkas ZIP kosong atau tidak terbaca.');
  if (buffer.length > MAX_ZIP_BYTES) throw new BadRequestException('ZIP melebihi batas upload terkompresi.');
  // Tanda ZIP lokal harus diawali PK\x03\x04.
  if (buffer.length < 4 || readUInt32LE(buffer, 0) !== ZIP_LOCAL) {
    const head = buffer.subarray(0, Math.min(8, buffer.length)).toString('hex');
    throw new BadRequestException(`Berkas bukan ZIP yang valid (panjang ${buffer.length} byte, header ${head}).`);
  }
  let eocd = -1;
  const searchStart = Math.max(0, buffer.length - 65536 - 22);
  for (let i = buffer.length - 22; i >= searchStart; i--) {
    if (readUInt32LE(buffer, i) === ZIP_EOCD) { eocd = i; break; }
  }
  if (eocd === -1) throw new BadRequestException('Arsip ZIP rusak: end of central directory tidak ditemukan.');
  const cdOffset = readUInt32LE(buffer, eocd + 16);
  const cdSize = readUInt32LE(buffer, eocd + 12);
  const cdCount = readUInt16LE(buffer, eocd + 10);
  if (cdOffset + cdSize > buffer.length) throw new BadRequestException('Arsip ZIP rusak: central directory melebihi batas berkas.');
  const entries: ZipEntry[] = [];
  const seen = new Set<string>();
  let cursor = cdOffset;
  for (let i = 0; i < cdCount; i++) {
    const off = cursor;
    if (off + 46 > buffer.length) throw new BadRequestException('Arsip ZIP rusak: entri central directory tidak lengkap.');
    if (readUInt32LE(buffer, off) !== ZIP_CENTRAL) throw new BadRequestException('Arsip ZIP rusak: tanda central directory tidak valid.');
    const flag = readUInt16LE(buffer, off + 8);
    const method = readUInt16LE(buffer, off + 10);
    const crc32 = readUInt32LE(buffer, off + 16);
    const compressedSize = readUInt32LE(buffer, off + 20);
    const uncompressedSize = readUInt32LE(buffer, off + 24);
    const fnameLen = readUInt16LE(buffer, off + 28);
    const extraLen = readUInt16LE(buffer, off + 30);
    const commentLen = readUInt16LE(buffer, off + 32);
    const localHeaderOffset = readUInt32LE(buffer, off + 42);
    if (flag & 0x01) throw new BadRequestException('ZIP terenkripsi tidak didukung.');
    if (flag & 0x08) throw new BadRequestException('ZIP dengan data descriptor tidak didukung.');
    if (compressedSize === 0xFFFFFFFF || uncompressedSize === 0xFFFFFFFF) throw new BadRequestException('ZIP64 tidak didukung.');
    if (commentLen !== 0) throw new BadRequestException('Komentar entri ZIP tidak didukung.');
    const nameStart = off + 46;
    const nameEnd = nameStart + fnameLen;
    if (nameEnd > buffer.length) throw new BadRequestException('Arsip ZIP rusak: nama entri melebihi batas.');
    const name = buffer.toString('utf8', nameStart, nameEnd);
    if (name.includes('/') || name.includes('\\') || name === '.' || name === '..' || name.startsWith('.')) {
      throw new BadRequestException(`Nama entri tidak aman: ${name}.`);
    }
    if (seen.has(name)) throw new BadRequestException(`Entri duplikat dalam ZIP: ${name}.`);
    seen.add(name);
    if (localHeaderOffset + 30 > buffer.length) throw new BadRequestException('Arsip ZIP rusak: offset header lokal di luar batas.');
    if (readUInt32LE(buffer, localHeaderOffset) !== ZIP_LOCAL) throw new BadRequestException('Arsip ZIP rusak: tanda header lokal tidak valid.');
    const lfnameLen = readUInt16LE(buffer, localHeaderOffset + 26);
    const lextraLen = readUInt16LE(buffer, localHeaderOffset + 28);
    if (lfnameLen !== fnameLen) throw new BadRequestException(`Panjang nama entri tidak cocok: ${name}.`);
    const dataOffset = localHeaderOffset + 30 + lfnameLen + lextraLen;
    if (dataOffset + compressedSize > buffer.length) throw new BadRequestException(`Data entri melebihi batas berkas: ${name}.`);
    entries.push({ name, method, compressedSize, uncompressedSize, crc32, dataOffset });
    cursor = nameEnd + extraLen + commentLen;
  }
  return entries;
}

function extractEntry(buffer: Buffer, entry: ZipEntry): Buffer {
  const data = buffer.subarray(entry.dataOffset, entry.dataOffset + entry.compressedSize);
  if (entry.method === METHOD_STORED) return data;
  if (entry.method === METHOD_DEFLATE) {
    try { return require('node:zlib').inflateRawSync(data); } catch { throw new BadRequestException(`Gagal dekompresi entri: ${entry.name}.`); }
  }
  throw new BadRequestException(`Metode kompresi tidak didukung untuk ${entry.name}.`);
}

// ---------- CSV parser (RFC4180, tanpa Split(',') mentah) ----------

function parseCsv(text: string): { header: string[]; rows: string[][] } {
  const rows: string[][] = [];
  let header: string[] | null = null;
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  let i = 0;
  const n = text.length;
  const pushField = () => { row.push(field); field = ''; };
  const pushRow = () => { rows.push(row); row = []; };
  while (i < n) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '\"') {
        if (i + 1 < n && text[i + 1] === '\"') { field += '\"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '\"') { inQuotes = true; i++; continue; }
    if (ch === ',') { pushField(); i++; continue; }
    if (ch === '\r') {
      if (i + 1 < n && text[i + 1] === '\n') i++;
      pushField(); pushRow(); i++; continue;
    }
    if (ch === '\n') { pushField(); pushRow(); i++; continue; }
    field += ch; i++;
  }
  if (field || row.length) { pushField(); pushRow(); }
  if (rows.length === 0) throw new BadRequestException('CSV kosong atau tidak memiliki header.');
  header = rows[0];
  rows.shift();
  // Tolak header duplikat.
  const dupes = header.filter((v, i) => header.indexOf(v) !== i);
  if (dupes.length) throw new BadRequestException(`CSV: header duplikat ${JSON.stringify(dupes)}.`);
  return { header, rows };
}

function colIndex(header: string[], name: string, file: string): number {
  const idx = header.indexOf(name);
  if (idx === -1) throw new BadRequestException(`${file}: kolom '${name}' tidak ditemukan pada header (${JSON.stringify(header)}).`);
  return idx;
}

function bigintOrNull(value: string | null): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (!/^[+-]?\d+$/.test(text)) throw new BadRequestException('IDXUSRID/IDXUSRIDNUM harus bilangan bulat atau kosong.');
  const number = BigInt(text);
  if (number < -9223372036854775808n || number > 9223372036854775807n) {
    throw new BadRequestException('IDXUSRID/IDXUSRIDNUM melebihi rentang SQL bigint.');
  }
  return number.toString();
}

function getCell(row: string[], index: number, file: string, rowNo: number): string | null {
  const value = row[index];
  if (value === undefined) throw new BadRequestException(`${file} baris ${rowNo}: kolom ke-${index + 1} hilang.`);
  if (value === '\\N') return null;
  return decodeBackslash(value, file, rowNo);
}

function decodeBackslash(value: string, file: string, rowNo: number): string {
  let result = '';
  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (ch === '\\') {
      const next = value[i + 1];
      if (next === '\\') { result += '\\'; i++; continue; }
      throw new BadRequestException(`${file} baris ${rowNo}: escape backslash tidak valid '${ch}${next ?? ''}'.`);
    }
    result += ch;
  }
  return result;
}

// ---------- Manifest ----------

interface ManifestFile {
  name: string;
  size: number;
  records: number;
  sha256: string;
}

interface Manifest {
  format_version: string;
  schema_contract_id: string;
  package_id: string;
  exported_at_utc: string;
  exporter_version: string;
  source: string;
  selection_summary: unknown;
  dependencies: unknown;
  files: ManifestFile[];
  totals: unknown;
}

function parseManifest(text: string): Manifest {
  let data: unknown;
  try { data = JSON.parse(text); } catch { throw new BadRequestException('manifest.json bukan JSON valid.'); }
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new BadRequestException('manifest.json harus objek JSON.');
  const m = data as Record<string, unknown>;
  const required = ['format_version', 'schema_contract_id', 'package_id', 'exported_at_utc', 'exporter_version', 'files', 'totals'];
  for (const key of required) {
    if (!(key in m)) throw new BadRequestException(`manifest.json: field wajib '${key}' hilang.`);
  }
  // source / selection_summary / dependencies boleh berada di export_context (format exporter asli).
  const exportContext = m.export_context && typeof m.export_context === 'object' && !Array.isArray(m.export_context)
    ? (m.export_context as Record<string, unknown>)
    : {};
  if (!('source' in m)) m.source = exportContext.source ?? null;
  if (!('selection_summary' in m)) m.selection_summary = exportContext.selection_summary ?? null;
  if (!('dependencies' in m)) m.dependencies = exportContext.dependencies ?? null;
  for (const key of ['source', 'selection_summary', 'dependencies']) {
    if (!(key in m)) throw new BadRequestException(`manifest.json: field wajib '${key}' hilang.`);
  }
  if (!Array.isArray(m.files) || m.files.length !== 4) throw new BadRequestException('manifest.json: files harus tepat 4 entri CSV.');
  for (const f of m.files as unknown[]) {
    if (!f || typeof f !== 'object') throw new BadRequestException('manifest.json: entri files harus objek.');
    const ff = f as Record<string, unknown>;
    for (const key of ['name', 'sha256']) {
      if (!(key in ff)) throw new BadRequestException(`manifest.json: entri files missing '${key}'.`);
    }
    if (typeof ff.name !== 'string' || !REQUIRED_FILES.includes(ff.name as RequiredFile)) {
      throw new BadRequestException(`manifest.json: nama file '${String(ff.name)}' tidak diizinkan.`);
    }
    // Terima size/size_bytes dan records/record_count (format exporter bervariasi).
    const size = ff.size ?? ff.size_bytes;
    const records = ff.records ?? ff.record_count;
    if (typeof size !== 'number' || !Number.isFinite(size) || size < 0) throw new BadRequestException('manifest.json: size harus angka.');
    if (typeof records !== 'number' || !Number.isFinite(records) || records < 0) throw new BadRequestException('manifest.json: records harus angka.');
    if (typeof ff.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(ff.sha256)) throw new BadRequestException('manifest.json: sha256 harus heksadesimal 64 karakter.');
    (ff as Record<string, unknown>).size = size;
    (ff as Record<string, unknown>).records = records;
  }
  const names = (m.files as ManifestFile[]).map(f => f.name);
  for (const requiredName of REQUIRED_FILES) {
    if (!names.includes(requiredName)) throw new BadRequestException(`manifest.json: file wajib '${requiredName}' tidak tercantum.`);
  }
  return m as unknown as Manifest;
}

// ---------- Suffix allocator (PRD §9) ----------

// Nomor pengganti: minimal 4 digit, disatukan langsung dengan ID sumber (tanpa strip, tanpa nol di depan pada angka pengganti).
// Contoh keputusan tim: 3 -> 30001, 30001 -> 30002. ID sumber yang sudah ada angka tetap teks utuh.
function padMin4(n: number): string { return String(n).padStart(4, '0'); }

export function planUserIds(sources: string[], existing: Set<string>): Map<string, string> {
  const reserved = new Set(existing);
  const plan = new Map<string, string>();
  for (const source of sources) {
    if (!reserved.has(source)) { plan.set(source, source); reserved.add(source); }
  }
  for (const source of sources) {
    if (plan.has(source)) continue;
    let n = 1;
    let candidate = `${source}${padMin4(n)}`;
    while (reserved.has(candidate)) { n++; candidate = `${source}${padMin4(n)}`; }
    plan.set(source, candidate);
    reserved.add(candidate);
  }
  return plan;
}

// ---------- Parsed package ----------

export type ImportUser = {
  sourceUsrUid: string;
  sourceUsrId: string;
  targetUsrId: string;
  targetUsrUid?: number;
  status: 'Tetap' | 'Diganti' | 'Digabung' | 'Diblokir' | 'Dilewati';
  fingerprintCount: number;
  csnCount: number;
  // Profil T_USR (diisi dari CSV bila tersisa, null jika tidak ada -> default DB).
  nm: string | null;
  department: string | null;
  title: string | null;
  pwSta: number | null;
  del: string | null;
  isUsrGr: string | null;
  lgnId: string | null;
  pin: string | null;
  usrGrUid: number | null;
  permUid: number | null;
  lstMod: number | null;
  createDt: Date | null;
  idxUsrId: string | null;
  idxUsrIdNum: string | null;
  userIp: string | null;
};

export type ImportFingerprint = {
  sourceUsrUid: string;
  fngpIdx: number | null;
  dur: string | null;
  tml0: Buffer | null;
  tml1: Buffer | null;
  chs: string | null;
  lstmod: string | null;
};

export type ImportCard = {
  sourceCrdUid: string;
  crdTypUid: number | null;
  crdCsn: string;
  asmUid: number | null;
  wgdfmUid: number | null;
  wgdfmTver: number | null;
};

export type ImportRelation = {
  sourceUsrUid: string;
  sourceCrdUid: string;
  idx: number | null;
  issddt: Date | null;
  expdt: Date | null;
  issdcnt: number | null;
  crdmsk: number | null;
  prdstdt: Date | null;
  prdeddt: Date | null;
};

export type ParsedPackage = {
  users: ImportUser[];
  fingerprints: ImportFingerprint[];
  cards: ImportCard[];
  relations: ImportRelation[];
  summary: ImportSummary;
  preview: ImportPreview;
};

export type JobStatus =
  | 'UPLOADED' | 'VALIDATING' | 'REJECTED' | 'READY' | 'QUEUED' | 'IMPORTING'
  | 'PREVIEW_STALE' | 'CANCELLING' | 'CANCELLED' | 'FAILED' | 'COMMITTED' | 'RECONCILIATION_REQUIRED';

export type ImportJob = {
  id: string;
  packageId: string;
  target: string;
  status: JobStatus;
  revision: number;
  summary: ImportSummary | null;
  preview: ImportPreview | null;
  confirmError: string | null;
  createdAt: Date;
  updatedAt: Date;
  cancelled: boolean;
  parsed?: ParsedPackage;
  // Original references retain validation and counts after skipped credentials are filtered.
  original?: ParsedPackage;
  mergeState?: Record<string, string>;
  approvedTargets?: { sourceUsrUid: string; targetUsrId: string; targetUsrUid?: number }[];
};

export type ImportSummary = {
  packageId: string;
  formatVersion: string;
  exporterVersion: string;
  exportedAtUtc: string;
  source: string;
  userCount: number;
  fingerprintCount: number;
  cardCount: number;
  relationCount: number;
  usersWithoutCredential: number;
};

export type PreviewUser = {
  sourceUsrUid: string;
  sourceUsrId: string;
  name: string | null;
  targetUsrId: string;
  targetUsrUid?: number;
  status: 'Tetap' | 'Diganti' | 'Digabung' | 'Diblokir' | 'Dilewati';
  reason: string | null;
  fingerprintCount: number;
  csnCount: number;
};

export type ImportPreview = {
  revision: number;
  users: PreviewUser[];
  changedCount: number;
  unchangedCount: number;
  mergeCount: number;
  credentialCount: { fingerprint: number; card: number; relation: number };
};

function templateBuffer(value: string | null): Buffer | null {
  if (value === null) return null;
  const data = Buffer.from(value, 'base64');
  if (data.toString('base64') !== value) throw new BadRequestException('fingerprints.csv: template harus Base64 valid (kanonis).');
  return data;
}

function fingerprintKey(tml0: Buffer | null, tml1: Buffer | null): string | null {
  // ponytail: exact ordered template pair, not biometric matching; use a verified BioStar SDK for scan equivalence.
  if (!tml0?.length && !tml1?.length) return null;
  return JSON.stringify([tml0?.toString('base64') ?? null, tml1?.toString('base64') ?? null]);
}

type ExistingData = {
  usrIds: Set<string>;
  crdCsns: Set<string>;
  fingerprintKeys: Set<string>;
  users: { USRID: string | null; NM: string | null; USRUID: number | null; DEL: string | null; ISUSRGR: string | null }[];
  fingerprints: { USRUID: number | null; FNGPIDX: number | null; TMPL0: Buffer | null; TMPL1: Buffer | null }[];
  cards: { CRDUID: number | null; CRDCSN: string | null }[];
  relations: { USRUID: number | null; CRDUID: number | null; IDX: number | null }[];
};

function validUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function copyPackage(parsed: ParsedPackage): ParsedPackage {
  return { ...parsed, users: parsed.users.map(u => ({ ...u })), fingerprints: [...parsed.fingerprints], cards: [...parsed.cards], relations: [...parsed.relations],
    preview: { ...parsed.preview, users: parsed.preview.users.map(u => ({ ...u })) } };
}

function mergeState(existing: ExistingData, uid: number): string {
  // ponytail: target card changes require a new preview; fingerprints never participate in merges.
  const cards = existing.relations.filter(r => r.USRUID === uid)
    .map(r => JSON.stringify([r.CRDUID, r.IDX, existing.cards.filter(c => c.CRDUID === r.CRDUID).map(c => c.CRDCSN).sort()])).sort();
  return sha256(Buffer.from(JSON.stringify(cards)));
}

function skipExistingCredentials(parsed: ParsedPackage, existing: ExistingData, previous?: ParsedPackage): void {
  const { crdCsns, fingerprintKeys } = existing;
  const skipped = new Set<string>();
  const nameUsers = new Set<string>();
  const mergeUsers = new Set<string>();
  const occupiedRelations = new Set<ImportRelation>();
  const previews = new Map(parsed.preview.users.map(u => [u.sourceUsrUid, u]));
  const priorUsers = previous && new Set(previous.users.map(u => u.sourceUsrUid));
  const linkedCards = new Set(parsed.relations.map(r => r.sourceCrdUid));
  const cards = new Map(parsed.cards.map(c => [c.sourceCrdUid, c]));
  const skip = (u: ImportUser, reason: string) => {
    skipped.add(u.sourceUsrUid);
    const preview = previews.get(u.sourceUsrUid)!;
    preview.status = 'Dilewati';
    preview.reason = preview.reason ? `${preview.reason} ${reason}` : reason;
  };
  const targets = new Map<number, ImportUser>();
  for (const u of parsed.users) {
    const preview = previews.get(u.sourceUsrUid)!;
    if (priorUsers && !priorUsers.has(u.sourceUsrUid)) {
      skipped.add(u.sourceUsrUid);
      Object.assign(preview, previous!.preview.users.find(p => p.sourceUsrUid === u.sourceUsrUid));
      continue;
    }
    // Exact name comparison includes case and spaces; no fuzzy or normalized identity matching.
    const candidates = u.nm?.trim() ? existing.users.filter(t => t.NM === u.nm) : [];
    if (candidates.length) nameUsers.add(u.sourceUsrUid);
    if (!u.sourceUsrUid.trim() || !u.sourceUsrId.trim()) {
      skip(u, 'Identitas source_usr_uid/USRID kosong atau tidak valid.');
      continue;
    }
    if (!candidates.length) continue;
    if (candidates.length !== 1) {
      skip(u, 'Nama sama persis ambigu: lebih dari satu user tujuan.');
      continue;
    }
    const target = candidates[0];
    if (!validUid(target.USRUID) || typeof target.USRID !== 'string' || !target.USRID.trim()
      || existing.users.filter(t => t.USRUID === target.USRUID || t.USRID === target.USRID).length !== 1) {
      skip(u, 'Identitas USRUID/USRID user tujuan hilang, ambigu, atau tidak valid.');
      continue;
    }
    if (target.DEL !== 'N' || target.ISUSRGR !== 'N') {
      skip(u, 'User tujuan tidak aktif (DEL harus N dan ISUSRGR harus N).');
      continue;
    }
    u.targetUsrUid = preview.targetUsrUid = target.USRUID;
    u.targetUsrId = preview.targetUsrId = target.USRID;
    preview.status = 'Digabung';
    mergeUsers.add(u.sourceUsrUid);
    const prior = targets.get(target.USRUID);
    if (prior) {
      skip(prior, 'Beberapa user paket mengarah ke USRUID tujuan yang sama.');
      skip(u, 'Beberapa user paket mengarah ke USRUID tujuan yang sama.');
    }
    targets.set(target.USRUID, u);
    if (existing.relations.some(r => r.USRUID === target.USRUID && (!validUid(r.CRDUID)
      || r.IDX === null || !Number.isInteger(r.IDX) || r.IDX < 0 || r.IDX > 2147483647
      || existing.cards.filter(c => c.CRDUID === r.CRDUID).length !== 1
      || !existing.cards.some(c => c.CRDUID === r.CRDUID && typeof c.CRDCSN === 'string' && c.CRDCSN.trim())))) {
      skip(u, 'Relasi kartu tujuan memiliki CSN kosong, IDX atau identitas kartu tidak valid.');
    }
  }
  // Rechecks only remove data; skipped users, fingerprints, cards and relations never return.
  if (previous) {
    parsed.fingerprints = parsed.fingerprints.filter(f => previous.fingerprints.includes(f));
    parsed.relations = parsed.relations.filter(r => previous.relations.includes(r));
    parsed.cards = parsed.cards.filter(c => previous.cards.includes(c));
  }
  const existingCards = new Set(parsed.cards.filter(c => crdCsns.has(c.crdCsn)).map(c => c.sourceCrdUid));
  parsed.relations = parsed.relations.filter(r => {
    if (skipped.has(r.sourceUsrUid) || existingCards.has(r.sourceCrdUid)) return false;
    const uid = previews.get(r.sourceUsrUid)!.targetUsrUid;
    if (uid !== undefined && existing.relations.some(t => t.USRUID === uid && t.IDX === r.idx)) {
      occupiedRelations.add(r);
      return false;
    }
    return true;
  });
  // Validate only new card relations that could be appended, never ownership of an existing CSN.
  for (const u of parsed.users) {
    if (!mergeUsers.has(u.sourceUsrUid) || skipped.has(u.sourceUsrUid)) continue;
    const userRelations = parsed.relations.filter(r => r.sourceUsrUid === u.sourceUsrUid);
    for (const r of userRelations) {
      const card = cards.get(r.sourceCrdUid)!;
      if (r.idx === null || !Number.isInteger(r.idx) || r.idx < 0 || r.idx > 2147483647) {
        skip(u, 'IDX relasi kartu tidak valid; merge tidak boleh memetakan ulang slot.');
      }
      if (userRelations.some(t => t !== r && (t.idx === r.idx || cards.get(t.sourceCrdUid)!.crdCsn === card.crdCsn))) {
        skip(u, 'IDX atau CSN kartu duplikat dalam credential merge.');
      }
    }
  }
  const safeRelations = parsed.relations.filter(r => !skipped.has(r.sourceUsrUid));
  for (const u of parsed.users) {
    if (!mergeUsers.has(u.sourceUsrUid) || skipped.has(u.sourceUsrUid)) continue;
    if (safeRelations.some(r => r.sourceUsrUid === u.sourceUsrUid && safeRelations.some(t =>
      t.sourceUsrUid !== u.sourceUsrUid && cards.get(t.sourceCrdUid)!.crdCsn === cards.get(r.sourceCrdUid)!.crdCsn))) {
      skip(u, 'Kartu CSN juga dipakai user lain dalam paket.');
    }
  }
  parsed.fingerprints = parsed.fingerprints.filter(f => {
    if (skipped.has(f.sourceUsrUid) || nameUsers.has(f.sourceUsrUid)) return false;
    const key = fingerprintKey(f.tml0, f.tml1);
    return key === null || !fingerprintKeys.has(key);
  });
  parsed.relations = parsed.relations.filter(r => !skipped.has(r.sourceUsrUid));
  const fpCounts = new Map<string, number>();
  const csnCounts = new Map<string, number>();
  for (const f of parsed.fingerprints) fpCounts.set(f.sourceUsrUid, (fpCounts.get(f.sourceUsrUid) ?? 0) + 1);
  for (const r of parsed.relations) csnCounts.set(r.sourceUsrUid, (csnCounts.get(r.sourceUsrUid) ?? 0) + 1);
  for (const u of parsed.preview.users) {
    if (priorUsers && !priorUsers.has(u.sourceUsrUid)) continue;
    const fingerprintCount = fpCounts.get(u.sourceUsrUid) ?? 0;
    const csnCount = csnCounts.get(u.sourceUsrUid) ?? 0;
    const removedFp = u.fingerprintCount - fingerprintCount;
    const removedCsn = u.csnCount - csnCount;
    if (skipped.has(u.sourceUsrUid)) {
      u.reason = `${u.reason} User beserta seluruh credential dilewati. ${removedFp} fingerprint dilewati${nameUsers.has(u.sourceUsrUid) ? ' karena nama sama persis' : ''}; ${removedCsn} kartu CSN dilewati.`;
    } else if (mergeUsers.has(u.sourceUsrUid)) {
      u.reason = `Nama sama persis; tambah ${csnCount} kartu CSN ke user tujuan tanpa mengubah profil. ${removedFp} fingerprint dilewati karena nama sama persis (tanpa perbandingan template); ${removedCsn} kartu CSN dilewati.`;
      const occupied = [...occupiedRelations].filter(r => r.sourceUsrUid === u.sourceUsrUid);
      if (occupied.length) u.reason += ` ${occupied.length} relasi dilewati karena IDX kartu ${occupied.map(r => r.idx).join(', ')} tujuan sudah terisi; kartu lama tidak ditimpa.`;
      const existingCount = removedCsn - occupied.length;
      if (existingCount) u.reason += ` ${existingCount} kartu CSN sudah ada di server tujuan atau telah dilewati pada preview; kepemilikan tidak diubah.`;
      if (!csnCount) {
        skipped.add(u.sourceUsrUid);
        u.reason += ' Tidak ada kartu CSN baru untuk digabung; user dilewati.';
      }
    } else if (removedFp || removedCsn) {
      u.reason = `${removedFp} fingerprint identik dan ${removedCsn} kartu CSN sudah ada di server tujuan; credential tersebut dilewati.`;
      if (!fingerprintCount && !csnCount) {
        skipped.add(u.sourceUsrUid);
        u.reason += ' Tidak ada credential tersisa; user dilewati.';
      }
    }
    u.fingerprintCount = fingerprintCount;
    u.csnCount = csnCount;
    if (skipped.has(u.sourceUsrUid)) {
      u.status = 'Dilewati';
      if (u.targetUsrUid === undefined) u.targetUsrId = '';
    }
    const prior = previous?.preview.users.find(p => p.sourceUsrUid === u.sourceUsrUid);
    if (prior && mergeUsers.has(u.sourceUsrUid) && !skipped.has(u.sourceUsrUid)
      && prior.targetUsrUid === u.targetUsrUid && prior.targetUsrId === u.targetUsrId
      && prior.fingerprintCount === fingerprintCount && prior.csnCount === csnCount) u.reason = prior.reason;
  }
  parsed.users = parsed.users.filter(u => !skipped.has(u.sourceUsrUid));
  const retainedCards = new Set(parsed.relations.map(r => r.sourceCrdUid));
  parsed.cards = parsed.cards.filter(c => !existingCards.has(c.sourceCrdUid)
    && (!linkedCards.has(c.sourceCrdUid) || retainedCards.has(c.sourceCrdUid)));
  const plan = previous ? null : planUserIds(parsed.users.filter(u => !mergeUsers.has(u.sourceUsrUid)).map(u => u.sourceUsrId), existing.usrIds);
  for (const u of parsed.users) {
    const preview = previews.get(u.sourceUsrUid)!;
    if (!mergeUsers.has(u.sourceUsrUid)) {
      preview.targetUsrId = plan ? plan.get(u.sourceUsrId)! : previous!.preview.users.find(p => p.sourceUsrUid === u.sourceUsrUid)!.targetUsrId;
      preview.status = preview.targetUsrId === u.sourceUsrId ? 'Tetap' : 'Diganti';
      if (preview.status === 'Diganti') preview.reason = ['Konflik USRID di target.', preview.reason].filter(Boolean).join(' ');
    }
    u.targetUsrId = preview.targetUsrId;
    u.status = preview.status;
    u.fingerprintCount = preview.fingerprintCount;
    u.csnCount = preview.csnCount;
  }
  parsed.preview.changedCount = parsed.preview.users.filter(u => u.status === 'Diganti').length;
  parsed.preview.unchangedCount = parsed.preview.users.filter(u => u.status === 'Tetap').length;
  parsed.preview.mergeCount = parsed.preview.users.filter(u => u.status === 'Digabung').length;
  parsed.preview.credentialCount = { fingerprint: parsed.fingerprints.length, card: parsed.cards.length, relation: parsed.relations.length };
}

function sha256(data: Buffer): string { return createHash('sha256').update(data).digest('hex'); }

function toNumberOrNull(value: string | null): number | null {
  if (value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return n;
}

function toDateOrNull(value: string | null): Date | null {
  if (value === null || value === '') return null;
  const d = new Date(value);
  if (isNaN(d.getTime())) return null;
  return d;
}

// ---------- Service ----------

@Injectable()
export class BiostarService {
  private jobs = new Map<string, ImportJob>();
  private readonly lockedTargets = new Set<string>();
  private readonly logger = new Logger(BiostarService.name);
  private biostarPool?: sql.ConnectionPool;
  private biostarConnecting?: Promise<sql.ConnectionPool>;

  private async biostarConnect(): Promise<sql.ConnectionPool> {
    if (this.biostarPool?.connected) return this.biostarPool;
    if (this.biostarConnecting) return this.biostarConnecting;
    if (!process.env.BIOSTAR_DB_SERVER || !process.env.BIOSTAR_DB_DATABASE || !process.env.BIOSTAR_DB_USER || !process.env.BIOSTAR_DB_PASSWORD) {
      throw new ServiceUnavailableException('Konfigurasi target BioStar (BIOSTAR_DB_*) belum diisi di .env.');
    }
    const pool = new sql.ConnectionPool({
      server: process.env.BIOSTAR_DB_SERVER!, database: process.env.BIOSTAR_DB_DATABASE!,
      user: process.env.BIOSTAR_DB_USER!, password: process.env.BIOSTAR_DB_PASSWORD!,
      port: Number(process.env.BIOSTAR_DB_PORT || 1433), connectionTimeout: 5000, requestTimeout: 30000,
      pool: { min: 0, max: 5, idleTimeoutMillis: 30000 },
      options: { encrypt: process.env.BIOSTAR_DB_ENCRYPT !== 'false', trustServerCertificate: process.env.BIOSTAR_DB_TRUST_SERVER_CERTIFICATE === 'true' },
    });
    pool.on('error', error => {
      this.logger.error('SQL BioStar pool error', error);
      if (this.biostarPool === pool) this.biostarPool = undefined;
      void pool.close().catch(() => undefined);
    });
    this.biostarConnecting = pool.connect().then(connected => { this.biostarPool = connected; return connected; }).catch(async error => {
      await pool.close().catch(() => undefined);
      throw error;
    }).finally(() => { this.biostarConnecting = undefined; });
    return this.biostarConnecting;
  }

  async checkConnection(): Promise<sql.ConnectionPool> {
    return this.biostarConnect();
  }
  async onModuleDestroy() {
    await this.biostarConnecting?.catch(() => undefined);
    await this.biostarPool?.close();
  }

  listJobs(): ImportJob[] {
    return Array.from(this.jobs.values()).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  }

  getJob(id: string): ImportJob {
    const job = this.jobs.get(id);
    if (!job) throw new NotFoundException(`Pekerjaan impor ${id} tidak ditemukan.`);
    return job;
  }

  createJob(packageId: string, target: string): ImportJob {
    const id = `${packageId}-${Date.now()}`;
    const job: ImportJob = {
      id, packageId, target, status: 'UPLOADED', revision: 0, summary: null, preview: null,
      confirmError: null, createdAt: new Date(), updatedAt: new Date(), cancelled: false,
    };
    this.jobs.set(id, job);
    return job;
  }

  private setStatus(job: ImportJob, status: JobStatus): void {
    job.status = status;
    job.updatedAt = new Date();
  }

  async parsePackage(jobId: string, zipBuffer: Buffer): Promise<ImportJob> {
    const job = this.getJob(jobId);
    if (job.status !== 'UPLOADED') throw new BadRequestException('Paket sudah diproses atau tidak dapat divalidasi ulang.');
    this.setStatus(job, 'VALIDATING');
    try {
      const entries = parseZip(zipBuffer);
      const byName = new Map(entries.map(e => [e.name, e]));
      for (const name of REQUIRED_FILES) {
        if (!byName.has(name)) throw new BadRequestException(`ZIP tidak berisi file wajib '${name}'.`);
      }

      const manifestText = extractEntry(zipBuffer, byName.get('manifest.json')!);
      const manifest = parseManifest(manifestText.toString('utf8'));

      // Verifikasi SHA-256 setiap CSV sebelum parsing.
      const files = new Map<string, Buffer>();
      for (const mf of manifest.files) {
        const entry = byName.get(mf.name);
        if (!entry) throw new BadRequestException(`File '${mf.name}' tercantum manifest tetapi tidak ada dalam ZIP.`);
        const data = extractEntry(zipBuffer, entry);
        if (data.length !== mf.size) throw new BadRequestException(`Ukuran '${mf.name}' tidak cocok manifest.`);
        if (sha256(data) !== mf.sha256) throw new BadRequestException(`SHA-256 '${mf.name}' tidak cocok manifest.`);
        files.set(mf.name, data);
      }

      const usersCsv = parseCsv(files.get('users.csv')!.toString('utf8'));
      const fpCsv = parseCsv(files.get('fingerprints.csv')!.toString('utf8'));
      const cardsCsv = parseCsv(files.get('cards.csv')!.toString('utf8'));
      const relCsv = parseCsv(files.get('user_cards.csv')!.toString('utf8'));

      // users.csv
      const users: ImportUser[] = [];
      const seenUid = new Set<string>();
      const seenUsrId = new Set<string>();
      const uSourceIdx = colIndex(usersCsv.header, 'source_usr_uid', 'users.csv');
      const uIdIdx = colIndex(usersCsv.header, 'USRID', 'users.csv');
      const uNmIdx = usersCsv.header.includes('NM') ? colIndex(usersCsv.header, 'NM', 'users.csv') : -1;
      const uDeptIdx = usersCsv.header.includes('DEPARTMENT') ? colIndex(usersCsv.header, 'DEPARTMENT', 'users.csv') : -1;
      const uTitleIdx = usersCsv.header.includes('TITLE') ? colIndex(usersCsv.header, 'TITLE', 'users.csv') : -1;
      const uPwStaIdx = usersCsv.header.includes('PWSTA') ? colIndex(usersCsv.header, 'PWSTA', 'users.csv') : -1;
      const uDelIdx = usersCsv.header.includes('DEL') ? colIndex(usersCsv.header, 'DEL', 'users.csv') : -1;
      const uIsUsrGrIdx = usersCsv.header.includes('ISUSRGR') ? colIndex(usersCsv.header, 'ISUSRGR', 'users.csv') : -1;
      const uLgnIdIdx = usersCsv.header.includes('LGNID') ? colIndex(usersCsv.header, 'LGNID', 'users.csv') : -1;
      const uPinIdx = usersCsv.header.includes('PIN') ? colIndex(usersCsv.header, 'PIN', 'users.csv') : -1;
      const uUsrGrUidIdx = usersCsv.header.includes('USRGRUID') ? colIndex(usersCsv.header, 'USRGRUID', 'users.csv') : -1;
      const uPermUidIdx = usersCsv.header.includes('PERMUID') ? colIndex(usersCsv.header, 'PERMUID', 'users.csv') : -1;
      const uLstModIdx = usersCsv.header.includes('LSTMOD') ? colIndex(usersCsv.header, 'LSTMOD', 'users.csv') : -1;
      const uCreateDtIdx = usersCsv.header.includes('CREATEDT') ? colIndex(usersCsv.header, 'CREATEDT', 'users.csv') : -1;
      const uIdxUsrIdIdx = usersCsv.header.indexOf('IDXUSRID');
      const uIdxUsrIdNumIdx = usersCsv.header.indexOf('IDXUSRIDNUM');
      const uUserIpIdx = usersCsv.header.includes('USERIP') ? colIndex(usersCsv.header, 'USERIP', 'users.csv') : -1;

      for (let r = 0; r < usersCsv.rows.length; r++) {
        const row = usersCsv.rows[r];
        const sourceUsrUid = getCell(row, uSourceIdx, 'users.csv', r + 2);
        const sourceUsrId = getCell(row, uIdIdx, 'users.csv', r + 2);
        if (sourceUsrUid === null || sourceUsrId === null) throw new BadRequestException('users.csv: source_usr_uid/USRID wajib diisi.');
        if (seenUid.has(sourceUsrUid)) throw new BadRequestException(`users.csv: source_usr_uid duplikat '${sourceUsrUid}'.`);
        if (seenUsrId.has(sourceUsrId)) throw new BadRequestException(`users.csv: USRID duplikat dalam paket '${sourceUsrId}'.`);
        seenUid.add(sourceUsrUid);
        seenUsrId.add(sourceUsrId);
        const cell = (idx: number) => idx === -1 ? null : getCell(row, idx, 'users.csv', r + 2);
        users.push({
          sourceUsrUid, sourceUsrId, targetUsrId: '', status: 'Tetap', fingerprintCount: 0, csnCount: 0,
          nm: cell(uNmIdx), department: cell(uDeptIdx), title: cell(uTitleIdx),
          pwSta: toNumberOrNull(cell(uPwStaIdx)), del: cell(uDelIdx), isUsrGr: cell(uIsUsrGrIdx),
          lgnId: cell(uLgnIdIdx), pin: cell(uPinIdx),
          usrGrUid: toNumberOrNull(cell(uUsrGrUidIdx)), permUid: toNumberOrNull(cell(uPermUidIdx)),
          lstMod: toNumberOrNull(cell(uLstModIdx)), createDt: toDateOrNull(cell(uCreateDtIdx)),
          idxUsrId: bigintOrNull(cell(uIdxUsrIdIdx)), idxUsrIdNum: bigintOrNull(cell(uIdxUsrIdNumIdx)),
          userIp: cell(uUserIpIdx),
        });
      }

      // fingerprints.csv
      const fingerprints: ImportFingerprint[] = [];
      const fSourceIdx = colIndex(fpCsv.header, 'source_usr_uid', 'fingerprints.csv');
      const fIdxIdx = colIndex(fpCsv.header, 'FNGPIDX', 'fingerprints.csv');
      const fDurIdx = colIndex(fpCsv.header, 'DUR', 'fingerprints.csv');
      const fTml0Idx = colIndex(fpCsv.header, 'TMPL0', 'fingerprints.csv');
      const fTml1Idx = colIndex(fpCsv.header, 'TMPL1', 'fingerprints.csv');
      const fChsIdx = colIndex(fpCsv.header, 'CHS', 'fingerprints.csv');
      const fLstIdx = colIndex(fpCsv.header, 'LSTMOD', 'fingerprints.csv');
      const seenFp = new Set<string>();
      for (let r = 0; r < fpCsv.rows.length; r++) {
        const row = fpCsv.rows[r];
        const sourceUsrUid = getCell(row, fSourceIdx, 'fingerprints.csv', r + 2);
        if (sourceUsrUid === null) throw new BadRequestException('fingerprints.csv: source_usr_uid wajib diisi.');
        const fngpIdxRaw = getCell(row, fIdxIdx, 'fingerprints.csv', r + 2);
        const fngpIdx = fngpIdxRaw === null ? null : Number(fngpIdxRaw);
        if (fngpIdx !== null && ![0,1,2,3,4,5,6,7,8,9,10,255].includes(fngpIdx)) {
          throw new BadRequestException(`fingerprints.csv baris ${r + 2}: FNGPIDX ${fngpIdx} tidak sesuai kontrak (0-10 atau 255).`);
        }
        const fpKey = `${sourceUsrUid}|${fngpIdx}`;
        if (seenFp.has(fpKey)) throw new BadRequestException(`fingerprints.csv: duplikasi ${fpKey}.`);
        seenFp.add(fpKey);
        const t0Raw = getCell(row, fTml0Idx, 'fingerprints.csv', r + 2);
        const t1Raw = getCell(row, fTml1Idx, 'fingerprints.csv', r + 2);
        fingerprints.push({
          sourceUsrUid, fngpIdx,
          dur: getCell(row, fDurIdx, 'fingerprints.csv', r + 2),
          tml0: templateBuffer(t0Raw),
          tml1: templateBuffer(t1Raw),
          chs: getCell(row, fChsIdx, 'fingerprints.csv', r + 2),
          lstmod: getCell(row, fLstIdx, 'fingerprints.csv', r + 2),
        });
      }

      // cards.csv
      const cards: ImportCard[] = [];
      const cSourceIdx = colIndex(cardsCsv.header, 'source_crd_uid', 'cards.csv');
      const cTypIdx = colIndex(cardsCsv.header, 'CRDTYPUID', 'cards.csv');
      const cCsnIdx = colIndex(cardsCsv.header, 'CRDCSN', 'cards.csv');
      const cAsmIdx = colIndex(cardsCsv.header, 'ASMUID', 'cards.csv');
      const cWgfIdx = colIndex(cardsCsv.header, 'WGDFMUID', 'cards.csv');
      const cWgfvIdx = colIndex(cardsCsv.header, 'WGDFMTVER', 'cards.csv');
      const seenCrd = new Set<string>();
      for (let r = 0; r < cardsCsv.rows.length; r++) {
        const row = cardsCsv.rows[r];
        const sourceCrdUid = getCell(row, cSourceIdx, 'cards.csv', r + 2);
        if (sourceCrdUid === null) throw new BadRequestException('cards.csv: source_crd_uid wajib diisi.');
        if (seenCrd.has(sourceCrdUid)) throw new BadRequestException(`cards.csv: source_crd_uid duplikat '${sourceCrdUid}'.`);
        seenCrd.add(sourceCrdUid);
        const crdCsn = getCell(row, cCsnIdx, 'cards.csv', r + 2);
        if (crdCsn === null || !crdCsn.trim()) throw new BadRequestException('cards.csv: CRDCSN wajib diisi dan tidak boleh whitespace.');
        cards.push({
          sourceCrdUid,
          crdTypUid: toNumberOrNull(getCell(row, cTypIdx, 'cards.csv', r + 2)),
          crdCsn: crdCsn!,
          asmUid: toNumberOrNull(getCell(row, cAsmIdx, 'cards.csv', r + 2)),
          wgdfmUid: toNumberOrNull(getCell(row, cWgfIdx, 'cards.csv', r + 2)),
          wgdfmTver: toNumberOrNull(getCell(row, cWgfvIdx, 'cards.csv', r + 2)),
        });
      }

      // user_cards.csv
      const relations: ImportRelation[] = [];
      const rUsrIdx = colIndex(relCsv.header, 'source_usr_uid', 'user_cards.csv');
      const rCrdIdx = colIndex(relCsv.header, 'source_crd_uid', 'user_cards.csv');
      const rIdxIdx = colIndex(relCsv.header, 'IDX', 'user_cards.csv');
      const rIssIdx = colIndex(relCsv.header, 'ISSDDT', 'user_cards.csv');
      const rExpIdx = colIndex(relCsv.header, 'EXPDT', 'user_cards.csv');
      const rCntIdx = colIndex(relCsv.header, 'ISSDCNT', 'user_cards.csv');
      const rMskIdx = colIndex(relCsv.header, 'CRDMSK', 'user_cards.csv');
      const rPsdIdx = colIndex(relCsv.header, 'PRDSTDT', 'user_cards.csv');
      const rPedIdx = colIndex(relCsv.header, 'PRDEDDT', 'user_cards.csv');
      for (let r = 0; r < relCsv.rows.length; r++) {
        const row = relCsv.rows[r];
        relations.push({
          sourceUsrUid: getCell(row, rUsrIdx, 'user_cards.csv', r + 2)!,
          sourceCrdUid: getCell(row, rCrdIdx, 'user_cards.csv', r + 2)!,
          idx: toNumberOrNull(getCell(row, rIdxIdx, 'user_cards.csv', r + 2)),
          issddt: toDateOrNull(getCell(row, rIssIdx, 'user_cards.csv', r + 2)),
          expdt: toDateOrNull(getCell(row, rExpIdx, 'user_cards.csv', r + 2)),
          issdcnt: toNumberOrNull(getCell(row, rCntIdx, 'user_cards.csv', r + 2)),
          crdmsk: toNumberOrNull(getCell(row, rMskIdx, 'user_cards.csv', r + 2)),
          prdstdt: toDateOrNull(getCell(row, rPsdIdx, 'user_cards.csv', r + 2)),
          prdeddt: toDateOrNull(getCell(row, rPedIdx, 'user_cards.csv', r + 2)),
        });
      }

      if (fingerprints.some(f => !seenUid.has(f.sourceUsrUid))) throw new BadRequestException('Fingerprint merujuk user yang tidak ada dalam paket.');
      if (relations.some(r => !seenUid.has(r.sourceUsrUid) || !seenCrd.has(r.sourceCrdUid))) throw new BadRequestException('Relasi merujuk user/kartu yang tidak ada dalam paket.');

      const pool = await this.biostarConnect();
      const existing = await this.fetchExistingIds(pool);
      const previewUsers: PreviewUser[] = users.map(u => ({
        sourceUsrUid: u.sourceUsrUid,
        sourceUsrId: u.sourceUsrId,
        name: u.nm,
        targetUsrId: u.sourceUsrId,
        status: 'Tetap',
        reason: null,
        fingerprintCount: 0,
        csnCount: 0,
      }));
      const fpByUser = new Map<string, number>();
      for (const f of fingerprints) fpByUser.set(f.sourceUsrUid, (fpByUser.get(f.sourceUsrUid) ?? 0) + 1);
      const csnByUser = new Map<string, number>();
      for (const rel of relations) csnByUser.set(rel.sourceUsrUid, (csnByUser.get(rel.sourceUsrUid) ?? 0) + 1);
      for (const u of previewUsers) {
        u.fingerprintCount = fpByUser.get(u.sourceUsrUid) ?? 0;
        u.csnCount = csnByUser.get(u.sourceUsrUid) ?? 0;
      }

      const parsed: ParsedPackage = {
        users: users.map((u, i) => ({ ...u, targetUsrId: previewUsers[i].targetUsrId, status: previewUsers[i].status })),
        fingerprints,
        cards,
        relations,
        summary: {
          packageId: manifest.package_id,
          formatVersion: manifest.format_version,
          exporterVersion: manifest.exporter_version,
          exportedAtUtc: manifest.exported_at_utc,
          source: manifest.source,
          userCount: users.length,
          fingerprintCount: fingerprints.length,
          cardCount: cards.length,
          relationCount: relations.length,
          usersWithoutCredential: users.filter(u => !fpByUser.has(u.sourceUsrUid) && !csnByUser.has(u.sourceUsrUid)).length,
        },
        preview: {
          revision: 1,
          users: previewUsers,
          changedCount: 0,
          unchangedCount: users.length,
          mergeCount: 0,
          credentialCount: { fingerprint: fingerprints.length, card: cards.length, relation: relations.length },
        },
      };

      job.original = copyPackage(parsed);
      skipExistingCredentials(parsed, existing);
      job.mergeState = Object.fromEntries(parsed.preview.users.filter(u => u.targetUsrUid !== undefined)
        .map(u => [u.sourceUsrUid, mergeState(existing, u.targetUsrUid!)]));
      job.parsed = parsed;
      job.summary = parsed.summary;
      job.preview = parsed.preview;
      this.setStatus(job, 'READY');
      return job;
    } catch (error) {
      this.setStatus(job, 'REJECTED');
      throw error;
    }
  }

  async preview(jobId: string): Promise<ImportPreview> {
    const job = this.getJob(jobId);
    if (!job.preview) throw new BadRequestException('Preview belum tersedia. Validasi paket terlebih dahulu.');
    return job.preview;
  }

  async confirm(jobId: string, revision: number, confirmMerge = false): Promise<ImportJob> {
    const job = this.getJob(jobId);
    if (job.status !== 'READY') throw new BadRequestException('Pekerjaan tidak siap dikonfirmasi.');
    if (!job.preview || job.preview.revision !== revision) throw new BadRequestException('Revisi preview tidak cocok. Buat preview ulang.');
    if (job.preview.users.some(u => u.status === 'Diblokir')) throw new BadRequestException('Impor diblokir: selesaikan seluruh konflik preview.');
    if (!job.parsed?.users.length) throw new BadRequestException('Tidak ada user baru atau credential baru untuk diimpor; semua user dilewati.');
    if (job.preview.users.some(u => u.status === 'Digabung') && confirmMerge !== true) throw new BadRequestException('Penggabungan credential memerlukan konfirmasi eksplisit confirmMerge: true.');
    if (this.lockedTargets.has(job.target)) throw new BadRequestException('Target sedang dipakai pekerjaan impor lain.');
    job.approvedTargets = job.preview.users.map(u => ({ sourceUsrUid: u.sourceUsrUid, targetUsrId: u.targetUsrId, targetUsrUid: u.targetUsrUid }));
    this.lockedTargets.add(job.target);
    job.revision = revision;
    job.confirmError = null;
    this.setStatus(job, 'QUEUED');
    return job;
  }

  async cancel(jobId: string): Promise<ImportJob> {
    const job = this.getJob(jobId);
    if (job.status === 'COMMITTED' || job.status === 'CANCELLED') throw new BadRequestException('Pekerjaan tidak dapat dibatalkan.');
    this.setStatus(job, 'CANCELLING');
    this.lockedTargets.delete(job.target);
    job.cancelled = true;
    this.setStatus(job, 'CANCELLED');
    return job;
  }

  private async fetchExistingIds(pool: sql.ConnectionPool | sql.Transaction): Promise<ExistingData> {
    const usrIds = new Set<string>();
    const crdCsns = new Set<string>();
    const lock = pool instanceof sql.Transaction ? ' WITH (UPDLOCK, HOLDLOCK)' : '';
    const usrRes = await pool.request().query(`SELECT USRID, NM, USRUID, DEL, ISUSRGR FROM dbo.T_USR${lock}`);
    for (const row of usrRes.recordset) if (row.USRID != null) usrIds.add(String(row.USRID));
    const crdRes = await pool.request().query(`SELECT CRDCSN, CRDUID FROM dbo.T_CRD${lock}`);
    for (const row of crdRes.recordset) if (row.CRDCSN != null && row.CRDCSN !== '') crdCsns.add(String(row.CRDCSN));
    const fingerprintKeys = new Set<string>();
    const fpRes = await pool.request().query(`SELECT TMPL0, TMPL1, USRUID, FNGPIDX FROM dbo.T_FNGPTMPL${lock}`);
    for (const row of fpRes.recordset) {
      const key = fingerprintKey(row.TMPL0, row.TMPL1);
      if (key !== null) fingerprintKeys.add(key);
    }
    const relRes = await pool.request().query(`SELECT USRUID, CRDUID, IDX FROM dbo.T_USRCRD${lock}`);
    return { usrIds, crdCsns, fingerprintKeys, users: usrRes.recordset, cards: crdRes.recordset, fingerprints: fpRes.recordset, relations: relRes.recordset };
  }

  private mssqlTypeFor(col: string): sql.ISqlType {
    return sql.NVarChar(sql.MAX);
  }

  // Ponytail: INSERT transaksional ke SQL Server BioStar sesuai DDL yang diverifikasi.
  // Kolom yang tidak ada di CSV dilewati (default DB akan digunakan).
  async startImport(jobId: string): Promise<void> {
    const job = this.getJob(jobId);
    if (job.status !== 'QUEUED') throw new BadRequestException('Pekerjaan belum dikonfirmasi atau sudah diproses.');
    if (!job.parsed || !job.original) throw new BadRequestException('Data paket belum divalidasi. Jalankan parse terlebih dahulu.');
    if (job.preview?.users.some(u => u.status === 'Diblokir')) throw new BadRequestException('Impor diblokir: selesaikan seluruh konflik preview.');
    if (!job.approvedTargets) throw new BadRequestException('Pemetaan tujuan belum dikonfirmasi.');
    this.setStatus(job, 'IMPORTING');
    let tx: sql.Transaction | undefined;
    try {
      const pool = await this.biostarConnect();
      tx = new sql.Transaction(pool);
      await tx.begin();
      await new sql.Request(tx).query('SET XACT_ABORT ON');

      const existing = await this.fetchExistingIds(tx);
      const checked = copyPackage(job.original);
      skipExistingCredentials(checked, existing, job.parsed);
      for (const u of checked.preview.users) {
        const approved = job.approvedTargets.find(t => t.sourceUsrUid === u.sourceUsrUid);
        if (!approved || approved.targetUsrUid !== u.targetUsrUid
          || (u.targetUsrUid !== undefined && (approved.targetUsrId !== u.targetUsrId || job.mergeState?.[u.sourceUsrUid] !== mergeState(existing, u.targetUsrUid)))) {
          u.status = 'Diblokir';
          u.reason = 'Pemetaan atau credential user tujuan berubah sejak preview; buat preview dan konfirmasi ulang.';
        }
      }
      // Cek konflik USRID user baru sebelum insert apa-apa (PRD §11).
      for (const u of checked.preview.users) {
        if (u.targetUsrUid === undefined && u.status !== 'Dilewati' && existing.usrIds.has(u.targetUsrId)) {
          u.status = 'Diblokir';
          u.reason = 'USRID tujuan sudah dipakai proses lain. Buat preview ulang.';
        }
      }
      checked.preview.changedCount = checked.preview.users.filter(u => u.status === 'Diganti').length;
      checked.preview.unchangedCount = checked.preview.users.filter(u => u.status === 'Tetap').length;
      checked.preview.mergeCount = checked.preview.users.filter(u => u.status === 'Digabung').length;
      for (const u of checked.users) u.status = checked.preview.users.find(p => p.sourceUsrUid === u.sourceUsrUid)!.status;
      job.parsed = checked;
      job.preview = checked.preview;
      if (checked.preview.users.some(u => u.status === 'Diblokir')) throw new BadRequestException('Impor diblokir: konflik atau pemetaan tujuan berubah. Buat preview ulang.');
      const { users, fingerprints, cards, relations } = checked;
      if (!users.length) throw new BadRequestException('Tidak ada user baru atau credential baru untuk diimpor; semua user dilewati.');

      const usrUidMap = new Map<string, number>();
      const crdUidMap = new Map<string, number>();

      // 1. Merge hanya memakai USRUID yang disetujui; profil target tidak ditulis.
      for (const u of users) {
        if (u.targetUsrUid !== undefined) {
          usrUidMap.set(u.sourceUsrUid, u.targetUsrUid);
          continue;
        }
        const cols: string[] = [];
        const vals: any[] = [];
        const add = (name: string, val: any) => { if (val !== null && val !== undefined) { cols.push(name); vals.push(val); } };
        add('USRID', u.targetUsrId);
        add('NM', u.nm);
        add('DEPARTMENT', u.department);
        add('TITLE', u.title);
        add('PWSTA', u.pwSta ?? 0);
        add('DEL', u.del ?? 'N');
        add('ISUSRGR', u.isUsrGr ?? 'N');
        add('LGNID', u.lgnId);
        add('PIN', u.pin);
        add('USRGRUID', u.usrGrUid);
        add('PERMUID', u.permUid);
        add('LSTMOD', u.lstMod);
        add('CREATEDT', u.createDt);
        add('USERIP', u.userIp);
        cols.push('IDXUSRID', 'IDXUSRIDNUM');
        vals.push(u.idxUsrId ?? null, u.idxUsrIdNum ?? null);
        const request = new sql.Request(tx);
        for (let i = 0; i < cols.length; i++) {
          request.input(`u${i}`, this.paramType(cols[i]), vals[i]);
        }
        const colsSql = cols.map(c => `[${c}]`).join(', ');
        const paramsSql = cols.map((_, i) => `@u${i}`).join(', ');
        const result = await request.query(`INSERT INTO dbo.T_USR (${colsSql}) VALUES (${paramsSql}); SELECT SCOPE_IDENTITY() AS newId`);
        const newId = this.lastIdentity(result);
        if (!Number.isFinite(newId)) throw new Error(`Gagal mengambil USRUID untuk ${u.targetUsrId}.`);
        usrUidMap.set(u.sourceUsrUid, newId);
      }

      // 2. Insert fingerprint (tanpa FNGPUID; TMPL0/TMPL1 sebagai image/varbinary).
      for (const f of fingerprints) {
        const usrUid = usrUidMap.get(f.sourceUsrUid);
        if (usrUid == null) throw new BadRequestException(`Fingerprint milik user yang tidak diimpor: ${f.sourceUsrUid}.`);
        const request = new sql.Request(tx);
        request.input('usrUid', sql.Int, usrUid)
          .input('fngpIdx', sql.Int, f.fngpIdx ?? 0)
          .input('tml0', sql.VarBinary(sql.MAX), f.tml0)
          .input('tml1', sql.VarBinary(sql.MAX), f.tml1)
          .input('dur', sql.Char(1), f.dur)
          .input('chs', sql.NVarChar(40), f.chs)
          .input('lstmod', sql.VarChar(40), f.lstmod);
        await request.query(`INSERT INTO dbo.T_FNGPTMPL(USRUID, FNGPIDX, TMPL0, TMPL1, DUR, CHS, LSTMOD)
          VALUES(@usrUid, @fngpIdx, @tml0, @tml1, @dur, @chs, @lstmod)`);
      }

      // 3. Insert kartu (tanpa CRDUID; CRDTYPUID=0 untuk CSN).
      for (const c of cards) {
        const request = new sql.Request(tx);
        request.input('crdTypUid', sql.Int, c.crdTypUid ?? 0)
          .input('crdCsn', sql.NVarChar(128), c.crdCsn)
          .input('asmUid', sql.Int, c.asmUid)
          .input('wgdfmUid', sql.Int, c.wgdfmUid)
          .input('wgdfmTver', sql.Int, c.wgdfmTver);
        const result = await request.query(`INSERT INTO dbo.T_CRD(CRDTYPUID, CRDCSN, ASMUID, WGDFMUID, WGDFMTVER)
          VALUES(@crdTypUid, @crdCsn, @asmUid, @wgdfmUid, @wgdfmTver); SELECT SCOPE_IDENTITY() AS newId`);
        const newId = this.lastIdentity(result);
        if (!Number.isFinite(newId)) throw new Error(`Gagal mengambil CRDUID untuk ${c.crdCsn}.`);
        crdUidMap.set(c.sourceCrdUid, newId);
      }

      // 4. Insert relasi user-kartu.
      for (const rel of relations) {
        const usrUid = usrUidMap.get(rel.sourceUsrUid);
        const crdUid = crdUidMap.get(rel.sourceCrdUid);
        if (usrUid == null || crdUid == null) throw new BadRequestException('Relasi merujuk user/kartu yang tidak diimpor.');
        const request = new sql.Request(tx);
        request.input('crdUid', sql.Int, crdUid)
          .input('usrUid', sql.Int, usrUid)
          .input('idx', sql.Int, rel.idx)
          .input('issddt', sql.DateTime2, rel.issddt)
          .input('expdt', sql.DateTime2, rel.expdt)
          .input('issdcnt', sql.Int, rel.issdcnt)
          .input('crdmsk', sql.Int, rel.crdmsk)
          .input('prdstdt', sql.DateTime2, rel.prdstdt)
          .input('prdeddt', sql.DateTime2, rel.prdeddt);
        await request.query(`INSERT INTO dbo.T_USRCRD(CRDUID, USRUID, IDX, ISSDDT, EXPDT, ISSDCNT, CRDMSK, PRDSTDT, PRDEDDT)
          VALUES(@crdUid, @usrUid, @idx, @issddt, @expdt, @issdcnt, @crdmsk, @prdstdt, @prdeddt)`);
      }

      await tx.commit();
      this.setStatus(job, 'COMMITTED');
      this.logger.log(`Impor paket ${job.packageId} committed ke BioStar target ${job.target}.`);
    } catch (error) {
      try { await tx?.rollback(); } catch { /* rollback gagal, biarkan error utama */ }
      this.setStatus(job, 'FAILED');
      this.logger.error(`Impor paket ${job.packageId} gagal: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    } finally {
      this.lockedTargets.delete(job.target);
    }
  }

  private paramType(col: string): sql.ISqlType {
    const map: Record<string, sql.ISqlType> = {
      PWSTA: sql.Int(), DEL: sql.Char(1), ISUSRGR: sql.Char(1), USRGRUID: sql.Int(),
      PERMUID: sql.Int(), LSTMOD: sql.Int(), CREATEDT: sql.DateTime2(),
      IDXUSRID: sql.BigInt(), IDXUSRIDNUM: sql.BigInt(),
    };
    return map[col] ?? sql.NVarChar(sql.MAX);
  }

  getReport(jobId: string): ImportJob {
    return this.getJob(jobId);
  }

  private lastIdentity(result: any): number {
    const rs = result.recordset || (Array.isArray(result.recordsets) ? result.recordsets[result.recordsets.length - 1] : undefined) || [];
    return Number(rs[0]?.newId);
  }

  isTargetLocked(target: string): boolean { return this.lockedTargets.has(target); }
}

export const biostarService = new BiostarService();

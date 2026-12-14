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
  approvedTargets?: { sourceUsrUid: string; targetUsrId: string; targetUsrUid?: number; fingerprintConflicts?: FingerprintConflict[] }[];
  excluded?: string[];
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

type FingerprintConflict = { slot: number; owners: (number | null)[] };

export type PreviewUser = {
  fingerprintConflicts?: FingerprintConflict[];
  sourceUsrUid: string;
  sourceUsrId: string;
  name: string | null;
  targetName?: string | null;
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

function normalizedName(name: string | null): string {
  return (name ?? '').normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

// Nama harus sama persis setelah normalisasi (case, spasi berlebih, dan bentuk NFKC diseragamkan).
function namesMatch(a: string, b: string): boolean {
  return a.length > 0 && a === b;
}

function mergeState(existing: ExistingData, uid: number): string {
  const name = existing.users.find(u => u.USRUID === uid)?.NM;
  const fingerprints = existing.fingerprints.filter(f => f.USRUID === uid).map(f =>
    JSON.stringify([f.FNGPIDX, f.TMPL0?.toString('base64') ?? null, f.TMPL1?.toString('base64') ?? null])).sort();
  const cards = existing.relations.filter(r => r.USRUID === uid)
    .map(r => JSON.stringify([r.CRDUID, r.IDX, existing.cards.filter(c => c.CRDUID === r.CRDUID).map(c => c.CRDCSN).sort()])).sort();
  return sha256(Buffer.from(JSON.stringify([name, fingerprints, cards])));
}

function safeFingerSlot(slot: number | null): slot is number {
  return slot !== null && Number.isInteger(slot) && slot >= 0 && slot <= 10;
}

function fingerprintOwners(existing: ExistingData) {
  const owners = new Map<string, Set<number | null>>();
  for (const f of existing.fingerprints) {
    const key = fingerprintKey(f.TMPL0, f.TMPL1);
    if (key !== null) {
      if (!owners.has(key)) owners.set(key, new Set());
      owners.get(key)!.add(validUid(f.USRUID) ? f.USRUID : null);
    }
  }
  return owners;
}

function sortedOwners(owners: Set<number | null>): (number | null)[] {
  return [...owners].sort((a, b) => (a ?? 0) - (b ?? 0));
}

function filterFingerprints(parsed: ParsedPackage, existing: ExistingData, previews: Map<string, PreviewUser>, skipped: Set<string>, owners: ReturnType<typeof fingerprintOwners>) {
  const slots = new Map<number, Set<number | null>>();
  for (const f of existing.fingerprints) {
    if (validUid(f.USRUID)) {
      if (!slots.has(f.USRUID)) slots.set(f.USRUID, new Set());
      slots.get(f.USRUID)!.add(f.FNGPIDX);
    }
  }
  const reasons = new Map<string, Set<string>>();
  const omit = (uid: string, reason: string) => {
    if (!reasons.has(uid)) reasons.set(uid, new Set());
    reasons.get(uid)!.add(reason);
    return false;
  };
  const incoming = new Map<string, Set<string>>();
  const keys = new Map<ImportFingerprint, string>();
  for (const f of parsed.fingerprints) {
    const key = fingerprintKey(f.tml0, f.tml1);
    if (key === null) continue;
    keys.set(f, key);
    if (!incoming.has(key)) incoming.set(key, new Set());
    incoming.get(key)!.add(f.sourceUsrUid);
  }
  const retained = new Set<string>();
  parsed.fingerprints = parsed.fingerprints.filter(f => {
    const source = f.sourceUsrUid;
    if (skipped.has(source)) return false;
    const preview = previews.get(source)!;
    const uid = preview.targetUsrUid;
    const key = keys.get(f);
    if (key === undefined) return uid === undefined || omit(source, 'Template fingerprint kosong.');
    if (incoming.get(key)!.size > 1) return omit(source, 'Konflik fingerprint: template identik diklaim user lain dalam paket.');
    const existingOwners = owners.get(key);
    if (uid !== undefined && existingOwners?.has(uid)) return omit(source, 'Fingerprint identik sudah dimiliki user tujuan.');
    if (uid === undefined && !existingOwners) return true;
    const used = uid === undefined ? undefined : slots.get(uid);
    if (!safeFingerSlot(f.fngpIdx) || used?.has(f.fngpIdx) || (used && [...used].some(s => !safeFingerSlot(s)))) {
      return omit(source, 'Slot fingerprint (FNGPIDX) terisi atau tidak aman; tidak dipetakan ulang.');
    }
    if (retained.has(key)) return omit(source, 'Fingerprint identik berulang dalam paket.');
    retained.add(key);
    if (existingOwners) (preview.fingerprintConflicts ??= []).push({ slot: f.fngpIdx, owners: sortedOwners(existingOwners) });
    return true;
  });
  return reasons;
}

function skipExistingCredentials(parsed: ParsedPackage, existing: ExistingData, previous?: ParsedPackage, owners = fingerprintOwners(existing)): void {
  const { crdCsns } = existing;
  const namedTargets = existing.users.map(target => ({ target, name: normalizedName(target.NM) }));
  const skipped = new Set<string>();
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
    const sourceName = normalizedName(u.nm);
    const candidates = namedTargets.filter(t => namesMatch(sourceName, t.name)).map(t => t.target);
    if (!u.sourceUsrUid.trim() || !u.sourceUsrId.trim()) {
      skip(u, 'Identitas source_usr_uid/USRID kosong atau tidak valid.');
      continue;
    }
    if (!candidates.length) continue;
    if (candidates.length !== 1) {
      const examples = candidates.slice(0, 5).map(t => `${t.NM} (USRID ${t.USRID ?? '?'})`).join('; ');
      skip(u, `Nama ambigu: ${candidates.length} kandidat dengan nama sama persis: ${examples}${candidates.length > 5 ? '; …' : ''}. Periksa identitas secara manual.`);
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
    preview.targetName = target.NM;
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
  const cardReasons = new Map<string, Set<string>>();
  parsed.relations = parsed.relations.filter(r => {
    if (skipped.has(r.sourceUsrUid)) return false;
    const uid = previews.get(r.sourceUsrUid)!.targetUsrUid;
    if (existingCards.has(r.sourceCrdUid)) {
      if (uid !== undefined) {
        const csn = cards.get(r.sourceCrdUid)!.crdCsn;
        const matches = existing.cards.filter(c => c.CRDCSN === csn);
        const owners = new Set(existing.relations.filter(t => matches.some(c => validUid(c.CRDUID) && c.CRDUID === t.CRDUID)).map(t => t.USRUID));
        const sameOwner = matches.length === 1 && owners.size === 1 && owners.has(uid);
        if (!cardReasons.has(r.sourceUsrUid)) cardReasons.set(r.sourceUsrUid, new Set());
        cardReasons.get(r.sourceUsrUid)!.add(sameOwner ? 'CSN duplikat milik user tujuan.' : 'Konflik CSN: milik user lain atau kepemilikan tidak pasti.');
      }
      return false;
    }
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
  const fpReasons = filterFingerprints(parsed, existing, previews, skipped, owners);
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
      u.reason = `${u.reason} User beserta seluruh credential dilewati. ${removedFp} fingerprint dilewati; ${removedCsn} kartu CSN dilewati.`;
    } else if (mergeUsers.has(u.sourceUsrUid)) {
      u.reason = `Satu kandidat nama sama persis; konfirmasi identitas sebelum menambahkan ${fingerprintCount} fingerprint dan ${csnCount} kartu CSN tanpa mengubah profil. ${removedFp} fingerprint dan ${removedCsn} kartu CSN dilewati.`;
      const occupied = [...occupiedRelations].filter(r => r.sourceUsrUid === u.sourceUsrUid);
      if (occupied.length) u.reason += ` ${occupied.length} relasi dilewati karena IDX kartu ${occupied.map(r => r.idx).join(', ')} tujuan sudah terisi; kartu lama tidak ditimpa.`;
      const existingCount = removedCsn - occupied.length;
      if (existingCount) u.reason += ` ${existingCount} kartu CSN sudah ada di server tujuan atau telah dilewati pada preview; kepemilikan tidak diubah.`;
      if (!csnCount && !fingerprintCount) {
        skipped.add(u.sourceUsrUid);
        u.reason += ' Tidak ada credential baru untuk digabung; user dilewati.';
      }
    } else if (removedFp || removedCsn) {
      u.reason = `${removedFp} fingerprint identik dan ${removedCsn} kartu CSN sudah ada di server tujuan; credential tersebut dilewati.`;
      if (!fingerprintCount && !csnCount) {
        skipped.add(u.sourceUsrUid);
        u.reason += ' Tidak ada credential tersisa; user dilewati.';
      }
    }
    const reasons = [...fpReasons.get(u.sourceUsrUid) ?? [], ...cardReasons.get(u.sourceUsrUid) ?? []];
    if (u.fingerprintConflicts?.length) reasons.push('Konflik fingerprint: verifikasi kepemilikan sebelum menyalin template; credential lama tetap pada pemiliknya.');
    if (reasons.length) u.reason = [u.reason, ...reasons].filter(Boolean).join(' ');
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

export type BiostarUserRow = {
  usrUid: number;
  name: string | null;
  department: string | null;
  createdAt: Date | null;
  fingerprintCount: number;
  csnCount: number;
};
export type BiostarUserStats = { totalUsers: number; totalDepartments: number; totalCsn: number; totalFinger: number };
export type BiostarUserFilter = { department?: string; search?: string; createdFrom?: string; createdTo?: string };
export type BiostarUserSort = 'name' | 'department' | 'createdAt' | 'fingerprint' | 'csn';
export type BiostarUserPage = { rows: BiostarUserRow[]; total: number; page: number; pageSize: number; stats: BiostarUserStats };

function escapeLike(value: string): string {
  return value.replace(/[\\%_\[]/g, match => `\\${match}`);
}

export const USER_EXPORT_LIMIT = 50000;

function mapUserRow(row: Record<string, unknown>): BiostarUserRow {
  return {
    usrUid: Number(row.usrUid), name: (row.name as string | null) ?? null, department: (row.department as string | null) ?? null,
    createdAt: (row.createdAt as Date | null) ?? null, fingerprintCount: Number(row.fingerprintCount ?? 0), csnCount: Number(row.csnCount ?? 0),
  };
}

// CSV UTF-8 (BOM ditambahkan frontend) agar Excel membaca nama/kartu dengan benar; tidak ada dependency Excel.
// ponytail: CSV dibuka langsung Excel; ganti ke XLSX asli bila butuh format/kolom bertipe.
export function userCsv(rows: BiostarUserRow[]): string {
  const cell = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
  const stamp = (value: Date | null) => value ? new Date(value).toISOString().slice(0, 19).replace('T', ' ') : '';
  const lines = ['Nama,Department,Created,Finger,CSN'];
  for (const row of rows) lines.push([cell(row.name ?? ''), cell(row.department ?? ''), stamp(row.createdAt), row.fingerprintCount, row.csnCount].join(','));
  return lines.join('\r\n') + '\r\n';
}

// Whitelist kolom sort; nilai dari query tidak pernah masuk SQL.
const USER_SORT_COLUMNS: Record<BiostarUserSort, string> = {
  name: 'c.NM', department: 'c.DEPARTMENT', createdAt: 'c.CREATEDT', fingerprint: 'c.fingerprintCount', csn: 'c.csnCount',
};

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
        // SQL writes a missing FNGPIDX as slot 0; validate that same slot here.
        const fpKey = `${sourceUsrUid}|${fngpIdx ?? 0}`;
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

  async confirm(jobId: string, revision: number, confirmMerge = false, confirmFingerprintConflicts = false, excluded: string[] = []): Promise<ImportJob> {
    const job = this.getJob(jobId);
    if (job.status !== 'READY') throw new BadRequestException('Pekerjaan tidak siap dikonfirmasi.');
    if (!job.preview || job.preview.revision !== revision) throw new BadRequestException('Revisi preview tidak cocok. Buat preview ulang.');
    if (job.preview.users.some(u => u.status === 'Diblokir')) throw new BadRequestException('Impor diblokir: selesaikan seluruh konflik preview.');
    if (!job.parsed?.users.length) throw new BadRequestException('Tidak ada user baru atau credential baru untuk diimpor; semua user dilewati.');
    const exclude = new Set(excluded);
    const users = job.preview.users;
    if ([...exclude].some(uid => !users.some(u => u.sourceUsrUid === uid))) throw new BadRequestException('User yang dikecualikan tidak ada di preview.');
    // Pengecualian dari UI: user yang tidak dicentang tidak diimpor.
    const active = users.filter(u => !exclude.has(u.sourceUsrUid));
    if (!active.some(u => u.status !== 'Dilewati')) throw new BadRequestException('Tidak ada user yang dipilih untuk diimpor.');
    if (active.some(u => u.status === 'Digabung') && confirmMerge !== true) throw new BadRequestException('Penggabungan credential memerlukan konfirmasi eksplisit confirmMerge: true.');
    if (active.some(u => u.fingerprintConflicts?.length) && confirmFingerprintConflicts !== true) {
      throw new BadRequestException('Verifikasi kepemilikan setiap konflik fingerprint dan beri confirmFingerprintConflicts: true.');
    }
    if (this.lockedTargets.has(job.target)) throw new BadRequestException('Target sedang dipakai pekerjaan impor lain.');
    job.excluded = [...exclude];
    job.approvedTargets = users.map(u => ({ sourceUsrUid: u.sourceUsrUid, targetUsrId: u.targetUsrId, targetUsrUid: u.targetUsrUid,
      fingerprintConflicts: u.fingerprintConflicts?.map(c => ({ slot: c.slot, owners: [...c.owners] })) }));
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
    const fpRes = await pool.request().query(`SELECT TMPL0, TMPL1, USRUID, FNGPIDX FROM dbo.T_FNGPTMPL${lock}`);
    const relRes = await pool.request().query(`SELECT USRUID, CRDUID, IDX FROM dbo.T_USRCRD${lock}`);
    return { usrIds, crdCsns, users: usrRes.recordset, cards: crdRes.recordset, fingerprints: fpRes.recordset, relations: relRes.recordset };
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
    let failureStatus: JobStatus = 'FAILED';
    try {
      const pool = await this.biostarConnect();
      tx = new sql.Transaction(pool);
      await tx.begin();
      await new sql.Request(tx).query('SET XACT_ABORT ON');

      const existing = await this.fetchExistingIds(tx);
      const checked = copyPackage(job.original);
      const owners = fingerprintOwners(existing);
      skipExistingCredentials(checked, existing, job.parsed, owners);
      // User yang tidak dipilih di UI tidak diimpor; credential-nya ikut dikeluarkan.
      const excluded = new Set(job.excluded ?? []);
      for (const u of checked.preview.users) if (excluded.has(u.sourceUsrUid)) {
        u.status = 'Dilewati';
        u.reason = ['Dikecualikan oleh operator.', u.reason].filter(Boolean).join(' ');
      }
      checked.users = checked.users.filter(u => !excluded.has(u.sourceUsrUid));
      checked.fingerprints = checked.fingerprints.filter(f => !excluded.has(f.sourceUsrUid));
      checked.relations = checked.relations.filter(r => !excluded.has(r.sourceUsrUid));
      const keptCards = new Set(checked.relations.map(r => r.sourceCrdUid));
      checked.cards = checked.cards.filter(c => keptCards.has(c.sourceCrdUid));
      const approvals = new Map(job.approvedTargets.map(t => [t.sourceUsrUid, t]));
      // Check the approved rows, not just rows surviving today's slot/identity filters.
      const changedConflicts = new Set<string>();
      for (const f of job.parsed.fingerprints) {
        const approved = approvals.get(f.sourceUsrUid);
        const key = fingerprintKey(f.tml0, f.tml1);
        const found = key === null ? undefined : owners.get(key);
        const current = found && !(approved?.targetUsrUid !== undefined && found.has(approved.targetUsrUid)) ? sortedOwners(found) : [];
        const prior = approved?.fingerprintConflicts?.find(c => c.slot === f.fngpIdx)?.owners ?? [];
        if (current.length !== prior.length || current.some((owner, i) => owner !== prior[i])) changedConflicts.add(f.sourceUsrUid);
      }
      for (const u of checked.preview.users) {
        // User yang dikecualikan tidak diimpor, jadi tidak perlu divalidasi ulang.
        if (excluded.has(u.sourceUsrUid)) continue;
        // Recomputed name matches may disappear, become ambiguous or point at another account.
        // Never turn an approved new user into a merge (or vice versa) without a new preview.
        const approved = approvals.get(u.sourceUsrUid);
        if (changedConflicts.has(u.sourceUsrUid)) {
          u.status = 'Diblokir';
          u.reason = 'Konflik kepemilikan fingerprint berubah; buat preview dan verifikasi ulang.';
        } else if (!approved || approved.targetUsrUid !== u.targetUsrUid
          || ((u.status !== 'Dilewati' || u.targetUsrUid !== undefined) && approved.targetUsrId !== u.targetUsrId)
          || (u.targetUsrUid !== undefined && job.mergeState?.[u.sourceUsrUid] !== mergeState(existing, u.targetUsrUid))) {
          u.status = 'Diblokir';
          u.reason = 'Pemetaan atau credential user tujuan berubah sejak preview; buat preview dan konfirmasi ulang.';
        }
      }
      // Cek konflik USRID user baru sebelum insert apa-apa (PRD §11).
      for (const u of checked.preview.users) {
        if (excluded.has(u.sourceUsrUid)) continue;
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
      if (checked.preview.users.some(u => u.status === 'Diblokir')) {
        failureStatus = 'PREVIEW_STALE';
        throw new BadRequestException('Impor diblokir: konflik atau pemetaan tujuan berubah. Buat preview ulang.');
      }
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
      this.setStatus(job, failureStatus);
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

  // Daftar department aktif untuk filter menu User Biostar.
  async departments(): Promise<string[]> {
    const pool = await this.biostarConnect();
    const result = await pool.request().query(`SELECT DISTINCT DEPARTMENT AS department FROM dbo.T_USR
      WHERE ISNULL(DEL, 'N') <> 'Y' AND NULLIF(LTRIM(RTRIM(DEPARTMENT)), '') IS NOT NULL
      ORDER BY department`);
    return result.recordset.map(row => String(row.department));
  }

  // Halaman user: sort diterapkan ke seluruh data di SQL.
  // Sort nama/department/created memakai pagination murah (count dihitung hanya untuk halaman);
  // sort finger/CSN menghitung count semua user dulu agar urutan benar lintas halaman.
  async credentialPage(filter: BiostarUserFilter & { page: number; pageSize: number; sort?: BiostarUserSort; direction?: 'asc' | 'desc' }): Promise<BiostarUserPage> {
    const pool = await this.biostarConnect();
    const filterSql = this.userFilter(filter);
    const stats = (await filterSql.bind(pool.request()).query(`SELECT
        COUNT(*) AS totalUsers,
        COUNT(DISTINCT NULLIF(LTRIM(RTRIM(u.DEPARTMENT)), '')) AS totalDepartments,
        (SELECT COUNT(DISTINCT c.CRDCSN) FROM dbo.T_USRCRD uc JOIN dbo.T_CRD c ON c.CRDUID = uc.CRDUID
          JOIN dbo.T_USR su ON su.USRUID = uc.USRUID
          WHERE ISNULL(su.DEL, 'N') <> 'Y' AND NULLIF(LTRIM(RTRIM(c.CRDCSN)), '') IS NOT NULL) AS totalCsn,
        (SELECT COUNT(*) FROM dbo.T_FNGPTMPL f JOIN dbo.T_USR su ON su.USRUID = f.USRUID
          WHERE ISNULL(su.DEL, 'N') <> 'Y') AS totalFinger
      FROM dbo.T_USR u WHERE ${filterSql.where}`)).recordset[0] ?? {};
    const total = Number(stats.totalUsers ?? 0);
    const offset = (filter.page - 1) * filter.pageSize;
    const sort = filter.sort ?? 'name';
    const direction = filter.direction === 'desc' ? 'DESC' : 'ASC';
    const byCount = sort === 'fingerprint' || sort === 'csn';
    const column = byCount ? (sort === 'fingerprint' ? 'fingerprintCount' : 'csnCount')
      : sort === 'department' ? 'DEPARTMENT' : sort === 'createdAt' ? 'CREATEDT' : 'NM';
    const result = await filterSql.bind(pool.request()).input('offset', sql.Int, offset).input('pageSize', sql.Int, filter.pageSize)
      .query(byCount ? `;WITH c AS (
        SELECT u.USRUID, u.NM, u.DEPARTMENT, u.CREATEDT,
          (SELECT COUNT(*) FROM dbo.T_FNGPTMPL f WHERE f.USRUID = u.USRUID) AS fingerprintCount,
          (SELECT COUNT(DISTINCT cr.CRDCSN) FROM dbo.T_USRCRD uc JOIN dbo.T_CRD cr ON cr.CRDUID = uc.CRDUID
            WHERE uc.USRUID = u.USRUID AND NULLIF(LTRIM(RTRIM(cr.CRDCSN)), '') IS NOT NULL) AS csnCount
        FROM dbo.T_USR u WHERE ${filterSql.where}
      )
      SELECT c.USRUID AS usrUid, c.NM AS name, c.DEPARTMENT AS department, c.CREATEDT AS createdAt,
        c.fingerprintCount, c.csnCount
      FROM c ORDER BY c.${column} ${direction}, c.USRUID
      OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY` : `;WITH p AS (
        SELECT u.USRUID, u.NM, u.DEPARTMENT, u.CREATEDT
        FROM dbo.T_USR u WHERE ${filterSql.where}
        ORDER BY u.${column} ${direction}, u.USRUID
        OFFSET @offset ROWS FETCH NEXT @pageSize ROWS ONLY
      )
      SELECT p.USRUID AS usrUid, p.NM AS name, p.DEPARTMENT AS department, p.CREATEDT AS createdAt,
        (SELECT COUNT(*) FROM dbo.T_FNGPTMPL f WHERE f.USRUID = p.USRUID) AS fingerprintCount,
        (SELECT COUNT(DISTINCT cr.CRDCSN) FROM dbo.T_USRCRD uc JOIN dbo.T_CRD cr ON cr.CRDUID = uc.CRDUID
          WHERE uc.USRUID = p.USRUID AND NULLIF(LTRIM(RTRIM(cr.CRDCSN)), '') IS NOT NULL) AS csnCount
      FROM p ORDER BY p.${column} ${direction}, p.USRUID`);
    return {
      rows: result.recordset.map(mapUserRow),
      total, page: filter.page, pageSize: filter.pageSize,
      stats: {
        totalUsers: total,
        totalDepartments: Number(stats.totalDepartments ?? 0),
        totalCsn: Number(stats.totalCsn ?? 0),
        totalFinger: Number(stats.totalFinger ?? 0),
      },
    };
  }

  // Ekspor semua baris filter yang sama (tanpa pagination), dibatasi USER_EXPORT_LIMIT.
  async credentialExport(filter: BiostarUserFilter & { sort?: BiostarUserSort; direction?: 'asc' | 'desc' }): Promise<{ rows: BiostarUserRow[]; truncated: boolean }> {
    const pool = await this.biostarConnect();
    const filterSql = this.userFilter(filter);
    const result = await filterSql.bind(pool.request()).input('limit', sql.Int, USER_EXPORT_LIMIT + 1)
      .query(`;WITH c AS (
        SELECT u.USRUID, u.NM, u.DEPARTMENT, u.CREATEDT,
          (SELECT COUNT(*) FROM dbo.T_FNGPTMPL f WHERE f.USRUID = u.USRUID) AS fingerprintCount,
          (SELECT COUNT(DISTINCT cr.CRDCSN) FROM dbo.T_USRCRD uc JOIN dbo.T_CRD cr ON cr.CRDUID = uc.CRDUID
            WHERE uc.USRUID = u.USRUID AND NULLIF(LTRIM(RTRIM(cr.CRDCSN)), '') IS NOT NULL) AS csnCount
        FROM dbo.T_USR u WHERE ${filterSql.where}
      )
      SELECT TOP (@limit) c.USRUID AS usrUid, c.NM AS name, c.DEPARTMENT AS department, c.CREATEDT AS createdAt,
        c.fingerprintCount, c.csnCount
      FROM c ORDER BY ${USER_SORT_COLUMNS[filter.sort ?? 'name']} ${filter.direction === 'desc' ? 'DESC' : 'ASC'}, c.USRUID`);
    const rows = result.recordset.map(mapUserRow);
    return { rows: rows.slice(0, USER_EXPORT_LIMIT), truncated: rows.length > USER_EXPORT_LIMIT };
  }

  private userFilter(filter: BiostarUserFilter): { where: string; bind: (request: sql.Request) => sql.Request } {
    const conditions = [`ISNULL(u.DEL, 'N') <> 'Y'`];
    if (filter.department !== undefined) conditions.push('u.DEPARTMENT = @department');
    if (filter.search !== undefined) conditions.push(`u.NM LIKE @search ESCAPE '\\'`);
    // Tanggal dikirim sebagai YYYY-MM-DD; batas akhir inklusif seluruh hari.
    if (filter.createdFrom !== undefined) conditions.push('u.CREATEDT >= @createdFrom');
    if (filter.createdTo !== undefined) conditions.push('u.CREATEDT < DATEADD(day, 1, @createdTo)');
    return {
      where: conditions.join(' AND '),
      bind: (request: sql.Request) => {
        if (filter.department !== undefined) request.input('department', sql.NVarChar(512), filter.department);
        if (filter.search !== undefined) request.input('search', sql.NVarChar(512), `%${escapeLike(filter.search)}%`);
        if (filter.createdFrom !== undefined) request.input('createdFrom', sql.Date, filter.createdFrom);
        if (filter.createdTo !== undefined) request.input('createdTo', sql.Date, filter.createdTo);
        return request;
      },
    };
  }

  private lastIdentity(result: any): number {
    const rs = result.recordset || (Array.isArray(result.recordsets) ? result.recordsets[result.recordsets.length - 1] : undefined) || [];
    return Number(rs[0]?.newId);
  }

  isTargetLocked(target: string): boolean { return this.lockedTargets.has(target); }
}

export const biostarService = new BiostarService();

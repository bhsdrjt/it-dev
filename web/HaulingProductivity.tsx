import { useCallback, useEffect, useRef, useState } from 'react';
import { date as displayDate, value } from './TransactionCard';
import { usePermissions } from './permissions';
import type { Row } from './transaction-analysis';
import { Icon } from './Icon';
import { SkeletonPanel } from './SkeletonPanel';

type Location = { LocationID: number; strLocationName: string };
type Company = { CompanyID: number; companyName: string | null };
type CycleRow = Location & { truckRunning: number; equipmentIds: number[]; totalCount: number; validCount: number; averageMinutes: number | null; slowCount: number; arrivedCount: number; pendingCount: number; totalTonnes: number | null; tonnageCount: number; destinations: { name: string | null; truckRunning: number; equipmentIds: number[]; transactionCount: number; averageHaulingMinutes: number | null; haulingCount: number; arrivedCount: number; pendingCount: number; slowCount: number }[] };
type Result = { start: string; end: string; period: string; asOf: string; locationId: number | null; companyId?: number | null; totalCount: number; validCount: number; slowCount: number; averageMinutes: number | null; rows: CycleRow[] };
type Api = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type Navigation = {
  onOpenTransaction: (cdn: string) => void;
  onOpenTruckHistory: (target: { equipmentId: number; date: string; cdn: string | null; truck: string | null; eventAt: string }) => void;
};
type TruckFilter = { start: string; end: string; equipmentIds: number[]; locationId: number; locationName: string; destination?: string };
function RunningTrucks({ api, filter, close }: { api: Api; filter: TruckFilter; close: () => void }) {
  const [search, setSearch] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<{ rows: { EquipmentID: number; strEquipmentName: string | null; companyName: string | null }[] } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    // Maksimal 1000 ID per request agar tetap di bawah batas body backend 32kb.
    void (async () => {
      const rows: NonNullable<typeof data>['rows'] = [];
      for (let offset = 0; offset < filter.equipmentIds.length; offset += 1000) {
        if (controller.signal.aborted) return;
        const batch = await api<NonNullable<typeof data>>('/productivity/running-trucks', 'POST', { equipmentIds: filter.equipmentIds.slice(offset, offset + 1000) }, controller.signal);
        rows.push(...batch.rows);
      }
      if (!controller.signal.aborted) setData({ rows: rows.sort((a, b) => (a.strEquipmentName ?? '').localeCompare(b.strEquipmentName ?? '') || a.EquipmentID - b.EquipmentID) });
    })()
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'Daftar truck gagal dimuat.'); });
    return () => controller.abort();
  }, [api, filter, attempt]);
  const companies = new Map<string, string[]>();
  const query = search.trim().toLowerCase();
  for (const row of data?.rows ?? []) {
    const company = row.companyName?.trim() || 'Belum diisi';
    const truck = row.strEquipmentName || `Equipment #${row.EquipmentID}`;
    if (query && !company.toLowerCase().includes(query) && !truck.toLowerCase().includes(query)) continue;
    if (!companies.has(company)) companies.set(company, []);
    companies.get(company)!.push(truck);
  }
  const companyRows = [...companies].sort(([a], [b]) => a.localeCompare(b));
  return <dialog ref={dialog} className="relation-modal running-trucks-modal" aria-labelledby="running-trucks-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="panel-heading"><h2 id="running-trucks-title">Truck Running</h2><button type="button" autoFocus onClick={close}>Tutup</button></div>
    <div className="relation-modal-body">
      <p>{displayDate(filter.start)} – {displayDate(filter.end)} · Asal Loading <strong>{filter.locationName}</strong></p>
      {filter.destination !== undefined && <p>Tujuan: <strong>{filter.destination || 'Belum diisi'}</strong></p>}
      <p className="helper">Satu baris per company, daftar truck dipisahkan koma. Truck mengikuti hasil perhitungan terakhir; nama dan company memakai master terkini.</p>
      <label>Cari truck atau company<input type="search" placeholder="Nomor truck atau nama company" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></label>
      {data && data.rows.length < filter.equipmentIds.length && <p role="status">{filter.equipmentIds.length - data.rows.length} EquipmentID tidak ditemukan di master.</p>}
      {error ? <div role="alert"><p className="error">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>Coba lagi</button></div> : !data ? <p role="status">Memuat truck…</p> : !companyRows.length ? <p role="status">{query ? 'Truck atau company tidak ditemukan.' : 'Tidak ada truck pada halaman ini.'}</p> : <div className="table-scroll" tabIndex={0} role="region" aria-label="Daftar Truck Running"><table>
        <thead><tr><th scope="col">Company</th><th scope="col">List truck</th></tr></thead>
        <tbody>{companyRows.slice((page - 1) * 25, page * 25).map(([company, trucks]) => <tr key={company}><th scope="row">{company}</th><td style={{ whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{trucks.join(', ')}</td></tr>)}</tbody>
      </table></div>}
      <div className="panel-toolbar"><button type="button" disabled={page === 1 || (!data && !error)} onClick={() => setPage(value => value - 1)}>Sebelumnya</button><span>Halaman {page} · 25 company per halaman</span><button type="button" disabled={!data || page * 25 >= companyRows.length} onClick={() => setPage(value => value + 1)}>Berikutnya</button></div>
    </div>
  </dialog>;
}
function LoadingRecords({ api, filter, close, onOpenTransaction, onOpenTruckHistory }: Navigation & { api: Api; filter: { start: string; end: string; asOf: string; locationId: number | null; locationName?: string; destination?: string; arrivalStatus?: 'arrived' | 'pending'; companyId?: number; hauling?: boolean }; close: () => void }) {
  const can = usePermissions();
  const hasActions = can('transactions.view') || can('timeline.view');
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<{ rows: Row[]; hasMore: boolean } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    const query = new URLSearchParams({ start: filter.start, end: filter.end, asOf: filter.asOf, page: String(page) });
    if (filter.locationId !== null) query.set('locationId', String(filter.locationId));
    if (filter.destination !== undefined) query.set('destination', filter.destination);
    if (filter.arrivalStatus !== undefined) query.set('arrivalStatus', filter.arrivalStatus);
    if (filter.companyId !== undefined) query.set('companyId', String(filter.companyId));
    void api<{ rows: Row[]; hasMore: boolean }>(`/productivity/loading-records?${query}`, 'GET', undefined, controller.signal)
      .then(rows => { if (!controller.signal.aborted) setData(rows); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'FinalLoading gagal dimuat.'); });
    return () => controller.abort();
  }, [api, filter, page, attempt]);
  return <dialog ref={dialog} className="relation-modal" aria-labelledby="loading-records-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="panel-heading"><h2 id="loading-records-title">Data FinalLoading</h2><button type="button" autoFocus onClick={close}>Tutup</button></div>
    <div className="relation-modal-body">
      <p>{displayDate(filter.start)} – {displayDate(filter.asOf)} · {filter.locationId === null ? 'Semua asal loading' : <>Asal Loading <strong>{filter.locationName || 'Belum diisi'}</strong></>}</p>
      {filter.destination !== undefined && <p>Tujuan: <strong>{filter.destination || 'Belum diisi'}</strong></p>}
      {filter.arrivalStatus && <p>Status: <strong>{filter.arrivalStatus === 'arrived' ? 'SK sampai' : 'SK belum sampai'}</strong></p>}
      <p className="helper">Data terbaru dengan filter hasil terakhir. Koreksi transaksi setelah perhitungan dapat mengubah daftar; hitung ulang untuk menyamakan ringkasan.</p>
      {error ? <div role="alert"><p className="error">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>Coba lagi</button></div> : !data ? <p role="status">Memuat FinalLoading…</p> : <>
        {!data.rows.length ? <p role="status">Tidak ada data pada halaman ini.</p> : <div className="table-scroll" tabIndex={0} role="region" aria-label="Data FinalLoading"><table>
          <thead><tr><th scope="col">ID / SK Kirim</th><th scope="col">EquipmentID</th><th scope="col">No. truck</th><th scope="col">Company</th><th scope="col">Asal loading</th><th scope="col">Tujuan</th><th scope="col">Kosong Kirim</th><th scope="col">Muat Kirim</th>{filter.hauling && <><th scope="col">Muat Terima</th><th scope="col">Kosong Terima</th></>}{filter.hauling ? <th scope="col">Hauling time</th> : <th scope="col">Loading time</th>}{hasActions && <th scope="col" className="productivity-actions-cell">Aksi</th>}</tr></thead>
          <tbody>{data.rows.map(row => <tr key={String(row.CTFinalLoadingTonnageID)}>
            <th scope="row">#{value(row.CTFinalLoadingTonnageID)}<br />{value(row.CoalDeliveryNumber)}</th><td>{value(row.EquipmentID)}</td><td>{value(row.strEquipmentName)}</td><td>{value(row.strContractorName)}</td><td>{value(row.strStockPileName)}</td><td>{value(row.strDumpingLocationName)}</td><td>{displayDate(row.dtEmpty)}</td><td>{displayDate(row.dtLoaded)}</td>{filter.hauling && <><td>{displayDate(row.dumpingLoadedAt)}</td><td>{displayDate(row.dumpingEmptyAt)}</td></>}{filter.hauling ? <td>{minutes(typeof row.haulingMinutes === 'number' ? row.haulingMinutes : null)}</td> : <td>{minutes(typeof row.loadingMinutes === 'number' ? row.loadingMinutes : null)}</td>}
            {hasActions && <td className="productivity-actions-cell"><div className="anomaly-route-actions productivity-actions">
              {can('transactions.view') && <button type="button" disabled={typeof row.CoalDeliveryNumber !== 'string' || !row.CoalDeliveryNumber.trim()} onClick={() => {
                if (typeof row.CoalDeliveryNumber !== 'string' || !row.CoalDeliveryNumber.trim()) return;
                close(); onOpenTransaction(row.CoalDeliveryNumber);
              }}>Analisa transaksi</button>}
              {can('timeline.view') && <button type="button" disabled={typeof row.EquipmentID !== 'number' || row.EquipmentID <= 0 || typeof row.dtLoaded !== 'string' || !Number.isFinite(Date.parse(row.dtLoaded))} onClick={() => {
                if (typeof row.EquipmentID !== 'number' || row.EquipmentID <= 0 || typeof row.dtLoaded !== 'string' || !Number.isFinite(Date.parse(row.dtLoaded))) return;
                close(); onOpenTruckHistory({ equipmentId: row.EquipmentID, date: row.dtLoaded.slice(0, 10), eventAt: row.dtLoaded, cdn: typeof row.CoalDeliveryNumber === 'string' ? row.CoalDeliveryNumber : null, truck: null });
              }}>Timeline truck</button>}
            </div></td>}
          </tr>)}</tbody>
        </table></div>}
      </>}
      <div className="panel-toolbar"><button type="button" disabled={page === 1 || (!data && !error)} onClick={() => setPage(value => value - 1)}>Sebelumnya</button><span>Halaman {page} · 25 SK per halaman</span><button type="button" disabled={!data?.hasMore} onClick={() => setPage(value => value + 1)}>Berikutnya</button></div>
    </div>
  </dialog>;
}
const minutes = (value: number | null) => value === null ? '—' : `${value.toLocaleString('id-ID', { maximumFractionDigits: 2 })} menit`;
function SlowRecords({ api, filter, close, onOpenTransaction, onOpenTruckHistory }: Navigation & { api: Api; filter: { start: string; end: string; asOf: string; locationId: number | null; locationName?: string; destination?: string; arrivalStatus?: 'arrived' | 'pending'; hauling?: boolean; companyId?: number }; close: () => void }) {
  const can = usePermissions();
  const hasActions = can('transactions.view') || can('timeline.view');
  const dialog = useRef<HTMLDialogElement>(null);
  const [page, setPage] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const [data, setData] = useState<{ rows: Array<Row & { durationMinutes?: number; loadingMinutes?: number; haulingMinutes?: number; avgMinutes: number | null }>; hasMore: boolean; totalCount: number } | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setData(null); setError('');
    const query = new URLSearchParams({ start: filter.start, end: filter.end, asOf: filter.asOf, page: String(page) });
    if (filter.locationId !== null) query.set('locationId', String(filter.locationId));
    if (filter.hauling) query.set('destination', filter.destination ?? '');
    if (filter.companyId !== undefined) query.set('companyId', String(filter.companyId));
    const path = filter.hauling ? `/productivity/hauling-slow-records?${query}` : `/productivity/slow-records?${query}`;
    void api<{ rows: Array<Row & { durationMinutes?: number; loadingMinutes?: number; haulingMinutes?: number; avgMinutes: number | null }>; hasMore: boolean; totalCount: number }>(path, 'GET', undefined, controller.signal)
      .then(rows => { if (!controller.signal.aborted) setData(rows); })
      .catch(cause => { if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : 'SK di atas rata-rata gagal dimuat.'); });
    return () => controller.abort();
  }, [api, filter, page, attempt]);
  return <dialog ref={dialog} className="relation-modal" aria-labelledby="slow-records-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="panel-heading"><h2 id="slow-records-title">{filter.hauling ? 'Transaksi di atas avg hauling time' : 'SK di atas rata-rata'}</h2><button type="button" autoFocus onClick={close}>Tutup</button></div>
    <div className="relation-modal-body">
      <p>{displayDate(filter.start)} – {displayDate(filter.asOf)} · {filter.locationId === null ? 'Semua asal loading' : <>Asal Loading <strong>{filter.locationName || 'Belum diisi'}</strong></>}{filter.hauling ? ` · Tujuan ${filter.destination || 'Belum diisi'}` : ''}</p>
      <p className="helper productivity-modal-summary">{filter.hauling ? 'SK yang hauling time-nya melebihi rata-rata rute asal loading dan tujuan ini. Total transaksi lambat: ' : 'SK yang durasi loading-nya melebihi rata-rata asal loading masing-masing. Total SK lambat: '}{data ? data.totalCount : '—'}.{data?.rows.length ? <> {filter.hauling ? 'Rata-rata rute' : 'Rata-rata asal loading'}: <strong>{minutes(data.rows[0].avgMinutes)}</strong>.</> : ''}</p>
      {error ? <div role="alert"><p className="error">{error}</p><button type="button" onClick={() => setAttempt(value => value + 1)}>Coba lagi</button></div> : !data ? <p role="status">Memuat SK di atas rata-rata…</p> : <>
        {!data.rows.length ? <p role="status">Tidak ada SK yang melebihi rata-rata.</p> : <div className="table-scroll" tabIndex={0} role="region" aria-label="SK di atas rata-rata"><table>
          <thead><tr><th scope="col">ID / SK Kirim</th><th scope="col">EquipmentID</th><th scope="col">No. truck</th><th scope="col">Company</th><th scope="col">Asal loading</th><th scope="col">Tujuan</th><th scope="col">Kosong Kirim</th><th scope="col">Muat Kirim</th>{filter.hauling && <><th scope="col">Muat Terima</th><th scope="col">Kosong Terima</th></>}{filter.hauling ? <th scope="col">Hauling time</th> : <th scope="col">Loading time</th>}{hasActions && <th scope="col" className="productivity-actions-cell">Aksi</th>}</tr></thead>
          <tbody>{data.rows.map(row => <tr key={String(row.CTFinalLoadingTonnageID)}>
            <th scope="row">#{value(row.CTFinalLoadingTonnageID)}<br />{value(row.CoalDeliveryNumber)}</th><td>{value(row.EquipmentID)}</td><td>{value(row.strEquipmentName)}</td><td>{value(row.strContractorName)}</td><td>{value(row.strStockPileName)}</td><td>{value(row.strDumpingLocationName)}</td><td>{displayDate(row.dtEmpty)}</td><td>{displayDate(row.dtLoaded)}</td>{filter.hauling && <><td>{displayDate(row.dumpingLoadedAt)}</td><td>{displayDate(row.dumpingEmptyAt)}</td></>}{filter.hauling ? <td>{minutes(typeof row.haulingMinutes === 'number' ? row.haulingMinutes : null)}</td> : <td>{minutes(typeof row.loadingMinutes === 'number' ? row.loadingMinutes : typeof row.durationMinutes === 'number' ? row.durationMinutes : null)}</td>}
            {hasActions && <td className="productivity-actions-cell"><div className="anomaly-route-actions productivity-actions">
              {can('transactions.view') && <button type="button" disabled={typeof row.CoalDeliveryNumber !== 'string' || !row.CoalDeliveryNumber.trim()} onClick={() => {
                if (typeof row.CoalDeliveryNumber !== 'string' || !row.CoalDeliveryNumber.trim()) return;
                close(); onOpenTransaction(row.CoalDeliveryNumber);
              }}>Analisa transaksi</button>}
              {can('timeline.view') && <button type="button" disabled={typeof row.EquipmentID !== 'number' || row.EquipmentID <= 0 || typeof row.dtLoaded !== 'string' || !Number.isFinite(Date.parse(row.dtLoaded))} onClick={() => {
                if (typeof row.EquipmentID !== 'number' || row.EquipmentID <= 0 || typeof row.dtLoaded !== 'string' || !Number.isFinite(Date.parse(row.dtLoaded))) return;
                close(); onOpenTruckHistory({ equipmentId: row.EquipmentID, date: row.dtLoaded.slice(0, 10), eventAt: row.dtLoaded, cdn: typeof row.CoalDeliveryNumber === 'string' ? row.CoalDeliveryNumber : null, truck: null });
              }}>Timeline truck</button>}
            </div></td>}
          </tr>)}</tbody>
        </table></div>}
      </>}
      <div className="panel-toolbar"><button type="button" disabled={page === 1 || (!data && !error)} onClick={() => setPage(value => value - 1)}>Sebelumnya</button><span>Halaman {page} · 25 SK per halaman</span><button type="button" disabled={!data?.hasMore} onClick={() => setPage(value => value + 1)}>Berikutnya</button></div>
    </div>
  </dialog>;
}

export function HaulingProductivity({ api, onOpenTransaction, onOpenTruckHistory }: { api: Api } & Navigation) {
  const [period, setPeriod] = useState('day');
  const [companyId, setCompanyId] = useState('');
  const [companyOptions, setCompanyOptions] = useState<Company[]>([]);
  const [companyError, setCompanyError] = useState('');
  const [companyAttempt, setCompanyAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setCompanyError('');
    void api<Company[]>('/productivity/companies', 'GET', undefined, controller.signal)
      .then(rows => { if (!controller.signal.aborted) setCompanyOptions(rows); })
      .catch(cause => { if (!controller.signal.aborted) setCompanyError(cause instanceof Error ? cause.message : 'Daftar company gagal dimuat.'); });
    return () => controller.abort();
  }, [api, companyAttempt]);
  const [view, setView] = useState<'loading' | 'hauling'>('loading');
  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('duration');
  const [customRange, setCustomRange] = useState(false);
  const [rangeStart, setRangeStart] = useState('');
  const [rangeEnd, setRangeEnd] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [detail, setDetail] = useState<{ start: string; end: string; asOf: string; locationId: number | null; locationName?: string; destination?: string; arrivalStatus?: 'arrived' | 'pending'; hauling?: boolean; companyId?: number } | null>(null);
  const [slowDetail, setSlowDetail] = useState<typeof detail>(null);
  const [truckDetail, setTruckDetail] = useState<TruckFilter | null>(null);
  const [resultError, setResultError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const calculate = useCallback(async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true); setResult(null); setResultError('');
    try {
      const query = new URLSearchParams({ period });
      if (companyId) query.set('companyId', companyId);
      if (customRange) {
        if (!rangeStart || !rangeEnd) { setResultError('Masukkan awal dan akhir rentang.'); return; }
        const start = new Date(rangeStart), end = new Date(rangeEnd);
        if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start >= end) { setResultError('Waktu selesai harus setelah waktu mulai.'); return; }
        query.set('start', start.toISOString());
        query.set('end', end.toISOString());
      }
      const data = await api<Result>(`/productivity/loading-cycle?${query}`, 'GET', undefined, controller.signal);
      if (!controller.signal.aborted) setResult(data);
    } catch (cause) {
      if (!controller.signal.aborted) setResultError(cause instanceof Error ? cause.message : 'Perhitungan gagal.');
    } finally {
      if (!controller.signal.aborted) { pending.current = null; setBusy(false); }
    }
  }, [api, period, customRange, rangeStart, rangeEnd, companyId]);
  useEffect(() => {
    if (!customRange) void calculate();
    return () => { pending.current?.abort(); pending.current = null; };
  }, [calculate, customRange]);
  const maxAverage = Math.max(1, ...(result?.rows.map(row => row.averageMinutes ?? 0) ?? []));
  const maxHauling = Math.max(1, ...(result?.rows.flatMap(row => row.destinations.map(destination => destination.averageHaulingMinutes ?? 0)) ?? []));
  const routes = result?.rows.flatMap(row => row.destinations) ?? [];
  const routeCount = routes.length;
  const haulingSamples = routes.reduce((sum, destination) => sum + (destination.haulingCount ?? 0), 0);
  const haulingAverage = haulingSamples ? routes.reduce((sum, destination) => sum + (destination.averageHaulingMinutes ?? 0) * (destination.haulingCount ?? 0), 0) / haulingSamples : null;
  const query = search.trim().toLocaleLowerCase();
  const groups = (result?.rows ?? []).flatMap(row => view === 'loading'
    ? [{ key: String(row.LocationID), name: row.strLocationName, destination: '', average: row.averageMinutes, samples: row.validCount, count: row.totalCount }]
    : row.destinations.map(destination => ({ key: JSON.stringify([row.LocationID, destination.name]), name: row.strLocationName, destination: destination.name ?? 'Belum diisi', average: destination.averageHaulingMinutes, samples: destination.haulingCount, count: destination.transactionCount })));
  const compare = (a: typeof groups[number], b: typeof groups[number]) => sort === 'name'
    ? a.name.localeCompare(b.name) || a.destination.localeCompare(b.destination)
    : sort === 'count' ? b.count - a.count : (b.average ?? -Infinity) - (a.average ?? -Infinity);
  const visibleGroups = groups.filter(group => `${group.name} ${group.destination}`.toLocaleLowerCase().includes(query)).sort(compare);
  const loadingRows = [...(result?.rows ?? [])].filter(row => row.strLocationName.toLocaleLowerCase().includes(query))
    .sort((a, b) => compare({ key: '', name: a.strLocationName, destination: '', average: a.averageMinutes, samples: a.validCount, count: a.totalCount }, { key: '', name: b.strLocationName, destination: '', average: b.averageMinutes, samples: b.validCount, count: b.totalCount }));
  const haulingRows = (result?.rows ?? []).flatMap(row => row.destinations.map(destination => ({ row, destination })))
    .filter(({ row, destination }) => `${row.strLocationName} ${destination.name ?? 'Belum diisi'}`.toLocaleLowerCase().includes(query))
    .sort((a, b) => compare({ key: '', name: a.row.strLocationName, destination: a.destination.name ?? '', average: a.destination.averageHaulingMinutes, samples: a.destination.haulingCount, count: a.destination.transactionCount }, { key: '', name: b.row.strLocationName, destination: b.destination.name ?? '', average: b.destination.averageHaulingMinutes, samples: b.destination.haulingCount, count: b.destination.transactionCount }));
  const samples = view === 'loading' ? result?.validCount ?? 0 : haulingSamples;
  const coverage = result?.totalCount ? samples / result.totalCount * 100 : 0;
  const ranked = groups.filter(group => group.average !== null).sort((a, b) => b.average! - a.average!).slice(0, 3);
  const tableHeading = (hauling: boolean) => <>
    <div className="panel-heading"><div><h2>Perbandingan {hauling ? 'rute hauling' : 'asal loading'} <span className="count">{hauling ? haulingRows.length : loadingRows.length}</span></h2><p>Klik angka untuk memeriksa SK atau daftar truck.</p></div></div>
    <div className="productivity-table-tools"><label><span className="sr-only">Cari asal loading atau tujuan</span><input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder={hauling ? 'Cari asal loading atau tujuan…' : 'Cari asal loading…'} /></label><label><span className="sr-only">Urutan tabel</span><select aria-label="Urutan tabel durasi" value={sort} onChange={event => setSort(event.target.value)}><option value="duration">Durasi terlama</option><option value="count">SK terbanyak</option><option value="name">Nama lokasi A–Z</option></select></label></div>
    {!visibleGroups.length && <div className="empty"><h3>Tidak ada data yang cocok</h3><p>Ubah pencarian atau periode untuk melihat data lain.</p>{search && <button type="button" onClick={() => setSearch('')}>Hapus pencarian</button>}</div>}
  </>;
  const insights = <aside className="productivity-insights" aria-label="Insight durasi">
    <section className="panel"><div className="panel-heading"><h2>Cakupan perhitungan</h2></div><div className="productivity-coverage"><strong>{result?.totalCount ? coverage.toLocaleString('id-ID', { maximumFractionDigits: 1 }) + '%' : '—'}</strong><p>SK dengan waktu {view} terhitung.</p><progress max={100} value={coverage} aria-label="Persentase SK terhitung" /><div className="productivity-coverage-legend"><span>{samples} terhitung</span><span>{Math.max(0, (result?.totalCount ?? 0) - samples)} lainnya</span></div></div></section>
    <section className="panel"><div className="panel-heading"><h2>{view === 'loading' ? 'Loading terlama' : 'Rute hauling terlama'}</h2><span className="muted">Top 3</span></div><ol className="productivity-ranking">{ranked.map(group => <li key={group.key}><button type="button" onClick={() => setSearch(group.name + (group.destination ? ' ' + group.destination : ''))}><span><strong>{group.name}</strong><small>{group.destination && `${group.destination} · `}{group.samples} SK terhitung</small></span><b>{minutes(group.average)}</b></button></li>)}</ol>{!ranked.length && <p className="empty">Belum ada durasi terhitung.</p>}</section>
    <section className="productivity-explanation"><h3>Di atas rata-rata ≠ terlambat</h3><p>SK dibandingkan rata-rata {view === 'loading' ? 'asal loading' : 'rute asal dan tujuan'} yang sama. Bukan penanda pelanggaran target durasi.</p></section>
    <details className="productivity-method"><summary>Definisi & batasan perhitungan</summary><p>Loading: Kosong Kirim hingga Muat Kirim. Hauling: Muat Kirim hingga Muat Terima. Rata-rata dibobot berdasarkan jumlah SK dengan waktu terhitung, bukan rata-rata antar lokasi.</p><p>Truck Running merupakan unit unik pada hasil periode, bukan posisi real-time. Unit yang sama dapat muncul di beberapa lokasi atau rute. SK belum sampai tidak otomatis terlambat.</p><p>Pencarian hanya menyaring tabel. Ringkasan dan insight tetap mengikuti seluruh hasil periode dan company.</p></details>
  </aside>;
  return <section className="equipment-page menu-page productivity-page" aria-labelledby="hauling-productivity-title">
    {detail && <LoadingRecords api={api} filter={detail} close={() => setDetail(null)} onOpenTransaction={onOpenTransaction} onOpenTruckHistory={onOpenTruckHistory} />}
    {truckDetail && <RunningTrucks api={api} filter={truckDetail} close={() => setTruckDetail(null)} />}
    {slowDetail && <SlowRecords api={api} filter={slowDetail} close={() => setSlowDetail(null)} onOpenTransaction={onOpenTransaction} onOpenTruckHistory={onOpenTruckHistory} />}
    <div className="page-heading">
      <div><h1 id="hauling-productivity-title">Durasi Angkut</h1></div>
      {result && <p className="productivity-snapshot">Data sampai<strong>{displayDate(result.asOf)}</strong></p>}
    </div>
      <form className="productivity-controls" onSubmit={event => { event.preventDefault(); void calculate(); }}>
        <label className="productivity-period productivity-company"><span>Company truck</span><select aria-label="Company truck" value={companyId} disabled={busy} onChange={event => { setResult(null); setResultError(''); setCompanyId(event.target.value); }}>
          <option value="">Semua company</option>{companyOptions.map(company => <option key={company.CompanyID} value={company.CompanyID}>{company.companyName || `Company #${company.CompanyID}`}</option>)}
        </select></label>
        <label className="productivity-period"><span>Hari operasional</span><select aria-label="Periode produktivitas" value={customRange ? 'custom' : period} disabled={busy} onChange={event => { setResult(null); setResultError(''); setCustomRange(event.target.value === 'custom'); if (event.target.value !== 'custom') setPeriod(event.target.value); }}>
          <option value="day">Sehari penuh · 06:00–06:00</option><option value="shift1">Shift 1 · 06:00–18:00</option><option value="shift2">Shift 2 · 18:00–06:00</option><option value="custom">Rentang waktu</option>
        </select></label>
        {customRange && <div className="productivity-range">
          <label><span>Mulai</span><input type="datetime-local" required step={60} value={rangeStart} disabled={busy} onChange={event => { setResult(null); setResultError(''); setRangeStart(event.target.value); }} /></label>
          <label><span>Selesai</span><input type="datetime-local" required step={60} value={rangeEnd} disabled={busy} onChange={event => { setResult(null); setResultError(''); setRangeEnd(event.target.value); }} /></label>
        </div>}
        <button className="primary" disabled={busy} aria-busy={busy} aria-label={busy ? 'Menghitung…' : 'Hitung ulang produktivitas'}><Icon name="reload" />{busy ? 'Menghitung…' : customRange ? 'Terapkan rentang' : 'Hitung ulang'}</button>
        {result && <div className="productivity-window"><span>{displayDate(result.start)} – {displayDate(result.end)}</span><small>Hari operasional, bukan hari kalender</small></div>}
      </form>
    {companyError && <div role="alert"><p className="error">Daftar company gagal dimuat: {companyError}</p><button type="button" onClick={() => setCompanyAttempt(value => value + 1)}>Muat ulang company</button></div>}
    <nav className="view-tabs productivity-tabs" aria-label="Jenis waktu produktivitas">
      <button type="button" aria-pressed={view === 'loading'} aria-controls="productivity-loading" onClick={() => { setView('loading'); setSearch(''); }}>Loading</button>
      <button type="button" aria-pressed={view === 'hauling'} aria-controls="productivity-hauling" onClick={() => { setView('hauling'); setSearch(''); }}>Hauling</button>
      <span className="productivity-view-context">{view === 'loading' ? <>Kosong Kirim <strong>hingga Muat Kirim</strong></> : <>Muat Kirim <strong>hingga Muat Terima</strong></>}</span>
    </nav>
    <section className="productivity-results" aria-label="Hasil produktivitas">
        {resultError && <p className="error" role="alert">{resultError} Tekan Hitung ulang untuk mencoba lagi.</p>}
        {busy && <SkeletonPanel title="Durasi Angkut" rows={6} />}
        {!result && !busy && !resultError && <p role="status">Tekan Hitung ulang untuk melihat seluruh asal loading pada shift berjalan.</p>}
        {result && <section id="productivity-loading" hidden={view !== 'loading'} aria-label="Hasil loading time">
          <dl className="productivity-hauling-kpis">
            <div className="productivity-primary-metric"><dt>Rata-rata loading time</dt><dd>{minutes(result.averageMinutes)}</dd><dd className="productivity-metric-note">Dibobot berdasarkan jumlah SK · bukan target durasi</dd></div>
            <div><dt>Total</dt><dd><button type="button" aria-haspopup="dialog" disabled={!result.totalCount} onClick={() => setDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: result.locationId, locationName: result.rows.find(row => row.LocationID === result.locationId)?.strLocationName })}>{result.totalCount} SK</button></dd><dd className="productivity-metric-note">{result.validCount} SK dengan durasi terhitung · Lihat FinalLoading</dd></div>
            <div><dt>Asal Loading dengan data</dt><dd>{result.rows.length}<span className="productivity-unit"> lokasi</span></dd><dd className="productivity-metric-note">Stockpile & pit pada periode terpilih</dd></div>
            <div className="productivity-attention"><dt>SK di atas rata-rata</dt><dd><button type="button" aria-haspopup="dialog" disabled={!result.slowCount} onClick={() => setSlowDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: result.locationId })}>{result.slowCount}<span className="productivity-unit"> SK</span></button></dd><dd className="productivity-metric-note">Dibandingkan asal loading masing-masing</dd></div>
          </dl>
          <div className="productivity-workspace"><section className="panel productivity-table-panel">
          {tableHeading(false)}
          {!result.totalCount ? <p role="status">Tidak ada SK Kirim pada shift dan asal loading ini.</p> : <>
            {!result.validCount && <p role="status">Tidak ada durasi yang dapat dihitung.</p>}
            <div className="table-scroll" tabIndex={0} role="region" aria-label="Rata-rata per asal loading"><table>
              <thead><tr><th scope="col">Asal Loading</th><th scope="col">Total</th><th scope="col">Sampai</th><th scope="col">Belum sampai</th><th scope="col">Tonase netto (ton)</th><th scope="col">avg loading time</th><th scope="col">&gt; avg loading time</th><th scope="col">Truck Running</th></tr></thead>
              <tbody>{loadingRows.map(row => <tr key={row.LocationID}><th scope="row"><span className="productivity-front-name">{row.strLocationName}</span><span className="productivity-front-id">Lokasi #{row.LocationID}</span></th><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat FinalLoading ${row.strLocationName}`} disabled={!row.totalCount} onClick={() => setDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName })}>{row.totalCount}</button></td><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat ${row.strLocationName} sampai`} disabled={!row.arrivedCount} onClick={() => setDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, arrivalStatus: 'arrived' })}>{row.arrivedCount}</button></td><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat ${row.strLocationName} belum sampai`} disabled={!row.pendingCount} onClick={() => setDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, arrivalStatus: 'pending' })}>{row.pendingCount}</button></td><td>{row.totalTonnes == null ? '—' : row.totalTonnes.toLocaleString('id-ID', { maximumFractionDigits: 2 })}</td><td><span className="productivity-duration">{minutes(row.averageMinutes)}</span><meter className="productivity-duration-bar" min={0} max={maxAverage} value={row.averageMinutes ?? 0} aria-label={`avg loading time ${row.strLocationName}`} /></td><td><div className="productivity-slow-cell"><button className={row.slowCount ? 'productivity-slow-button' : ''} type="button" aria-haspopup="dialog" aria-label={`Lihat SK &gt; avg loading time ${row.strLocationName}`} disabled={!row.slowCount} onClick={() => setSlowDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName })}>{row.slowCount}</button><span>{row.validCount ? `${(row.slowCount / row.validCount * 100).toLocaleString('id-ID', { maximumFractionDigits: 1 })}% dari sampel durasi` : 'Belum ada sampel'}</span></div></td><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat Truck Running ${row.strLocationName}`} disabled={!row.truckRunning} onClick={() => setTruckDetail({ start: result.start, end: result.end, equipmentIds: row.equipmentIds, locationId: row.LocationID, locationName: row.strLocationName })}>{row.truckRunning?.toLocaleString('id-ID') ?? '—'}</button></td></tr>)}</tbody>
            </table></div>
          </>}
          <footer className="panel-footer"><span>{search ? 'Pencarian hanya menyaring tabel; ringkasan tetap seluruh filter.' : 'Durasi dihitung dari SK dengan waktu terhitung.'}</span><span>{loadingRows.length} dari {result.rows.length} lokasi</span></footer>
          </section>{view === 'loading' && insights}</div>
        </section>}
        {result && <section id="productivity-hauling" hidden={view !== 'hauling'} aria-label="Hasil hauling time">
          <dl className="productivity-hauling-kpis">
            <div className="productivity-primary-metric"><dt>Rata-rata hauling time</dt><dd>{minutes(haulingAverage)}</dd><dd className="productivity-metric-note">Dibobot berdasarkan SK dengan waktu terhitung · bukan target durasi</dd></div>
            <div><dt>Total</dt><dd><button type="button" aria-haspopup="dialog" disabled={!result.totalCount} onClick={() => setDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: result.locationId, locationName: result.rows.find(row => row.LocationID === result.locationId)?.strLocationName, hauling: true })}>{result.totalCount.toLocaleString('id-ID')} SK</button></dd><dd className="productivity-metric-note">{haulingSamples} SK dengan waktu terhitung</dd></div>
            <div><dt>Total rute</dt><dd>{routeCount}<span className="productivity-unit"> rute</span></dd><dd className="productivity-metric-note">Pasangan asal loading dan tujuan pada periode terpilih</dd></div>
            <div className="productivity-attention"><dt>SK di atas rata-rata</dt><dd>{routes.reduce((sum, route) => sum + route.slowCount, 0)}<span className="productivity-unit"> SK</span></dd><dd className="productivity-metric-note">Pilih angka per rute untuk melihat detail</dd></div>
          </dl>
          <div className="productivity-workspace"><section className="panel productivity-table-panel">
          {tableHeading(true)}
          {!result.totalCount ? <p role="status">Tidak ada SK Kirim pada periode ini.</p> : <div className="table-scroll" tabIndex={0} role="region" aria-label="Hauling time per rute"><table>
            <thead><tr><th scope="col">Asal loading</th><th scope="col">Tujuan</th><th scope="col">Total</th><th scope="col">Sampai</th><th scope="col">Belum sampai</th><th scope="col">avg hauling time</th><th scope="col">&gt; avg hauling time</th><th scope="col">SK terhitung</th><th scope="col">Truck Running</th></tr></thead>
            <tbody>{haulingRows.map(({ row, destination }) => <tr key={JSON.stringify([row.LocationID, destination.name])}>
              <th scope="row">{row.strLocationName}</th><td>{destination.name ?? 'Belum diisi'}</td>
              <td><button type="button" aria-haspopup="dialog" aria-label={`Lihat SK rute ${row.strLocationName} tujuan ${destination.name ?? 'Belum diisi'}`} onClick={() => setDetail({ hauling: true, start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, destination: destination.name ?? '' })}>{destination.transactionCount.toLocaleString('id-ID')}</button></td>
              <td><button type="button" aria-haspopup="dialog" aria-label={`Lihat SK sampai rute ${row.strLocationName} tujuan ${destination.name ?? 'Belum diisi'}`} disabled={!destination.arrivedCount} onClick={() => setDetail({ hauling: true, start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, destination: destination.name ?? '', arrivalStatus: 'arrived' })}>{destination.arrivedCount}</button></td><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat SK belum sampai rute ${row.strLocationName} tujuan ${destination.name ?? 'Belum diisi'}`} disabled={!destination.pendingCount} onClick={() => setDetail({ hauling: true, start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, destination: destination.name ?? '', arrivalStatus: 'pending' })}>{destination.pendingCount}</button></td><td><span className="productivity-duration">{minutes(destination.averageHaulingMinutes ?? null)}</span><meter className="productivity-duration-bar" min={0} max={maxHauling} value={destination.averageHaulingMinutes ?? 0} aria-label={`avg hauling time ${row.strLocationName} tujuan ${destination.name ?? 'Belum diisi'}`} /></td><td><div className="productivity-slow-cell"><button className={destination.slowCount ? 'productivity-slow-button' : ''} type="button" aria-haspopup="dialog" aria-label={`Lihat transaksi > avg hauling time ${row.strLocationName} tujuan ${destination.name ?? 'Belum diisi'}`} disabled={!destination.slowCount} onClick={() => setSlowDetail({ start: result.start, end: result.end, asOf: result.asOf, companyId: result.companyId ?? undefined, locationId: row.LocationID, locationName: row.strLocationName, destination: destination.name ?? '', hauling: true })}>{destination.slowCount}</button><span>{destination.haulingCount ? `${(destination.slowCount / destination.haulingCount * 100).toLocaleString('id-ID', { maximumFractionDigits: 1 })}% dari sampel waktu` : 'Belum ada sampel'}</span></div></td><td>{destination.haulingCount ?? 0}</td><td><button type="button" aria-haspopup="dialog" aria-label={`Lihat Truck Running ${row.strLocationName} ke ${destination.name || 'Belum diisi'}`} disabled={!destination.truckRunning} onClick={() => setTruckDetail({ start: result.start, end: result.end, equipmentIds: destination.equipmentIds, locationId: row.LocationID, locationName: row.strLocationName, destination: destination.name ?? '' })}>{destination.truckRunning?.toLocaleString('id-ID') ?? '—'}</button></td>
            </tr>)}</tbody>
          </table></div>}
          <footer className="panel-footer"><span>{search ? 'Pencarian hanya menyaring tabel; ringkasan tetap seluruh filter.' : 'Durasi dihitung dari SK dengan waktu terhitung.'}</span><span>{haulingRows.length} dari {routeCount} rute</span></footer>
          </section>{view === 'hauling' && insights}</div>
        </section>}
    </section>
  </section>;
}

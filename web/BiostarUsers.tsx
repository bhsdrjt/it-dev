import { useEffect, useState, type FormEvent } from 'react';
import { Icon } from './Icon';
import { SkeletonPanel } from './SkeletonPanel';

type Row = { usrUid: number; name: string | null; department: string | null; createdAt: string | null; fingerprintCount: number; csnCount: number };
type Stats = { totalUsers: number; totalDepartments: number; totalCsn: number; totalFinger: number };
type Page = { rows: Row[]; total: number; page: number; pageSize: number; stats: Stats };
type Api = <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
type SortKey = 'name' | 'department' | 'createdAt' | 'fingerprint' | 'csn';

const SIZES = [25, 50, 100, 250];
const SLOTS = 10;
// Skala tetap: >=5 finger penuh, jadi 1 finger tidak tampil penuh.
const fingerSlots = (count: number) => Math.min(SLOTS, Math.ceil(Math.min(count, 5) / 5 * SLOTS));
const time = (value: string | null) => value ? new Date(value).toLocaleString('id-ID', { dateStyle: 'medium', timeStyle: 'short' }) : '—';
const initials = (name: string | null) => (name || '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]!.toUpperCase()).join('') || '?';

/** Menu User Biostar: ringkasan credential, filter department, cari nama, sort per kolom, halaman server-side. */
export function BiostarUsers({ api }: { api: Api }) {
  const [departments, setDepartments] = useState<string[]>([]);
  const [department, setDepartment] = useState('');
  const [createdFrom, setCreatedFrom] = useState('');
  const [createdTo, setCreatedTo] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [sort, setSort] = useState<{ key: SortKey; direction: 'asc' | 'desc' }>({ key: 'name', direction: 'asc' });
  const [data, setData] = useState<Page | null>(null);
  const [busy, setBusy] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api<string[]>('/biostar/users/departments', 'GET', undefined, controller.signal)
      .then(rows => { if (!controller.signal.aborted) setDepartments(rows); })
      .catch(() => undefined);
    return () => controller.abort();
  }, [api]);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort: sort.key, direction: sort.direction });
    if (department) params.set('department', department);
    if (query) params.set('search', query);
    if (createdFrom) params.set('createdFrom', createdFrom);
    if (createdTo) params.set('createdTo', createdTo);
    setBusy(true);
    setError('');
    api<Page>(`/biostar/users?${params}`, 'GET', undefined, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result); })
      .catch(e => { if (!controller.signal.aborted) setError(e instanceof Error ? e.message : 'Gagal memuat user.'); })
      .finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [api, department, query, createdFrom, createdTo, page, pageSize, sort, refresh]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setPage(1);
    setQuery(search.trim());
  }

  function toggleSort(key: SortKey) {
    setPage(1);
    setSort(current => ({ key, direction: current.key === key && current.direction === 'asc' ? 'desc' : 'asc' }));
  }

  async function exportExcel() {
    if (exporting) return;
    const params = new URLSearchParams({ sort: sort.key, direction: sort.direction });
    if (department) params.set('department', department);
    if (query) params.set('search', query);
    if (createdFrom) params.set('createdFrom', createdFrom);
    if (createdTo) params.set('createdTo', createdTo);
    setExporting(true);
    setError('');
    try {
      const result = await api<{ csv: string; filename: string; truncated: boolean }>(`/biostar/users/export?${params}`);
      // BOM agar Excel membaca UTF-8; file CSV dibuka langsung di Excel.
      const url = URL.createObjectURL(new Blob([`\uFEFF${result.csv}`], { type: 'text/csv;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = result.filename;
      anchor.click();
      URL.revokeObjectURL(url);
      if (result.truncated) setError(`Ekspor dibatasi 50000 baris pertama. Persempit filter untuk data lengkap.`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Gagal mengekspor user.');
    } finally {
      setExporting(false);
    }
  }

  const header = (key: SortKey, label: string) => <th scope="col" aria-sort={sort.key === key ? (sort.direction === 'asc' ? 'ascending' : 'descending') : 'none'}>
    <button type="button" className="sort-header" title={`Urutkan ${label}`} onClick={() => toggleSort(key)}>
      {label}<span className="sort-arrow" aria-hidden="true">{sort.key === key ? (sort.direction === 'asc' ? '▲' : '▼') : ''}</span>
    </button>
  </th>;

  const total = data?.total ?? 0;
  const stats = data?.stats;
  const from = data && data.rows.length ? (data.page - 1) * data.pageSize + 1 : 0;
  const to = data ? (data.page - 1) * data.pageSize + data.rows.length : 0;
  const pages = Math.max(1, Math.ceil(total / pageSize));

  if (!data && busy) return <SkeletonPanel title="User Biostar" subtitle="Membaca user, fingerprint, dan CSN dari database BioStar." rows={6} />;

  return <section className="equipment-page menu-page biostar-users-page" aria-labelledby="biostar-users-title">
    <div className="page-heading">
      <div>
        <h1 id="biostar-users-title">User Biostar</h1>
      </div>
      <div className="heading-actions">
        <button className="icon-button" title="Ekspor Excel (CSV)" aria-label="Ekspor Excel (CSV)" aria-busy={exporting} onClick={() => void exportExcel()} disabled={busy || exporting}><Icon name="download" /></button>
        <button className="icon-button" title="Muat ulang" aria-label="Muat ulang" aria-busy={busy} onClick={() => setRefresh(value => value + 1)} disabled={busy}><Icon name="reload" /></button>
      </div>
    </div>
    {stats && <section className="summary biostar-users-summary" aria-label="Ringkasan user BioStar">
      <div><span>Total user</span><strong>{stats.totalUsers}</strong></div>
      <div><span>Total department</span><strong>{stats.totalDepartments}</strong></div>
      <div><span>Total CSN</span><strong>{stats.totalCsn}</strong></div>
      <div><span>Total finger</span><strong>{stats.totalFinger}</strong></div>
    </section>}
    {error && <div className="error-banner" role="alert">
      <span>{error}</span>
      <button onClick={() => setRefresh(value => value + 1)} disabled={busy}>Coba lagi</button>
    </div>}
    <section className="panel registry biostar-users-panel" aria-label="User dan credential">
      <div className="panel-heading">
        <div>
          <h2>User dan credential <span className="count">{total}</span></h2>
        </div>
        <span className="small-tag">BIOSTAR</span>
      </div>
      <div className="panel-toolbar biostar-users-filters">
        <form role="search" onSubmit={submit}>
          <label className="search-label">Cari nama<input type="search" value={search} onChange={e => setSearch(e.target.value)} maxLength={255} placeholder="Cari nama user" disabled={busy} autoComplete="off" /></label>
          <button type="submit" disabled={busy}>Cari</button>
        </form>
        <label>Department<select value={department} onChange={e => { setDepartment(e.target.value); setPage(1); }} disabled={busy}>
          <option value="">Semua department</option>
          {departments.map(name => <option key={name} value={name}>{name}</option>)}
        </select></label>
        <label>Created dari<input type="date" value={createdFrom} max={createdTo || undefined} onChange={e => { setCreatedFrom(e.target.value); setPage(1); }} disabled={busy} /></label>
        <label>sampai<input type="date" value={createdTo} min={createdFrom || undefined} onChange={e => { setCreatedTo(e.target.value); setPage(1); }} disabled={busy} /></label>
        <label>Baris<select value={pageSize} onChange={e => { setPageSize(Number(e.target.value)); setPage(1); }} disabled={busy}>
          {SIZES.map(size => <option key={size} value={size}>{size}</option>)}
        </select></label>
      </div>
      <div className="table-scroll biostar-users-table" tabIndex={0} role="region" aria-label="Daftar user BioStar" aria-busy={busy}>
        <table>
          <thead>
            <tr>
              {header('name', 'Nama')}
              {header('department', 'Department')}
              {header('createdAt', 'Created')}
              {header('fingerprint', 'Finger')}
              {header('csn', 'CSN')}
            </tr>
          </thead>
          <tbody>
            {data?.rows.map(row => <tr key={row.usrUid}>
              <td><div className="biostar-user"><span className="biostar-avatar" aria-hidden="true">{initials(row.name)}</span><span>{row.name || <span className="muted">Tanpa nama</span>}</span></div></td>
              <td>{row.department || <span className="muted">—</span>}</td>
              <td className="mono">{time(row.createdAt)}</td>
              <td><span className="biostar-finger" title={`${row.fingerprintCount} fingerprint`}>
                <span className="biostar-finger-bar">{Array.from({ length: SLOTS }, (_, index) => <i key={index} className={index < fingerSlots(row.fingerprintCount) ? 'on' : ''} />)}</span>
                <span className="mono">{row.fingerprintCount}</span>
              </span></td>
              <td>{row.csnCount ? <span className="biostar-csn ok">{row.csnCount} kartu</span> : <span className="biostar-csn">Belum</span>}</td>
            </tr>)}
          </tbody>
        </table>
      </div>
      {!busy && data && !data.rows.length && <div className="empty">
        <span className="empty-number">00</span>
        <h3>User tidak ditemukan</h3>
        <p>{query || department || createdFrom || createdTo ? 'Coba ubah kata pencarian, department, atau rentang tanggal.' : 'Belum ada user aktif di database BioStar.'}</p>
      </div>}
      <footer className="panel-footer">
        <span role="status">{busy ? 'Memuat user…' : `${from}–${to} dari ${total} user`}</span>
        <nav className="anomaly-pagination" aria-label="Halaman daftar user">
          <button type="button" disabled={busy || page === 1} onClick={() => setPage(value => Math.max(1, value - 1))} aria-label="Halaman sebelumnya">‹</button>
          <span>Halaman {page} / {pages}</span>
          <button type="button" disabled={busy || page >= pages} onClick={() => setPage(value => value + 1)} aria-label="Halaman berikutnya">›</button>
        </nav>
      </footer>
    </section>
  </section>;
}

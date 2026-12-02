import { usePermissions } from './permissions';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Icon } from './Icon';

type Severity = 'critical' | 'warning';
type Category = 'pairing' | 'location' | 'time';
type Range = '24h' | '7d' | 'month';
type Anomaly = {
  id: string;
  code: string;
  severity: Severity;
  category: Category;
  title: string;
  detail: string;
  cdn: string | null;
  truck: string | null;
  equipmentId: number | null;
  loadingId: number | null;
  dumpingId: number | null;
  eventAt: string;
};
type Props = {
  api: <T>(path: string, method?: string, body?: unknown, signal?: AbortSignal) => Promise<T>;
  onOpenTransaction: (cdn: string) => void;
  onOpenTruckHistory: (target: { equipmentId: number; date: string; cdn: string | null; truck: string | null; eventAt: string }) => void;
};

// Rentang mengikuti jam browser; server memakai nilai yang sama apa adanya.
const rangeStart = (range: Range, now: number) => range === 'month'
  ? Date.UTC(new Date(now).getUTCFullYear(), new Date(now).getUTCMonth(), 1)
  : now - ({ '24h': 24, '7d': 7 * 24 } as Record<'24h' | '7d', number>)[range] * 60 * 60 * 1000;
const sqlDate = (value: number) => new Date(value).toISOString().slice(0, 19).replace('T', ' ');
const severityOrder: Record<Severity, number> = { critical: 0, warning: 1 };
const severityLabel: Record<Severity, string> = { critical: 'Kritis', warning: 'Warning' };
const categoryLabel: Record<Category, string> = {
  pairing: 'Pasangan',
  location: 'Lokasi',
  time: 'Waktu',
};
const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

function formatEvent(value: string) {
  const [date, time = ''] = value.split('T');
  const [year, month, day] = date.split('-');
  const monthName = months[Number(month) - 1];
  return monthName ? `${Number(day)} ${monthName} ${year} · ${time.slice(0, 8)}` : value;
}

function formatDay(value: string) {
  const [, month, day] = value.split('-');
  return `${day}/${month}`;
}

function RouteDialog({ row, close, openTransaction, openTruckHistory }: {
  row: Anomaly;
  close: () => void;
  openTransaction: (cdn: string) => void;
  openTruckHistory: (target: { equipmentId: number; date: string; cdn: string | null; truck: string | null; eventAt: string }) => void;
}) {
  const can = usePermissions();
  const dialog = useRef<HTMLDialogElement>(null);
  const date = row.eventAt.slice(0, 10);
  useEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected && trigger.offsetParent !== null) trigger.focus();
    };
  }, []);
  return <dialog ref={dialog} className="anomaly-route-modal" aria-labelledby="anomaly-route-title" onCancel={event => { event.preventDefault(); close(); }}>
    <div className="panel-heading">
      <div><span className="section-index">PEMERIKSAAN TEMUAN</span><h2 id="anomaly-route-title">Detail anomali</h2></div>
      <button type="button" autoFocus onClick={close}>Tutup</button>
    </div>
    <div className="anomaly-route-body">
      <span className={`anomaly-severity ${row.severity}`}>{severityLabel[row.severity]}</span>
      <h3 className="anomaly-route-finding">{row.title}</h3>
      <p className="anomaly-route-description">{row.detail}</p>
      <dl className="anomaly-route-facts">
        <div><dt>Nomor SK</dt><dd>{row.cdn ?? '—'}</dd></div>
        <div><dt>Truck / Equipment</dt><dd>{row.truck ?? '—'} / #{row.equipmentId ?? '—'}</dd></div>
        <div><dt>Waktu temuan</dt><dd>{formatEvent(row.eventAt)}</dd></div>
        <div><dt>Kategori</dt><dd>{categoryLabel[row.category]}</dd></div>
        <div><dt>Kode</dt><dd>{row.code}</dd></div>
        <div><dt>ID Kirim / Terima</dt><dd>{row.loadingId ?? '—'} / {row.dumpingId ?? '—'}</dd></div>
      </dl>
      <p className="helper">Analisa transaksi memakai SK; Timeline truck memakai truck, dengan rentang 3 jam sebelum dan 5 jam setelah waktu temuan. Data dimuat otomatis saat halaman tujuan dibuka.</p>
      <div className="anomaly-route-actions">
        <button type="button" hidden={!can('transactions.view')} className="primary anomaly-route-transaction" disabled={!row.cdn} onClick={() => {
          if (!row.cdn) return;
          close();
          openTransaction(row.cdn);
        }}>Analisa transaksi</button>
        <button type="button" hidden={!can('timeline.view')} className="anomaly-route-timeline" disabled={!row.equipmentId} onClick={() => {
          if (!row.equipmentId) return;
          close();
          openTruckHistory({ equipmentId: row.equipmentId, date, cdn: row.cdn, truck: row.truck, eventAt: row.eventAt });
        }}>Timeline truck</button>
      </div>
    </div>
  </dialog>;
}

export function AnomalyDashboard({ api, onOpenTransaction, onOpenTruckHistory }: Props) {
  const can = usePermissions();
  const hasRoutes = can('transactions.view') || can('timeline.view');
  const [now, setNow] = useState(() => Date.now());
  const [range, setRange] = useState<Range>('7d');
  const [truck, setTruck] = useState('');
  const [cdn, setCdn] = useState('');
  const [severity, setSeverity] = useState<'all' | Severity>('all');
  const [category, setCategory] = useState<'all' | Category>('all');
  const [rows, setRows] = useState<Anomaly[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [refreshedAt, setRefreshedAt] = useState('—');
  const [routeRow, setRouteRow] = useState<Anomaly | null>(null);
  const [order, setOrder] = useState<'priority' | 'latest'>('priority');
  const [page, setPage] = useState(1);

  const start = rangeStart(range, now);
  useEffect(() => {
    let cancelled = false;
    const query = new URLSearchParams({ start: sqlDate(start), end: sqlDate(now) });
    if (truck.trim()) query.set('truck', truck.trim());
    if (cdn.trim()) query.set('cdn', cdn.trim());
    if (severity !== 'all') query.set('severity', severity);
    if (category !== 'all') query.set('category', category);
    setLoading(true);
    setError('');
    api<{ anomalies: Anomaly[] }>(`/anomalies?${query}`, 'GET', undefined, undefined)
      .then(({ anomalies }) => {
        if (cancelled) return;
        // id hanya untuk key React; SP tidak mengirim kolom id.
        setRows(anomalies.map((row, index) => ({ ...row, id: `${row.code}-${row.loadingId ?? row.dumpingId ?? index}-${row.eventAt}` })));
        setPage(1);
        setRefreshedAt(new Intl.DateTimeFormat('id-ID', { dateStyle: 'medium', timeStyle: 'medium' }).format(new Date()));
      })
      .catch(err => { if (!cancelled) setError(err instanceof Error ? err.message : 'Gagal memuat anomali.'); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [api, start, now, truck, cdn, severity, category]);

  const filtered = useMemo(() => [...rows]
    .sort((a, b) => (order === 'priority' ? severityOrder[a.severity] - severityOrder[b.severity] : 0) || b.eventAt.localeCompare(a.eventAt)),
  [rows, order]);
  const pages = Math.max(1, Math.ceil(filtered.length / 6));
  const currentPage = Math.min(page, pages);
  const pageRows = filtered.slice((currentPage - 1) * 6, currentPage * 6);
  const rangeLabel = range === '24h' ? '24 jam terakhir' : range === '7d' ? '7 hari terakhir' : 'bulan berjalan';

  const stats = useMemo(() => ({
    critical: filtered.filter(row => row.severity === 'critical').length,
    warning: filtered.filter(row => row.severity === 'warning').length,
    sku: new Set(filtered.map(row => row.cdn).filter((value): value is string => Boolean(value))).size,
    truck: new Set(filtered.map(row => row.truck).filter((value): value is string => Boolean(value))).size,
  }), [filtered]);

  const trend = useMemo(() => {
    const groups = new Map<string, { day: string; critical: number; warning: number; total: number }>();
    const firstDay = Date.parse(new Date(start).toISOString().slice(0, 10) + 'T00:00:00Z');
    for (let time = firstDay; time <= now; time += 24 * 60 * 60 * 1000) {
      const day = new Date(time).toISOString().slice(0, 10);
      groups.set(day, { day, critical: 0, warning: 0, total: 0 });
    }
    filtered.forEach(row => {
      const day = row.eventAt.slice(0, 10);
      const current = groups.get(day);
      if (!current) return;
      current[row.severity] += 1;
      current.total += 1;
    });
    return [...groups.values()];
  }, [filtered, start, now]);
  const maxTrend = Math.max(1, ...trend.map(day => day.total));

  const topCodes = useMemo(() => {
    const groups = new Map<string, { code: string; title: string; severity: Severity; total: number }>();
    filtered.forEach(row => {
      const key = `${row.code}:${row.severity}`;
      const current = groups.get(key);
      if (current) current.total += 1;
      else groups.set(key, { code: row.code, title: row.title, severity: row.severity, total: 1 });
    });
    return [...groups.values()]
      .sort((a, b) => b.total - a.total || severityOrder[a.severity] - severityOrder[b.severity])
      .slice(0, 5);
  }, [filtered]);
  const maxCode = Math.max(1, ...topCodes.map(item => item.total));

  const topTrucks = useMemo(() => {
    const groups = new Map<string, { truck: string; total: number; critical: number }>();
    filtered.forEach(row => {
      if (!row.truck) return;
      const current = groups.get(row.truck);
      if (current) {
        current.total += 1;
        if (row.severity === 'critical') current.critical += 1;
      } else {
        groups.set(row.truck, { truck: row.truck, total: 1, critical: row.severity === 'critical' ? 1 : 0 });
      }
    });
    return [...groups.values()]
      .sort((a, b) => b.critical - a.critical || b.total - a.total)
      .slice(0, 5);
  }, [filtered]);
  function exportCsv() {
    if (loading || error || !filtered.length) return;
    const cell = (value: string | number | null) => {
      const text = String(value ?? '');
      return '"' + (/^\s*[=+@-]|^[\t\r\n]/.test(text) ? "'" : '') + text.replaceAll('"', '""') + '"';
    };
    const text = [['Severity', 'Kode', 'Anomali', 'Detail', 'SK', 'Truck', 'EquipmentID', 'Waktu'],
      ...filtered.map(row => [severityLabel[row.severity], row.code, row.title, row.detail, row.cdn, row.truck, row.equipmentId, row.eventAt])]
      .map(row => row.map(cell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob(['\uFEFF' + text], { type: 'text/csv;charset=utf-8' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `anomali-transaksi-${new Date(now).toISOString().slice(0, 10)}.csv`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function resetFilters() {
    setRange('7d');
    setTruck('');
    setCdn('');
    setSeverity('all');
    setCategory('all');
    setOrder('priority');
    setPage(1);
  }

  return <div className="anomaly-page">
    <div className="page-heading">
      <div>
        <h1 id="anomalies-title">Anomali transaksi</h1>
      </div>
      <div className="heading-actions">
        <div className="anomaly-refresh-meta">
          <span className="muted">Diperbarui <strong className="mono">{refreshedAt}</strong></span>
        </div>
        <button type="button" className="icon-button" title="Refresh" aria-label="Refresh" disabled={loading} onClick={() => setNow(Date.now())}><Icon name="reload" /></button>
        <button type="button" className="primary anomaly-export" onClick={exportCsv} disabled={loading || !!error || !filtered.length} aria-label="Ekspor laporan anomali"><Icon name="download" /><span>Ekspor laporan</span></button>
      </div>
    </div>

    <section className="anomaly-kpis" aria-label="Ringkasan anomali" aria-busy={loading}>
      <dl className="anomaly-kpi total">
        <dt>Total temuan</dt>
        <dd>{loading || error ? '—' : filtered.length.toLocaleString('id-ID')}</dd>
        <dd className="anomaly-kpi-note">{formatDay(new Date(start).toISOString().slice(0, 10))}–{formatDay(new Date(now).toISOString().slice(0, 10))} · {new Date(now).getUTCFullYear()}</dd>
      </dl>
      <dl className="anomaly-kpi critical">
        <dt>Kritis</dt>
        <dd>{loading || error ? '—' : stats.critical.toLocaleString('id-ID')}</dd>
        <dd className="anomaly-kpi-note"><button type="button" className="anomaly-critical-shortcut" disabled={loading || !!error || !stats.critical} onClick={() => setSeverity('critical')}>Periksa prioritas</button></dd>
      </dl>
      <dl className="anomaly-kpi warning">
        <dt>Warning</dt>
        <dd>{loading || error ? '—' : stats.warning.toLocaleString('id-ID')}</dd>
        <dd className="anomaly-kpi-note">Perlu ditinjau lebih lanjut</dd>
      </dl>
      <dl className="anomaly-kpi impact">
        <dt>SK terdampak</dt>
        <dd>{loading || error ? '—' : stats.sku.toLocaleString('id-ID')}</dd>
        <dd className="anomaly-kpi-note">Surat kirim unik</dd>
      </dl>
      <dl className="anomaly-kpi">
        <dt>Truck terdampak</dt>
        <dd>{loading || error ? '—' : stats.truck.toLocaleString('id-ID')}</dd>
        <dd className="anomaly-kpi-note">Unit dalam rentang terpilih</dd>
      </dl>
    </section>

    <section className="panel anomaly-filters" aria-label="Filter anomali">
      <div className="anomaly-filter-range">
        <span>Rentang</span>
        <div className="anomaly-range" role="group" aria-label="Rentang waktu">
          {(['24h', '7d', 'month'] as Range[]).map(value => <button key={value} type="button" aria-pressed={range === value} onClick={() => setRange(value)}>
            {value === '24h' ? '24 jam' : value === '7d' ? '7 hari' : 'Bulan berjalan'}
          </button>)}
        </div>
      </div>
      <label>Truck<input type="search" value={truck} onChange={event => setTruck(event.target.value)} placeholder="Contoh: TR10040" autoComplete="off" /></label>
      <label>Nomor SK / CoalDeliveryNumber<input type="search" value={cdn} onChange={event => setCdn(event.target.value)} placeholder="Contoh: AB260029085" autoComplete="off" /></label>
      <label>Severity<select value={severity} onChange={event => setSeverity(event.target.value as 'all' | Severity)}>
        <option value="all">Semua</option>
        <option value="critical">Kritis</option>
        <option value="warning">Warning</option>
      </select></label>
      <label>Kategori<select value={category} onChange={event => setCategory(event.target.value as 'all' | Category)}>
        <option value="all">Semua</option>
        <option value="pairing">Pasangan</option>
        <option value="location">Lokasi</option>
        <option value="time">Waktu</option>
      </select></label>
      <button type="button" className="anomaly-reset" title="Reset filter" aria-label="Reset filter" onClick={resetFilters}><Icon name="reset" /></button>
    </section>

    {loading ? (
    <section className="panel anomaly-skeleton" aria-label="Memuat data anomali" aria-busy="true">
      <div className="panel-heading">
        <div><h2>Memuat temuan…</h2></div>
      </div>
      <div className="anomaly-skeleton-body">
        <div className="skeleton-row">
          <div className="skeleton-block skeleton-wide"></div>
          <div className="skeleton-block skeleton-narrow"></div>
        </div>
        <div className="skeleton-row">
          <div className="skeleton-block skeleton-wide"></div>
          <div className="skeleton-block skeleton-narrow"></div>
          <div className="skeleton-block skeleton-narrow"></div>
        </div>
        <div className="skeleton-row">
          <div className="skeleton-block skeleton-wide"></div>
          <div className="skeleton-block skeleton-narrow"></div>
          <div className="skeleton-block skeleton-narrow"></div>
          <div className="skeleton-block skeleton-narrow"></div>
        </div>
        <div className="skeleton-row">
          <div className="skeleton-block skeleton-wide"></div>
          <div className="skeleton-block skeleton-narrow"></div>
          <div className="skeleton-block skeleton-narrow"></div>
        </div>
      </div>
    </section>
    ) : error ? <div className="error-banner" role="alert"><span>{error}</span><button type="button" onClick={() => setNow(Date.now())}>Coba lagi</button></div> : (
      <div className={`anomaly-grid anomaly-main-grid${filtered.length ? '' : ' is-empty'}`}>
        <section className="panel anomaly-panel anomaly-table-panel" aria-labelledby="anomaly-table-title">
          <div className="panel-heading">
            <div><h2 id="anomaly-table-title">Daftar temuan <span className="count">{filtered.length}</span></h2></div>
            <label className="anomaly-order"><span className="sr-only">Urutan temuan</span><select value={order} onChange={event => { setOrder(event.target.value as 'priority' | 'latest'); setPage(1); }}><option value="priority">Prioritas tertinggi</option><option value="latest">Waktu terbaru</option></select></label>
          </div>
          {stats.critical > 0 && <div className="anomaly-priority"><span><strong>{stats.critical} temuan kritis</strong> membutuhkan pemeriksaan lebih dulu.</span><button type="button" className="anomaly-review" onClick={() => setSeverity('critical')}>Tinjau sekarang</button></div>}
          {filtered.length ? <div className="table-scroll">
            <table className="anomaly-table">
              <thead>
                <tr>
                  <th scope="col">Severity</th>
                  <th scope="col">Anomali / Surat kirim</th>
                  <th scope="col">Truck</th>
                  <th scope="col">Waktu</th>
                  <th scope="col" hidden={!hasRoutes}><span className="sr-only">Aksi</span></th>
                </tr>
              </thead>
              <tbody>
                {pageRows.map(row => <tr key={row.id} className={row.severity === 'critical' ? 'anomaly-row-critical' : undefined}>
                  <td><span className={`anomaly-severity ${row.severity}`}>{severityLabel[row.severity]}</span></td>
                  <td>
                    <strong title={`${row.code} · ${categoryLabel[row.category]} · K ${row.loadingId ?? '—'} / T ${row.dumpingId ?? '—'}`}>{row.title}</strong>
                    <p className="anomaly-detail" title={row.detail}>{row.detail}</p>
                    <p className="anomaly-finding-cdn">SK <span className="mono">{row.cdn ?? '—'}</span></p>
                    <span className="anomaly-mobile-meta">{row.truck ?? '—'} · {formatEvent(row.eventAt)}</span>
                  </td>
                  <td><span className="mono">{row.truck ?? '—'}</span>{row.equipmentId !== null && <span className="anomaly-sub">#{row.equipmentId}</span>}</td>
                  <td><span className="anomaly-time">{formatEvent(row.eventAt)}</span></td>
                  <td hidden={!hasRoutes}><button type="button" className="anomaly-open" title="Buka analisa" aria-label="Buka analisa" hidden={!(can('transactions.view') && row.cdn) && !(can('timeline.view') && row.equipmentId)} onClick={() => setRouteRow(row)}><Icon name="open" /></button></td>
                </tr>)}
              </tbody>
            </table>
          </div> : <div className="anomaly-empty">
            <h3>Tidak ada temuan pada filter ini</h3>
            <p>Periode {range === '24h' ? '24 jam terakhir' : range === '7d' ? '7 hari terakhir' : 'bulan berjalan'}. Ubah rentang atau filter untuk memeriksa transaksi lain.</p>
            <button type="button" onClick={resetFilters}>Reset filter</button>
          </div>}
          <footer className="panel-footer"><span role="status">{filtered.length ? `${(currentPage - 1) * 6 + 1}–${Math.min(currentPage * 6, filtered.length)} dari ${filtered.length} temuan` : '0 temuan'}</span>
            <nav className="anomaly-pagination" aria-label="Halaman daftar temuan">
              <button type="button" disabled={currentPage === 1} onClick={() => setPage(currentPage - 1)} aria-label="Halaman sebelumnya">‹</button>
              <span>Halaman {currentPage} / {pages}</span>
              <button type="button" disabled={currentPage === pages} onClick={() => setPage(currentPage + 1)} aria-label="Halaman berikutnya">›</button>
            </nav>
          </footer>
        </section>

        <aside className="anomaly-side" aria-label="Insight temuan">
          <section className="panel anomaly-panel anomaly-trend" aria-labelledby="anomaly-trend-title">
            <div className="panel-heading"><h2 id="anomaly-trend-title">Tren temuan</h2><div className="anomaly-legend"><span><i className="critical" />Kritis</span><span><i className="warning" />Warning</span></div></div>
            <div className="anomaly-trend-body">
              <p className="anomaly-trend-total"><strong>{filtered.length}</strong><span>{rangeLabel}</span></p>
              <div className="anomaly-bars" role="img" aria-label={trend.map(day => `${day.day}: ${day.critical} kritis, ${day.warning} warning`).join('; ')}>
                {trend.map(day => <div className="anomaly-bar-day" key={day.day} title={`${day.day}: ${day.total} temuan`}>
                  <div className="anomaly-bar-stack">
                    {day.critical > 0 && <span className="anomaly-bar critical" style={{ height: `${day.critical / maxTrend * 84}px` }} />}
                    {day.warning > 0 && <span className="anomaly-bar warning" style={{ height: `${day.warning / maxTrend * 84}px` }} />}
                  </div><small>{day.day.slice(8)}</small>
                </div>)}
              </div>
              <p className="anomaly-chart-summary">{filtered.length ? `Puncak harian: ${Math.max(...trend.map(day => day.total))} temuan · ${formatDay(trend[0].day)}–${formatDay(trend[trend.length - 1].day)}` : 'Tidak ada temuan pada filter ini.'}</p>
            </div>
          </section>
          <section className="panel anomaly-panel" aria-labelledby="anomaly-codes-title">
            <div className="panel-heading"><h2 id="anomaly-codes-title">Anomali paling sering</h2><span className="small-tag">TOP 5</span></div>
            {topCodes.length ? <ul className="anomaly-code-list">
              {topCodes.map(item => <li key={`${item.code}-${item.severity}`}>
                <div className="anomaly-code-row"><span><strong title={item.code}>{item.title}</strong><small className={`anomaly-severity-text ${item.severity}`}>{severityLabel[item.severity]} · {Math.round(item.total / filtered.length * 100)}% dari temuan</small></span><strong>{item.total}</strong></div>
                <div className="anomaly-code-bar"><span style={{ width: `${item.total / maxCode * 100}%` }} /></div>
              </li>)}
            </ul> : <div className="empty compact"><p>Tidak ada kategori ditemukan.</p></div>}
          </section>
          {topTrucks.length > 0 && <section className="panel anomaly-panel" aria-labelledby="anomaly-trucks-title">
            <div className="panel-heading">
              <div><h2 id="anomaly-trucks-title">Truck paling terdampak</h2></div>
              <span className="small-tag">TOP 5</span>
            </div>
            {topTrucks.length ? <ul className="anomaly-truck-list">
              {topTrucks.map(item => <li key={item.truck}>
                <button type="button" className="anomaly-truck-row" aria-label={`Filter truck ${item.truck}`} onClick={() => setTruck(item.truck)}>
                  <span><strong className="mono">{item.truck}</strong><small>{item.critical ? `${item.critical} kritis` : 'Warning'}</small></span>
                  <span>{item.total} temuan <Icon name="open" /></span>
                </button>
              </li>)}
            </ul> : <div className="empty compact"><h3>Belum ada truck</h3><p>Filter saat ini tidak menyertakan truck.</p></div>}
          </section>}

          <details className="panel anomaly-panel anomaly-help">
            <summary>Prioritas pemeriksaan dan batasan data</summary>
            <div className="anomaly-help-body">
              <p><strong>Kritis</strong> — Kirim lebih dari 2 hari tanpa pasangan Terima, atau Kirim lebih dari 7 hari tanpa pasangan Terima.</p>
              <p><strong>Warning</strong> — LoadingLocation Kirim kosong, Kirim berpasangan ke Terima yang sudah dihapus, Kirim berpasangan ke Terima selanjutnya sehingga ada Terima sebelumnya yang belum berpasangan, SK kirim berpasangan SK terima yang dtEmpty ≤ dtLoaded SK kirim, atau CDN Kirim dan Terima berbeda.</p>
              <p className="helper">Dashboard hanya menunjukkan indikasi. Periksa bukti dan relasi di menu Analisa transaksi; tidak ada perubahan data otomatis.</p>
            </div>
          </details>
        </aside>
      </div>
  )}

  {routeRow && <RouteDialog row={routeRow} close={() => setRouteRow(null)} openTransaction={onOpenTransaction} openTruckHistory={onOpenTruckHistory} />}
</div>;
}

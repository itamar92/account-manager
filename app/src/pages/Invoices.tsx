import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { del, get, post, nis } from '../api';
import { SyncButton } from '../SyncButton';
import {
  Button, Modal, StatusBadge, DataTable, FilterBar, PageHeader, PeriodSelect, SearchInput,
  filterClass, textMatch, usePeriodFilter,
} from '../ui';
import { MorningIssueModal } from './MorningIssueModal';

export function Invoices() {
  const [invoices, setInvoices] = useState<any[]>([]);
  const [searchParams, setSearchParams] = useSearchParams();
  // A link can open the page on one status — «לגבייה» in מה דורש טיפול opens it on «באיחור».
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get('status') ?? '');
  const [search, setSearch] = useState('');
  const overdue = statusFilter === 'overdue';
  // Opens on the year you are working in; older years are a deliberate step back.
  const period = usePeriodFilter();
  const [detail, setDetail] = useState<any | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [issuing, setIssuing] = useState(false);

  const load = () => {
    // «באיחור» spans every year: the oldest late invoice is the one most worth chasing.
    const qs = overdue ? new URLSearchParams() : period.params();
    if (statusFilter) qs.set('status', statusFilter);
    return get(`/invoices?${qs}`)
      .then((d) => setInvoices(d.invoices))
      .catch((e) => setError(e.message));
  };
  useEffect(() => { load(); }, [statusFilter, period.year, period.month]);

  useEffect(() => {
    const openId = searchParams.get('open');
    if (openId) {
      openDetail(openId);
      setSearchParams({}, { replace: true });
    }
  }, []);

  const openDetail = (id: string) =>
    get(`/invoices/${id}`).then((d) => setDetail(d.invoice)).catch((e) => setError(e.message));

  const setStatus = async (id: string, status: string) => {
    try {
      const d = await post(`/invoices/${id}/status`, { status });
      setDetail(d.invoice);
      load();
    } catch (err: any) { setError(err.message); }
  };

  /**
   * Removes an invoice that never became a document.
   *
   * Only ever offered for one with no `external_id`: a document Morning issued has a number
   * in the state's books and can only be credited. What this clears out are the provisional
   * `AM-*` rows — the ones an abandoned issue used to leave behind — and it puts their works
   * back in the unpaid pool so they can be billed again.
   */
  const removeInvoice = async (invoice: any) => {
    const works = invoice.works?.length ?? invoice.works_count ?? 0;
    const worksNote = works ? ` ${works} העבודות שבה יחזרו ל«טרם חויב».` : '';
    if (!confirm(`למחוק את חשבונית ${invoice.number}? היא קיימת רק באפליקציה.${worksNote}`)) return;
    setError('');
    try {
      const d = await del(`/invoices/${invoice.id}`);
      setDetail(null);
      setNotice(`חשבונית ${d.number} נמחקה${d.released ? ` · ${d.released} עבודות חזרו ל«טרם חויב»` : ''}`);
      load();
    } catch (err: any) { setError(err.message); }
  };

  /** Called once the issue dialog has produced a real Morning document. */
  const onIssued = (invoice: any, result: any) => {
    setIssuing(false);
    setDetail(invoice);
    setError('');
    setNotice(`המסמך הונפק ב-Morning · מספר ${result.documentNumber || invoice.number}`);
    load();
  };

  const visible = invoices.filter((inv) => textMatch(search, inv.client_name, inv.number));
  // What the page is really about, said in the subtitle: the ones still owed.
  const open = invoices.filter((inv) => inv.status === 'issued');
  const openCount = open.length;
  const openTotal = open.reduce((sum, inv) => sum + (Number(inv.total) || 0), 0);
  const lateTotal = invoices.reduce((sum, inv) => sum + (Number(inv.outstanding) || 0), 0);

  return (
    <div className="space-y-4">
      <PageHeader
        title="חשבוניות"
        sub={overdue
          ? <><span className="num">{invoices.length}</span> באיחור תשלום · <span className="num">{nis(lateTotal)}</span> לגבייה</>
          : <><span className="num">{openCount}</span> פתוחות · <span className="num">{nis(openTotal)}</span> ממתין להתקבל</>}
        actions={<SyncButton service="morning" onError={setError} onDone={setNotice} reload={load} />}
      />

      <FilterBar>
        <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className={filterClass}>
          <option value="">כל הסטטוסים</option>
          <option value="overdue">באיחור תשלום</option>
          <option value="issued">פתוחות</option>
          <option value="paid">שולמו</option>
          <option value="cancelled">בוטלו</option>
        </select>
        {overdue
          ? <span className="text-sm text-muted self-center">כל השנים</span>
          : <PeriodSelect year={period.year} month={period.month}
              onYearChange={period.setYear} onMonthChange={period.setMonth} />}
        <SearchInput value={search} onChange={setSearch} placeholder="חיפוש לפי לקוח או מספר…" className="flex-1 min-w-[10rem] sm:max-w-xs" />
      </FilterBar>

      {error && <div className="text-sm text-neg bg-neg-soft rounded-xl px-4 py-2.5">{error}</div>}
      {notice && <div className="text-sm text-pos bg-pos-soft rounded-xl px-4 py-2.5 whitespace-pre-line">{notice}</div>}

      <DataTable
        empty={overdue ? 'אין חשבוניות באיחור' : 'אין חשבוניות'}
        rows={visible}
        rowKey={(inv) => inv.id}
        onRowClick={(inv) => openDetail(inv.id)}
        rowClassName={() => 'hover:bg-soft'}
        columns={[
          {
            key: 'number', header: 'מס׳', sortValue: (inv) => Number(inv.number) || inv.number,
            className: 'font-mono text-ink-2', render: (inv) => `#${inv.number}`,
          },
          {
            key: 'type', header: 'סוג', sortValue: (inv) => inv.doc_type_label, className: 'whitespace-nowrap',
            render: (inv) => (
              <span className={`text-xs ${inv.is_revenue ? 'text-muted' : 'text-warn'}`}>
                {inv.doc_type_label || '—'}
              </span>
            ),
          },
          { key: 'date', header: 'תאריך', sortValue: (inv) => inv.date, className: 'whitespace-nowrap', render: (inv) => inv.date },
          { key: 'client', header: 'לקוח', mobile: 'title', sortValue: (inv) => inv.client_name, className: 'font-medium', render: (inv) => inv.client_name },
          { key: 'total', header: 'סכום', sortValue: (inv) => inv.total, className: 'font-medium', render: (inv) => nis(inv.total) },
          // In «באיחור» what matters is what is still owed and for how long — the figures the
          // inbox summed — so they get columns of their own.
          ...(overdue ? [
            { key: 'due', header: 'לתשלום עד', sortValue: (inv: any) => inv.due_date, className: 'whitespace-nowrap', render: (inv: any) => inv.due_date },
            { key: 'late', header: 'ימי איחור', sortValue: (inv: any) => inv.days_late || 0, className: 'text-neg font-medium', render: (inv: any) => inv.days_late },
            { key: 'outstanding', header: 'יתרה לגבייה', sortValue: (inv: any) => inv.outstanding, className: 'font-medium text-neg', render: (inv: any) => nis(inv.outstanding) },
          ] : []),
          { key: 'status', header: 'סטטוס', sortValue: (inv) => inv.status, render: (inv) => <StatusBadge status={inv.status} /> },
          { key: 'works', header: 'שורות', sortValue: (inv) => inv.works_count || 0, className: 'text-muted', render: (inv) => inv.works_count || '—' },
          {
            key: 'actions', mobile: 'actions', className: 'text-left',
            render: (inv) => (
              <div className="flex gap-3 md:gap-2 justify-end">
                {inv.status === 'issued' && (
                  <button
                    onClick={(e) => { e.stopPropagation(); setStatus(inv.id, 'paid'); }}
                    className="text-xs text-pos hover:underline whitespace-nowrap"
                  >
                    סמן כשולם
                  </button>
                )}
                {!inv.external_id && (
                  <button
                    onClick={(e) => { e.stopPropagation(); removeInvoice(inv); }}
                    className="text-xs text-neg hover:underline whitespace-nowrap"
                  >
                    מחיקה
                  </button>
                )}
              </div>
            ),
          },
        ]}
      />

      {/* Hidden while the issue dialog is up — it is a step out of this invoice, not a layer on it. */}
      <Modal title={detail ? `חשבונית #${detail.number}` : ''} open={!!detail && !issuing} onClose={() => setDetail(null)}>
        {detail && (
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div>
                <div className="font-bold text-lg">{detail.client_name}</div>
                <div className="text-sm text-muted">{detail.date}{detail.due_date ? ` · לתשלום עד ${detail.due_date}` : ''}</div>
              </div>
              <StatusBadge status={detail.status} />
            </div>

            {detail.works?.length > 0 && (
              <div className="border border-line rounded-xl divide-y divide-line">
                {detail.works.map((w: any) => (
                  <div key={w.id} className="flex items-center justify-between px-3 py-2 text-sm">
                    <div>
                      <div>{w.description}</div>
                      <div className="text-xs text-faint">{w.date}</div>
                    </div>
                    <div className="flex items-center gap-2">
                      <span>{nis(w.total)}</span>
                      <StatusBadge status={w.status} />
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="text-sm space-y-1 text-ink-2">
              <div className="flex justify-between"><span>לפני מע"מ</span><span>{nis(detail.subtotal)}</span></div>
              <div className="flex justify-between"><span>מע"מ</span><span>{nis(detail.vat_amount)}</span></div>
              <div className="flex justify-between font-bold text-ink text-base"><span>סה"כ</span><span>{nis(detail.total)}</span></div>
              {detail.paid_date && <div className="flex justify-between text-pos"><span>שולם בתאריך</span><span>{detail.paid_date}</span></div>}
            </div>

            <div className="text-xs text-faint">
              {detail.external_id
                ? <>קיים ב-Morning · <span dir="ltr" className="font-mono">{detail.external_id}</span></>
                : 'קיים רק באפליקציה — טרם הונפק ב-Morning, וניתן למחוק אותו'}
            </div>

            <div className="flex flex-wrap gap-2">
              {detail.status === 'issued' && (
                <>
                  <Button onClick={() => setStatus(detail.id, 'paid')} className="flex-1">סמן כשולם</Button>
                  <Button variant="danger" onClick={() => setStatus(detail.id, 'cancelled')}>ביטול</Button>
                </>
              )}
              {detail.status === 'paid' && (
                <Button variant="ghost" onClick={() => setStatus(detail.id, 'issued')} className="flex-1">החזר לסטטוס פתוח</Button>
              )}
              {!detail.external_id && detail.status !== 'cancelled' && (
                <Button variant="ghost" onClick={() => { setNotice(''); setIssuing(true); }} className="w-full">
                  הנפקה ב-Morning
                </Button>
              )}
              {!detail.external_id && (
                <Button variant="danger" onClick={() => removeInvoice(detail)} className="w-full">
                  מחיקת החשבונית
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>

      <MorningIssueModal
        invoiceId={detail?.id ?? null}
        open={issuing && !!detail}
        onClose={() => setIssuing(false)}
        onIssued={onIssued}
      />
    </div>
  );
}

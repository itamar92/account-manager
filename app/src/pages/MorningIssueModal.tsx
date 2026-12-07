import React, { useEffect, useState } from 'react';
import { get, post, nisExact } from '../api';
import { Button, Input, Modal, Textarea, fieldClass } from '../ui';

interface DraftLine {
  id: string;
  /** מק"ט — a show's line carries one; a work's line has none. */
  sku?: string;
  date: string;
  description: string;
  amount: number;
  vatAmount: number;
  total: number;
}

interface Business {
  name: string;
  type: string;
  typeLabel: string;
  taxId: string;
  address: string;
  city: string;
  phone: string;
  email: string;
  website: string;
  logoUrl: string;
  configured: boolean;
}

interface Draft {
  invoiceId: string | null;
  number: string;
  configured: boolean;
  business: Business;
  docType: number;
  docTypes: Array<{ value: number; label: string }>;
  paymentDocTypes: number[];
  paymentTypes: Array<{ value: number; label: string }>;
  paymentType: number;
  paymentDate: string;
  date: string;
  dueDate: string;
  paymentTermsDays: number;
  description: string;
  remarks: string;
  client: { id: string; name: string; email: string; taxId: string; phone: string };
  lines: DraftLine[];
  subtotal: number;
  vatAmount: number;
  total: number;
  vatPercent: number;
  /** Set when the document is a show's: the client is picked here, not fixed by the works. */
  showId?: string;
  clients?: ClientOption[];
  existingInvoice?: { id: string; number: string; status: string } | null;
}

interface ClientOption { id: string; name: string; email: string; taxId: string; phone: string; termsDays: number }

/** The select's value for "a client that is not in the list yet". */
const NEW_CLIENT = '__new__';

interface Form {
  doc_type: number;
  date: string;
  due_date: string;
  description: string;
  remarks: string;
  client_email: string;
  send_email: boolean;
  /** Only read for the document types that also receipt the money — see `needsPayment`. */
  payment_type: number;
  payment_date: string;
  /** The document's lines as they will be issued — text and pre-VAT price, editable per line. */
  lines: Array<{ id: string; sku: string; date: string; description: string; amount: string }>;
  /** A show's document only: who it is to — an existing client, or NEW_CLIENT with a name. */
  client_id: string;
  client_name: string;
  client_tax_id: string;
  /** A show's document only: keep its title, מק"ט and line text for the next show. */
  save_template: boolean;
}

const formLines = (draft: Draft) =>
  draft.lines.map((l) => ({ id: l.id, sku: l.sku || '', date: l.date, description: l.description, amount: String(l.amount) }));

/** Who the document is to, as the form now has it — the works' client, or the one picked. */
function formClient(draft: Draft, form: Form) {
  if (!draft.showId) return draft.client;
  if (form.client_id === NEW_CLIENT) {
    return { id: '', name: form.client_name.trim(), email: form.client_email, taxId: form.client_tax_id.trim(), phone: '' };
  }
  const c = draft.clients?.find((x) => x.id === form.client_id);
  return c ? { id: c.id, name: c.name, email: c.email, taxId: c.taxId, phone: c.phone } : { id: '', name: '', email: '', taxId: '', phone: '' };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * The lines and totals as edited, VAT worked out the way the server works it out for a work —
 * per line, rounded — so the preview's total is the one Morning will issue.
 */
function editedLines(draft: Draft, form: Form) {
  const lines = form.lines.map((l) => {
    const amount = round2(Number(l.amount) || 0);
    const vatAmount = round2((amount * draft.vatPercent) / 100);
    return { id: l.id, date: l.date, description: l.description, amount, vatAmount, total: round2(amount + vatAmount) };
  });
  const sum = (pick: (l: (typeof lines)[number]) => number) => round2(lines.reduce((t, l) => t + pick(l), 0));
  return { lines, subtotal: sum((l) => l.amount), vatAmount: sum((l) => l.vatAmount), total: sum((l) => l.total) };
}

/** Only the lines that differ from their works go to the server. */
function lineEdits(draft: Draft, form: Form) {
  return form.lines
    .filter((l) => {
      const orig = draft.lines.find((o) => o.id === l.id);
      return !orig || orig.description !== l.description.trim() || round2(orig.amount) !== round2(Number(l.amount) || 0);
    })
    .map((l) => ({ id: l.id, description: l.description.trim(), amount: round2(Number(l.amount) || 0) }));
}

/**
 * Whether the chosen type receipts the money as well as billing it.
 *
 * A חשבונית מס קבלה states that the payment has already arrived, and Morning will not issue
 * one without saying how — so the dialog has to ask before the document is sent, not after
 * it is refused.
 */
const needsPayment = (draft: Draft, docType: number) => draft.paymentDocTypes.includes(docType);

/** Morning refuses a receipt dated ahead of today, whatever the document's own date says. */
const today = () => new Date().toISOString().slice(0, 10);

/**
 * "שוטף + N" — mirrors `computeDueDate` on the server so the field can follow the document
 * date as it is edited, instead of waiting for a round trip.
 */
function computeDueDate(date: string, termsDays: number): string {
  const base = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return date;
  const endOfMonth = Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 0);
  return new Date(endOfMonth + Math.max(0, termsDays) * 86400_000).toISOString().slice(0, 10);
}

const he = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString('he-IL', { timeZone: 'UTC' });
};

/** 'YYYY-MM-DD' as it is written on a document — mirrors `heDate` on the server. */
const docDate = (iso: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec((iso || '').trim());
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso;
};

/**
 * What a line will actually say in Morning — mirrors `morningLineDescription` on the server.
 *
 * A Morning document line has a description and a price and no date column, so the work's
 * date is folded into its text. The preview shows the joined line rather than a date column
 * of its own, because a column that does not exist on the issued document is a lie about it.
 */
const morningLine = (line: { description: string; date: string }) => {
  const text = (line.description || '').trim();
  const date = docDate(line.date);
  if (!date) return text;
  if (!text) return date;
  return text.endsWith(`(${date})`) ? text : `${text} (${date})`;
};

/**
 * The two steps between "הנפקה ב-Morning" and a real document: the document's own fields,
 * then a preview of what issuing them will produce. Nothing reaches Morning until the
 * final button on the preview.
 *
 * It opens on either of the two things that can become a document — an invoice that already
 * exists here (`invoiceId`), or works that have never been invoiced (`pending`). In the
 * second case there is nothing to fall back to if the issue is abandoned, and nothing left
 * behind either: the invoice is created from the document Morning returns.
 */
export function MorningIssueModal({ invoiceId, pending, showId, open, onClose, onIssued }: {
  invoiceId?: string | null;
  pending?: { clientId: string; workIds: string[] } | null;
  /** A band show, billed for the figure on its page — see server/showInvoice.ts. */
  showId?: string | null;
  open: boolean;
  onClose: () => void;
  onIssued: (invoice: any, result: any) => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [step, setStep] = useState<'form' | 'preview'>('form');
  const [dueTouched, setDueTouched] = useState(false);
  const [paymentTouched, setPaymentTouched] = useState(false);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  // The works are an array, so identity alone would refetch the draft on every render.
  const pendingKey = pending ? `${pending.clientId}:${[...pending.workIds].sort().join(',')}` : '';

  useEffect(() => {
    if (!open || (!invoiceId && !pending && !showId)) return;
    setDraft(null);
    setForm(null);
    setStep('form');
    setDueTouched(false);
    setPaymentTouched(false);
    setError('');
    const load = showId
      ? get(`/band/events/${showId}/invoice-draft`)
      : pending
      ? post('/invoices/morning-draft', { client_id: pending.clientId, work_ids: pending.workIds })
      : get(`/invoices/${invoiceId}/morning-draft`);
    load
      .then((d) => {
        const dr: Draft = d.draft;
        setDraft(dr);
        setForm({
          doc_type: dr.docType,
          date: dr.date,
          due_date: dr.dueDate,
          description: dr.description,
          remarks: dr.remarks,
          client_email: dr.client.email,
          send_email: false,
          payment_type: dr.paymentType,
          payment_date: dr.paymentDate,
          lines: formLines(dr),
          // A show with no guessed client opens on the picker rather than on an empty new one.
          client_id: dr.client.id || '',
          client_name: '',
          client_tax_id: '',
          save_template: true,
        });
      })
      .catch((e) => setError(e.message));
  }, [open, invoiceId, pendingKey, showId]);

  if (!open) return null;

  const setField = <K extends keyof Form>(key: K, value: Form[K]) =>
    setForm((f) => (f ? { ...f, [key]: value } : f));

  /**
   * The due date trails the document date until it is set by hand, and so does the payment
   * date on a receipt — except that the payment cannot be dated later than today.
   */
  const setDate = (date: string) =>
    setForm((f) =>
      f
        ? {
            ...f,
            date,
            due_date: dueTouched ? f.due_date : computeDueDate(date, draft?.paymentTermsDays ?? 30),
            payment_date: paymentTouched ? f.payment_date : (date > today() ? today() : date),
          }
        : f
    );

  const issue = async () => {
    if (!form || (!invoiceId && !pending && !showId)) return;
    setSending(true);
    setError('');
    const { lines: _lines, client_id, client_name, client_tax_id, save_template, ...fields } = form;
    const body = { ...fields, lines: lineEdits(draft!, form) };
    try {
      const d = showId
        ? await post(`/band/events/${showId}/issue-invoice`, {
            ...fields,
            client_id: client_id === NEW_CLIENT ? undefined : client_id,
            client_name: client_id === NEW_CLIENT ? client_name.trim() : undefined,
            client_tax_id: client_id === NEW_CLIENT ? client_tax_id.trim() : undefined,
            save_template,
            // There are no works behind a show's line, so it is sent whole rather than as edits.
            lines: form.lines.map((l) => ({ sku: l.sku.trim(), description: l.description.trim(), amount: Number(l.amount) || 0 })),
          })
        : pending
        ? await post('/invoices/issue-to-morning', {
            ...body,
            client_id: pending.clientId,
            work_ids: pending.workIds,
          })
        : await post(`/invoices/${invoiceId}/push-to-morning`, body);
      onIssued(d.invoice, d.result);
    } catch (err: any) {
      setError(err.message);
      setStep('form');
    } finally {
      setSending(false);
    }
  };

  /**
   * The way out when Morning is unreachable or unconfigured: keep the selection as a local
   * `AM-*` invoice, to be issued once it is. Offered only for works that have no invoice —
   * an invoice already here has nothing to save.
   */
  const saveLocally = async () => {
    if (!pending || !form) return;
    setSending(true);
    setError('');
    try {
      const d = await post('/invoices', {
        client_id: pending.clientId,
        work_ids: pending.workIds,
        date: form.date,
        due_date: form.due_date,
        notes: form.remarks,
      });
      onIssued(d.invoice, {});
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSending(false);
    }
  };

  const docTypeLabel = draft?.docTypes.find((t) => t.value === form?.doc_type)?.label || '';

  return (
    <Modal
      title={step === 'form' ? 'הנפקת מסמך ב-Morning' : 'תצוגה מקדימה — לפני הנפקה'}
      open={open}
      onClose={onClose}
      size={step === 'form' ? 'lg' : 'xl'}
    >
      {error && <div className="text-sm text-neg bg-neg-soft rounded-xl px-4 py-2.5 mb-3">{error}</div>}
      {!draft || !form ? (
        <div className="text-center text-muted py-10">טוען…</div>
      ) : step === 'form' ? (
        <IssueForm
          draft={draft}
          form={form}
          setField={setField}
          onClientChange={(id) => setForm((f) => {
            if (!f) return f;
            const c = draft.clients?.find((x) => x.id === id);
            return {
              ...f,
              client_id: id,
              client_email: c ? c.email : id === NEW_CLIENT ? '' : f.client_email,
              due_date: dueTouched || !c ? f.due_date : computeDueDate(f.date, c.termsDays),
            };
          })}
          setDate={setDate}
          onDueChange={(v) => { setDueTouched(true); setField('due_date', v); }}
          onPaymentDateChange={(v) => { setPaymentTouched(true); setField('payment_date', v); }}
          onResetDue={() => { setDueTouched(false); setField('due_date', computeDueDate(form.date, draft.paymentTermsDays)); }}
          setLine={(id, key, value) =>
            setForm((f) => (f ? { ...f, lines: f.lines.map((l) => (l.id === id ? { ...l, [key]: value } : l)) } : f))}
          onResetLines={() => setField('lines', formLines(draft))}
          onContinue={() => {
            if (draft.showId && !formClient(draft, form).name) return setError('יש לבחור למי המסמך');
            const bad = form.lines.find((l) => !l.description.trim() || !(Number(l.amount) >= 0) || l.amount.trim() === '');
            if (bad) return setError('לכל שורה צריך תיאור וסכום תקין');
            if (!(editedLines(draft, form).subtotal > 0)) return setError('סכום המסמך חייב להיות גדול מאפס');
            setError('');
            setStep('preview');
          }}
        />
      ) : (
        <div className="space-y-4">
          <DocumentPreview draft={draft} form={form} docTypeLabel={docTypeLabel} />
          {!draft.configured && (
            <div className="text-sm text-warn">
              Morning לא מוגדר — הזינו מפתח API בהגדרות → חיבורים
            </div>
          )}
          <p className="text-xs text-muted">
            הנפקה יוצרת מסמך אמיתי ב-Morning עם מספר רץ. אי אפשר למחוק מסמך שהונפק — רק להוציא לו זיכוי.
            {(pending || showId) && ' החשבונית תיווצר כאן רק אחרי שהמסמך הונפק, עם המספר ש-Morning ייתן לו.'}
          </p>
          <div className="flex gap-2">
            <Button variant="ghost" onClick={() => setStep('form')} disabled={sending}>חזרה לעריכה</Button>
            <Button onClick={issue} disabled={sending || !draft.configured} className="flex-1">
              {sending ? 'מנפיק…' : `הנפקת ${docTypeLabel} ב-Morning`}
            </Button>
          </div>
          {/* Without Morning the work would otherwise be stuck — it can still be kept here. */}
          {pending && !draft.configured && (
            <button
              type="button" onClick={saveLocally} disabled={sending}
              className="w-full text-xs text-muted hover:text-ink hover:underline disabled:opacity-50"
            >
              שמירה כחשבונית באפליקציה בלבד, להנפקה מאוחר יותר
            </button>
          )}
        </div>
      )}
    </Modal>
  );
}

/** The document's fields, in the order they sit on the document itself. */
function IssueForm({ draft, form, setField, onClientChange, setDate, onDueChange, onPaymentDateChange, onResetDue, setLine, onResetLines, onContinue }: {
  draft: Draft;
  form: Form;
  setField: <K extends keyof Form>(key: K, value: Form[K]) => void;
  onClientChange: (id: string) => void;
  setDate: (date: string) => void;
  onDueChange: (value: string) => void;
  onPaymentDateChange: (value: string) => void;
  onResetDue: () => void;
  setLine: (id: string, key: 'sku' | 'description' | 'amount', value: string) => void;
  onResetLines: () => void;
  onContinue: () => void;
}) {
  const edited = editedLines(draft, form);
  const isShow = !!draft.showId;
  const changed = lineEdits(draft, form).length > 0 || form.lines.some((l, i) => l.sku !== (draft.lines[i]?.sku || ''));
  const client = formClient(draft, form);
  return (
    <form
      className="space-y-4"
      onSubmit={(e) => { e.preventDefault(); onContinue(); }}
    >
      <label className="block">
        <span className="block text-[13px] text-muted mb-1.5">סוג מסמך *</span>
        <select
          value={form.doc_type}
          onChange={(e) => setField('doc_type', parseInt(e.target.value, 10))}
          className={fieldClass}
        >
          {draft.docTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
      </label>

      {draft.existingInvoice && draft.existingInvoice.status !== 'cancelled' && (
        <div className="text-sm text-warn-ink bg-soft border border-line rounded-xl px-3 py-2">
          להופעה הזו כבר הונפק מסמך מספר <span className="num">{draft.existingInvoice.number}</span>. הנפקה נוספת תיצור מסמך חדש.
        </div>
      )}

      <div className="bg-soft border border-line rounded-xl p-3 space-y-3">
        {isShow ? (
          <div className="space-y-3">
            <label className="block">
              <span className="block text-[13px] text-muted mb-1.5">לקוח (הספק שמשלם על ההופעה) *</span>
              <select
                value={form.client_id}
                onChange={(e) => onClientChange(e.target.value)}
                className={fieldClass}
              >
                <option value="">בחירת לקוח…</option>
                {(draft.clients ?? []).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                <option value={NEW_CLIENT}>+ לקוח חדש</option>
              </select>
            </label>
            {form.client_id === NEW_CLIENT ? (
              <div className="grid gap-3 md:grid-cols-2">
                <Input label="שם הלקוח *" value={form.client_name} onChange={(e) => setField('client_name', e.target.value)} placeholder='לדוגמה: זאפה ניוקו בע"מ' />
                <Input label="ח.פ / ע.מ" dir="ltr" value={form.client_tax_id} onChange={(e) => setField('client_tax_id', e.target.value)} />
              </div>
            ) : client.name ? (
              <div className="text-xs text-faint">
                {client.taxId ? <span dir="ltr">ח.פ / ע.מ {client.taxId}</span> : 'ללא ח.פ / ע.מ בכרטיס הלקוח'}
              </div>
            ) : null}
          </div>
        ) : (
        <div>
          <div className="text-[13px] text-muted mb-1">לקוח</div>
          <div className="font-medium">{draft.client.name}</div>
          <div className="text-xs text-faint">
            {draft.client.taxId ? <span dir="ltr">ח.פ / ע.מ {draft.client.taxId}</span> : 'ללא ח.פ / ע.מ בכרטיס הלקוח'}
          </div>
        </div>
        )}
        <Input
          label="מייל הלקוח" type="email" dir="ltr" placeholder="client@example.com"
          value={form.client_email}
          onChange={(e) => setField('client_email', e.target.value)}
        />
        {!client.email && form.client_email && (
          <p className="text-xs text-faint">המייל יישמר גם בכרטיס הלקוח למסמכים הבאים.</p>
        )}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <Input label="תאריך המסמך *" type="date" value={form.date} onChange={(e) => setDate(e.target.value)} required />
        <div>
          <Input label="לתשלום עד *" type="date" value={form.due_date} onChange={(e) => onDueChange(e.target.value)} required />
          <button type="button" onClick={onResetDue} className="text-xs text-accent hover:underline mt-1">
            איפוס לשוטף + {draft.paymentTermsDays}
          </button>
        </div>
      </div>

      {needsPayment(draft, form.doc_type) && (
        <div className="bg-soft border border-line rounded-xl p-3 space-y-3">
          <div className="text-[13px] text-muted">
            פרטי התשלום — חובה במסמך שהוא גם קבלה
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <label className="block">
              <span className="block text-[13px] text-muted mb-1.5">אמצעי תשלום *</span>
              <select
                value={form.payment_type}
                onChange={(e) => setField('payment_type', parseInt(e.target.value, 10))}
                className={fieldClass}
              >
                {draft.paymentTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
            </label>
            <Input
              label="תאריך קבלת התשלום *" type="date" max={today()}
              value={form.payment_date}
              onChange={(e) => onPaymentDateChange(e.target.value)}
              required
            />
          </div>
          <p className="text-xs text-faint">
            הקבלה תירשם על מלוא הסכום כולל מע"מ. תאריך התשלום לא יכול להיות עתידי.
          </p>
        </div>
      )}

      <Input
        label="שם המסמך (פרטים) *"
        value={form.description}
        onChange={(e) => setField('description', e.target.value)}
        placeholder="מה מופיע בראש המסמך"
        required
      />

      <div>
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[13px] text-muted">שורות המסמך ({form.lines.length}) — אפשר לערוך תיאור וסכום</span>
          {changed && (
            <button type="button" onClick={onResetLines} className="text-xs text-accent hover:underline">
              איפוס לשורות המקוריות
            </button>
          )}
        </div>
        <div className="border border-line rounded-xl divide-y divide-line max-h-72 overflow-y-auto">
          {form.lines.map((l) => (
            <div key={l.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              {isShow && (
                <div className="w-28 shrink-0">
                  <input
                    aria-label='מק"ט'
                    placeholder='מק"ט'
                    value={l.sku}
                    onChange={(e) => setLine(l.id, 'sku', e.target.value)}
                    className={fieldClass}
                  />
                </div>
              )}
              <div className="flex-1 min-w-0">
                <input
                  aria-label="תיאור השורה"
                  value={l.description}
                  onChange={(e) => setLine(l.id, 'description', e.target.value)}
                  className={fieldClass}
                  required
                />
                {docDate(l.date) && <div className="text-[11px] text-faint mt-0.5">יופיע כ: {morningLine(l)}</div>}
              </div>
              <div className="w-32 shrink-0">
                <input
                  aria-label="סכום לפני מע״מ"
                  type="number" step="0.01" min="0" inputMode="decimal" dir="ltr"
                  value={l.amount}
                  onChange={(e) => setLine(l.id, 'amount', e.target.value)}
                  className={fieldClass}
                  required
                />
              </div>
            </div>
          ))}
        </div>
        <div className="flex justify-between text-xs text-muted mt-1.5">
          <span>{isShow ? 'הסכום לפני מע"מ, מחושב מההכנסה של ההופעה.' : 'הסכומים לפני מע"מ. השינויים יישמרו גם בעבודות שבאפליקציה.'}</span>
          <span dir="ltr">סה"כ כולל מע"מ: {nisExact(edited.total)}</span>
        </div>
        {!isShow && <p className="text-xs text-faint mt-1">
          שורה ב-Morning היא תיאור ומחיר בלבד, ולכן התאריך נכתב בתוך התיאור.
          {' '}
          {draft.invoiceId
            ? 'להוספה או הסרה של שורות יש לבטל את החשבונית ולבחור את העבודות מחדש.'
            : 'להוספה או הסרה של שורות אפשר לסגור ולבחור את העבודות מחדש.'}
        </p>}
      </div>

      <Textarea
        label="הערות שיופיעו במסמך"
        value={form.remarks}
        onChange={(e) => setField('remarks', e.target.value)}
        placeholder="לדוגמה: פרטי חשבון להעברה בנקאית"
      />

      <label className="flex items-center gap-2 text-sm text-ink-2">
        <input
          type="checkbox" className="w-4 h-4 accent-accent"
          checked={form.send_email}
          disabled={!form.client_email}
          onChange={(e) => setField('send_email', e.target.checked)}
        />
        <span>
          שליחת המסמך במייל ללקוח עם ההנפקה
          {!form.client_email && <span className="text-faint"> (דורש מייל לקוח)</span>}
        </span>
      </label>

      {isShow && (
        <label className="flex items-center gap-2 text-sm text-ink-2">
          <input
            type="checkbox" className="w-4 h-4 accent-accent"
            checked={form.save_template}
            onChange={(e) => setField('save_template', e.target.checked)}
          />
          <span>
            שמירת שם המסמך, המק"ט והתיאור כתבנית להופעות הבאות
            <span className="text-faint"> (שם המקום והתאריך יוחלפו אוטומטית)</span>
          </span>
        </label>
      )}

      <Button type="submit" className="w-full">תצוגה מקדימה ←</Button>
    </form>
  );
}

/**
 * Who is issuing the document. Filled in from Settings → פרטי העסק; until that is filled
 * in, the preview says so rather than leaving the top of the page unexplained.
 */
function Letterhead({ business }: { business: Business }) {
  if (!business.configured) {
    return (
      <div className="text-[11px] text-slate-400 border-b border-dashed border-slate-300 pb-2 mb-4">
        פרטי העסק לא הוגדרו — אפשר למלא אותם בהגדרות ← פרטי העסק כדי שהכותרת תופיע גם כאן.
      </div>
    );
  }
  const line = [business.typeLabel, business.taxId].filter(Boolean).join(' ');
  const address = [business.address, business.city].filter(Boolean).join(', ');
  return (
    <div className="flex items-start justify-between gap-4 flex-wrap border-b border-slate-200 pb-4 mb-4">
      <div className="flex items-center gap-3 min-w-0">
        {business.logoUrl && (
          <img src={business.logoUrl} alt="" className="h-12 w-auto max-w-[120px] object-contain shrink-0" />
        )}
        <div className="min-w-0">
          <div className="font-bold text-lg leading-tight">{business.name}</div>
          {line && <div className="text-xs text-slate-500" dir="ltr">{line}</div>}
        </div>
      </div>
      <div className="text-xs text-slate-500 text-left space-y-0.5">
        {address && <div>{address}</div>}
        {business.phone && <div dir="ltr">{business.phone}</div>}
        {business.email && <div dir="ltr">{business.email}</div>}
        {business.website && <div dir="ltr">{business.website}</div>}
      </div>
    </div>
  );
}

/** What the issued document will look like. Rendered light, like the document itself. */
function DocumentPreview({ draft, form, docTypeLabel }: { draft: Draft; form: Form; docTypeLabel: string }) {
  const { lines, subtotal, vatAmount, total } = editedLines(draft, form);
  const client = formClient(draft, form);
  const skus = form.lines.some((l) => l.sku.trim());
  return (
    <div className="bg-white text-slate-900 rounded-xl p-5 md:p-7 shadow-lg" dir="rtl">
      <Letterhead business={draft.business} />

      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h3 className="text-xl font-bold">{docTypeLabel}</h3>
          <div className="text-xs text-slate-500 mt-0.5">מספר המסמך יוקצה על ידי Morning בהנפקה</div>
        </div>
        <div className="text-sm text-left">
          <div><span className="text-slate-500">תאריך: </span>{he(form.date)}</div>
          <div><span className="text-slate-500">לתשלום עד: </span>{he(form.due_date)}</div>
        </div>
      </div>

      <div className="mt-5 pt-4 border-t border-slate-200">
        <div className="text-xs text-slate-500">לכבוד</div>
        <div className="font-semibold">{client.name}</div>
        {client.taxId && <div className="text-sm text-slate-600" dir="ltr">ח.פ / ע.מ {client.taxId}</div>}
        {form.client_email && <div className="text-sm text-slate-600" dir="ltr">{form.client_email}</div>}
        {client.phone && <div className="text-sm text-slate-600" dir="ltr">{client.phone}</div>}
      </div>

      {form.description && (
        <div className="mt-4 text-sm">
          <span className="text-slate-500">הנדון: </span>
          <span className="font-medium">{form.description}</span>
        </div>
      )}

      <div className="mt-4 overflow-x-auto">
        <table className="w-full text-sm min-w-[420px]">
          <thead>
            <tr className="bg-slate-100 text-slate-600 text-right">
              {skus && <th className="px-3 py-2 font-medium whitespace-nowrap">מק"ט</th>}
              <th className="px-3 py-2 font-medium">תיאור</th>
              <th className="px-3 py-2 font-medium">כמות</th>
              <th className="px-3 py-2 font-medium whitespace-nowrap">מחיר</th>
              <th className="px-3 py-2 font-medium whitespace-nowrap">סה"כ</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200">
            {lines.map((l, i) => (
              <tr key={l.id}>
                {skus && <td className="px-3 py-2">{form.lines[i]?.sku}</td>}
                <td className="px-3 py-2">{morningLine(l)}</td>
                <td className="px-3 py-2">1</td>
                <td className="px-3 py-2 whitespace-nowrap" dir="ltr">{nisExact(l.amount)}</td>
                <td className="px-3 py-2 whitespace-nowrap" dir="ltr">{nisExact(l.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="mt-4 flex justify-start">
        <div className="w-full md:w-64 text-sm space-y-1">
          <div className="flex justify-between">
            <span className="text-slate-500">סה"כ לפני מע"מ</span>
            <span dir="ltr">{nisExact(subtotal)}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500">מע"מ {draft.vatPercent}%</span>
            <span dir="ltr">{nisExact(vatAmount)}</span>
          </div>
          <div className="flex justify-between font-bold text-base border-t border-slate-300 pt-1">
            <span>סה"כ לתשלום</span>
            <span dir="ltr">{nisExact(total)}</span>
          </div>
        </div>
      </div>

      {needsPayment(draft, form.doc_type) && (
        <div className="mt-4 pt-3 border-t border-slate-200 text-sm">
          <div className="text-xs text-slate-500 mb-1">תשלום</div>
          <div className="flex justify-between md:w-64">
            <span>
              {draft.paymentTypes.find((t) => t.value === form.payment_type)?.label || ''}
              {' · '}
              {he(form.payment_date)}
            </span>
            <span dir="ltr">{nisExact(total)}</span>
          </div>
        </div>
      )}

      {form.remarks && (
        <div className="mt-5 pt-3 border-t border-slate-200 text-sm whitespace-pre-line">
          <div className="text-xs text-slate-500 mb-1">הערות</div>
          {form.remarks}
        </div>
      )}

      <div className="mt-5 text-[11px] text-slate-400 space-y-0.5">
        <div>
          {form.send_email && form.client_email
            ? <>המסמך יישלח במייל אל <span dir="ltr">{form.client_email}</span> עם ההנפקה.</>
            : 'המסמך לא יישלח במייל — אפשר לשלוח אותו מ-Morning בכל שלב.'}
        </div>
        <div>התוכן הוא מה שיישלח להנפקה; העיצוב הסופי נקבע לפי תבנית המסמכים ב-Morning.</div>
      </div>
    </div>
  );
}

import { db, getBandName, getSetting, getVatPercent, setSetting } from './db.js';
import { DOC_TYPE } from './docTypes.js';
import { createInvoice, getInvoice, resolveClient } from './invoiceService.js';
import { documentUrl, MorningError } from './morningClient.js';
import {
  assembleDraft, issueDocument, rememberClientEmail, resolveDocumentFields,
  type MorningDraft, type PushInvoiceOptions, type PushResult, type WorkRow,
} from './morningSync.js';

/**
 * The document a show is billed with — by default a חשבון עסקה to the venue, for the sum its
 * report came to.
 *
 * A show has no works behind it: what it earned is one figure on the show itself. So the
 * dialog is opened on a single line made from that figure and a template, and the invoice and
 * its line are created here only once Morning has issued the document — the same order as
 * `issueWorksToMorning`, for the same reason: an abandoned issue leaves nothing behind.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

/** The id the show's single line travels under in the dialog. It is never a work id. */
export const SHOW_LINE_ID = 'show';

export interface ShowInvoiceTemplate {
  /** "שם המסמך". {band}, {venue} and {date} are filled in per show. */
  description: string;
  /** מק"ט of the line. */
  sku: string;
  /** The line's own text. */
  line: string;
}

const TEMPLATE_KEY = 'show_invoice_template';

export const DEFAULT_SHOW_TEMPLATE: ShowInvoiceTemplate = {
  description: 'הופעה להקת {band} {venue} {date}',
  sku: '',
  line: 'הופעה',
};

export function getShowTemplate(): ShowInvoiceTemplate {
  try {
    const saved = JSON.parse(getSetting(TEMPLATE_KEY, '') || '{}');
    return {
      description: typeof saved.description === 'string' ? saved.description : DEFAULT_SHOW_TEMPLATE.description,
      sku: typeof saved.sku === 'string' ? saved.sku : DEFAULT_SHOW_TEMPLATE.sku,
      line: typeof saved.line === 'string' && saved.line.trim() ? saved.line : DEFAULT_SHOW_TEMPLATE.line,
    };
  } catch {
    return { ...DEFAULT_SHOW_TEMPLATE };
  }
}

/** 'YYYY-MM-DD' → 'DD/MM', the way a show's date is written in a document's title. */
export function shortDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
  return m ? `${m[3]}/${m[2]}` : '';
}

type ShowFacts = { band: string; venue: string; date: string };

export function fillTemplate(text: string, show: ShowFacts): string {
  return (text || '')
    .replace(/\{band\}/g, show.band)
    .replace(/\{venue\}/g, show.venue)
    .replace(/\{date\}/g, show.date)
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * The reverse of `fillTemplate`: the text as it was issued for one show, with that show's own
 * venue, date and band name put back as placeholders — so what was typed for this show is
 * what the next one opens with, about the next venue.
 */
export function toTemplate(text: string, show: ShowFacts): string {
  let out = (text || '').trim();
  // Longest first, so a venue that contains the band's name is not split by it.
  const facts = ([['venue', show.venue], ['band', show.band], ['date', show.date]] as const)
    .filter(([, value]) => value && value.trim())
    .sort((a, b) => b[1].length - a[1].length);
  for (const [key, value] of facts) out = out.split(value.trim()).join(`{${key}}`);
  return out;
}

function saveTemplate(template: ShowInvoiceTemplate) {
  setSetting(TEMPLATE_KEY, JSON.stringify(template));
}

type ShowRow = {
  id: string;
  venue: string;
  date: string;
  amount_pre_vat: number;
  amount_with_vat: number;
  payment_status: string;
  invoice_client_id: string | null;
  invoice_id: string | null;
};

function loadShow(eventId: string): ShowRow {
  const show = db
    .prepare(
      `SELECT id, venue, date, amount_pre_vat, amount_with_vat, payment_status, invoice_client_id, invoice_id
       FROM band_events WHERE id = ?`
    )
    .get(eventId) as ShowRow | undefined;
  if (!show) throw new MorningError('ההופעה לא נמצאה', 404);
  return show;
}

/**
 * What the show earned before VAT, to the agora.
 *
 * The show page keeps its figures in whole shekels, so the pre-VAT one is rounded. The
 * report's total with VAT is the figure the venue actually pays, and working back from it is
 * what makes the issued document come to exactly that total rather than a few agorot off it.
 */
export function showNetAmount(show: { amount_pre_vat: number; amount_with_vat: number }): number {
  const gross = Number(show.amount_with_vat) || 0;
  if (gross > 0) return round2(gross / (1 + getVatPercent() / 100));
  return round2(Number(show.amount_pre_vat) || 0);
}

type ClientOption = { id: string; name: string; email: string; taxId: string; phone: string; termsDays: number };

function listClientOptions(): ClientOption[] {
  return (
    db.prepare('SELECT id, name, email, tax_id, phone, payment_terms_days FROM clients ORDER BY name').all() as any[]
  ).map((c) => ({
    id: c.id,
    name: c.name,
    email: c.email || '',
    taxId: c.tax_id || '',
    phone: c.phone || '',
    termsDays: c.payment_terms_days ?? 30,
  }));
}

/**
 * Who the show is probably billed to.
 *
 * The client this show was billed to before; else the one the same venue was last billed to;
 * else a client whose name starts with the venue's first word («זאפה הרצליה» → «זאפה ניוקו
 * בע"מ») — the one billed most often, when several do. Only a guess: the dialog shows it,
 * and changing it is one click.
 */
export function suggestClientId(show: Pick<ShowRow, 'id' | 'venue' | 'invoice_client_id'>): string {
  const exists = (id: string | null | undefined) =>
    !!id && !!db.prepare('SELECT 1 FROM clients WHERE id = ?').get(id);
  if (exists(show.invoice_client_id)) return show.invoice_client_id!;

  const sameVenue = db
    .prepare(
      `SELECT invoice_client_id AS id FROM band_events
       WHERE venue = ? AND id != ? AND invoice_client_id IS NOT NULL ORDER BY date DESC LIMIT 1`
    )
    .get(show.venue, show.id) as { id: string } | undefined;
  if (exists(sameVenue?.id)) return sameVenue!.id;

  const word = (show.venue || '').trim().split(/\s+/)[0] || '';
  if (word.length < 2) return '';
  const match = db
    .prepare(
      `SELECT c.id FROM clients c LEFT JOIN invoices i ON i.client_id = c.id
       WHERE c.name LIKE ? OR c.name LIKE ?
       GROUP BY c.id ORDER BY COUNT(i.id) DESC, c.name LIMIT 1`
    )
    .get(`${word} %`, word) as { id: string } | undefined;
  return match?.id ?? '';
}

export type ShowInvoiceDraft = MorningDraft & {
  showId: string;
  template: ShowInvoiceTemplate;
  clients: ClientOption[];
  /** The invoice this show was already billed with, if any — so the dialog can say so. */
  existingInvoice: { id: string; number: string; status: string } | null;
};

/** The dialog's contents for one show: the client guessed, the template filled in. */
export function buildShowInvoiceDraft(eventId: string): ShowInvoiceDraft {
  const show = loadShow(eventId);
  const template = getShowTemplate();
  const facts: ShowFacts = { band: getBandName(), venue: show.venue, date: shortDate(show.date) };
  const clients = listClientOptions();
  const clientId = suggestClientId(show);
  const client = clients.find((c) => c.id === clientId);
  const amount = showNetAmount(show);
  const vat = round2((amount * getVatPercent()) / 100);
  const today = new Date().toISOString().slice(0, 10);

  const draft = assembleDraft({
    invoiceId: null,
    number: '',
    client: {
      id: client?.id ?? '',
      name: client?.name ?? '',
      email: client?.email ?? null,
      taxId: client?.taxId ?? null,
      phone: client?.phone ?? null,
    },
    termsDays: client?.termsDays ?? 30,
    docType: DOC_TYPE.PROFORMA,
    date: today,
    dueDate: null,
    remarks: '',
    works: [{
      id: SHOW_LINE_ID,
      // No date on the line: the show's date is already in the document's title.
      date: '',
      description: fillTemplate(template.line, facts),
      sku: fillTemplate(template.sku, facts),
      amount,
      vat_amount: vat,
      total: round2(amount + vat),
    }],
  });

  const existing = show.invoice_id ? (getInvoice(show.invoice_id) as any) : null;
  return {
    ...draft,
    description: fillTemplate(template.description, facts),
    showId: show.id,
    template,
    clients,
    existingInvoice: existing ? { id: existing.id, number: existing.number, status: existing.status } : null,
  };
}

export interface ShowLineInput {
  sku?: string;
  description?: string;
  amount?: number | string;
}

export type IssueShowInvoiceInput = Omit<PushInvoiceOptions, 'lines'> & {
  /** An existing client. Left out, `clientName` names a new one (or an existing one by name). */
  clientId?: string;
  clientName?: string;
  clientTaxId?: string;
  lines?: ShowLineInput[];
  /** Keep this document's title, מק"ט and line text as the template for the next show. */
  saveTemplate?: boolean;
};

/** The dialog's lines, checked before anything reaches Morning. */
function showLines(input: ShowLineInput[] | undefined, fallback: WorkRow): WorkRow[] {
  const vatPercent = getVatPercent();
  const rows = input?.length ? input : [{ sku: fallback.sku, description: fallback.description, amount: fallback.amount }];
  return rows.map((l, i) => {
    const description = String(l.description ?? '').trim();
    if (!description) throw new MorningError('לכל שורה במסמך צריך תיאור', 400);
    const amount = round2(Number(l.amount));
    if (!Number.isFinite(amount) || amount < 0) throw new MorningError(`הסכום בשורה «${description}» לא תקין`, 400);
    const vat = round2((amount * vatPercent) / 100);
    return {
      id: `${SHOW_LINE_ID}-${i}`,
      date: '',
      description,
      sku: String(l.sku ?? '').trim(),
      amount,
      vat_amount: vat,
      total: round2(amount + vat),
    };
  });
}

/**
 * Issues the show's document in Morning, then records it here: an invoice for the client with
 * the document's lines, linked from the show, and the show moved on to «חשבונית נשלחה».
 */
export async function issueShowInvoice(
  eventId: string,
  input: IssueShowInvoiceInput
): Promise<{ result: PushResult; invoice: any }> {
  const show = loadShow(eventId);
  const draft = buildShowInvoiceDraft(eventId);

  const clientName = (input.clientName || '').trim();
  let client = input.clientId ? draft.clients.find((c) => c.id === input.clientId) : undefined;
  if (input.clientId && !client) throw new MorningError('הלקוח לא נמצא', 404);
  if (!client && clientName) client = draft.clients.find((c) => c.name === clientName);
  if (!client && !clientName) throw new MorningError('יש לבחור למי המסמך', 400);

  const works = showLines(input.lines, { ...(draft.lines[0] as any), vat_amount: 0, total: 0 });
  if (!(works.reduce((t, w) => t + w.amount, 0) > 0)) throw new MorningError('סכום המסמך חייב להיות גדול מאפס', 400);

  const name = client?.name ?? clientName;
  const taxId = client?.taxId || (input.clientTaxId || '').trim() || null;
  const fields = resolveDocumentFields(
    {
      docType: DOC_TYPE.PROFORMA,
      date: new Date().toISOString().slice(0, 10),
      dueDate: null,
      termsDays: client?.termsDays ?? 30,
      clientEmail: client?.email || null,
    },
    { ...input, lines: undefined }
  );

  const doc = await issueDocument({ client: { name, taxId }, works, fields });

  let invoice: any;
  try {
    invoice = db.transaction(() => {
      const { id: clientId } = resolveClient(client ? { clientId: client.id } : { clientName: name });
      if (!client && taxId) db.prepare('UPDATE clients SET tax_id = ? WHERE id = ?').run(taxId, clientId);
      const created: any = createInvoice({
        clientId,
        // The document's lines, mirrored as works the way the Morning sync mirrors them.
        lineItems: works.map((w) => ({
          description: w.sku ? `${w.sku} · ${w.description}` : w.description,
          amount: w.amount,
          date: show.date,
        })),
        date: fields.date,
        dueDate: fields.dueDate,
        docType: doc.type ?? fields.docType,
        externalId: doc.id,
        number: doc.number != null ? String(doc.number) : undefined,
        notes: fields.remarks || undefined,
        source: 'morning',
      });
      db.prepare(
        `UPDATE band_events SET invoice_client_id = ?, invoice_id = ?, invoice = ?,
           payment_status = CASE WHEN payment_status = 'waiting_report' THEN 'invoice_sent' ELSE payment_status END
         WHERE id = ?`
      ).run(clientId, created.id, created.number, show.id);
      rememberClientEmail(clientId, client?.email || null, fields.email);
      return created;
    })();
  } catch (err: any) {
    throw new MorningError(
      `המסמך הונפק ב-Morning (מספר ${doc.number ?? doc.id}) אבל לא נשמר כאן: ${err.message}. ` +
        'סנכרון מ-Morning ימשוך אותו.',
      500
    );
  }

  if (input.saveTemplate) {
    const facts: ShowFacts = { band: getBandName(), venue: show.venue, date: shortDate(show.date) };
    saveTemplate({
      description: toTemplate(fields.description, facts) || DEFAULT_SHOW_TEMPLATE.description,
      sku: toTemplate(works[0].sku || '', facts),
      line: toTemplate(works[0].description, facts) || DEFAULT_SHOW_TEMPLATE.line,
    });
  }

  return {
    result: {
      invoiceId: invoice.id,
      documentId: doc.id,
      documentNumber: String(doc.number ?? ''),
      url: documentUrl(doc),
    },
    invoice,
  };
}

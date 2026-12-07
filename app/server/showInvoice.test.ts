import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'show-invoice-test-'));
process.env.GREEN_INVOICE_ID = 'test-id';
process.env.GREEN_INVOICE_SECRET = 'test-secret';
const { db, uuid, setSetting } = await import('./db.js');
const si = await import('./showInvoice.js');

setSetting('band_name', 'הלהקה שלנו');
setSetting('vat_percent', '18');

function addShow(venue: string, date: string, gross = 0) {
  const id = uuid();
  db.prepare(
    `INSERT INTO band_events (id, venue, date, amount_pre_vat, amount_with_vat) VALUES (?, ?, ?, ?, ?)`
  ).run(id, venue, date, Math.round(gross / 1.18), gross);
  return id;
}

function addClient(name: string, email = '') {
  const id = uuid();
  db.prepare('INSERT INTO clients (id, name, email, tax_id) VALUES (?, ?, ?, ?)').run(id, name, email, '500000000');
  return id;
}

test('the template round-trips through one show and fills in the next', () => {
  const show = { band: 'הלהקה שלנו', venue: 'מועדון הרצליה', date: '04/11' };
  const title = 'הופעה להקת הלהקה שלנו מחווה מועדון הרצליה 04/11';
  const template = si.toTemplate(title, show);
  assert.equal(template, 'הופעה להקת {band} מחווה {venue} {date}');
  assert.equal(
    si.fillTemplate(template, { ...show, venue: 'מועדון חיפה', date: '12/12' }),
    'הופעה להקת הלהקה שלנו מחווה מועדון חיפה 12/12'
  );
});

test('the net amount is worked back from the report total, so the document comes to it exactly', () => {
  const net = si.showNetAmount({ amount_pre_vat: 10053, amount_with_vat: 11862 });
  assert.equal(net, 10052.54);
  assert.equal(Math.round((net + Math.round(net * 18) / 100) * 100) / 100, 11862);
  assert.equal(si.showNetAmount({ amount_pre_vat: 5000, amount_with_vat: 0 }), 5000);
});

test('the client is guessed from the venue, and issuing remembers it for the venue', async () => {
  const other = addClient('מועדון אחר בע"מ');
  const client = addClient('זאפה ניוקו בע"מ', 'billing@example.com');
  const first = addShow('זאפה הרצליה', '2026-11-04', 11862);

  const draft = si.buildShowInvoiceDraft(first);
  assert.equal(draft.client.id, client);
  assert.equal(draft.docType, 300);
  assert.equal(draft.lines[0].amount, 10052.54);
  assert.ok(draft.clients.some((c) => c.id === other));

  const calls: any[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(init.body) : null });
    if (String(url).includes('token')) return new Response(JSON.stringify({ accessToken: 't', expiresAt: Date.now() / 1000 + 3600 }));
    return new Response(JSON.stringify({ id: 'doc-1', number: 40240, type: 300 }));
  }) as any;
  try {
    const { invoice } = await si.issueShowInvoice(first, {
      clientId: client,
      description: 'הופעה להקת הלהקה שלנו זאפה הרצליה 04/11',
      lines: [{ sku: 'מחווה', description: 'מופע מחווה', amount: 10052.54 }],
      saveTemplate: true,
    });
    assert.equal(invoice.number, '40240');
    assert.equal(invoice.total, 11862);
  } finally {
    globalThis.fetch = realFetch;
  }

  const sent = calls.find((c) => c.url.endsWith('/documents'))!.body;
  assert.equal(sent.type, 300);
  assert.equal(sent.client.name, 'זאפה ניוקו בע"מ');
  assert.deepEqual(sent.income.map((l: any) => [l.catalogNum, l.description, l.price]), [['מחווה', 'מופע מחווה', 10052.54]]);

  const row = db.prepare('SELECT invoice_client_id, payment_status FROM band_events WHERE id = ?').get(first) as any;
  assert.equal(row.invoice_client_id, client);
  assert.equal(row.payment_status, 'invoice_sent');

  // The next show at another branch opens on the saved template and the same client.
  const next = addShow('זאפה ירושלים', '2026-12-01', 5900);
  const nextDraft = si.buildShowInvoiceDraft(next);
  assert.equal(nextDraft.client.id, client);
  assert.equal(nextDraft.description, 'הופעה להקת הלהקה שלנו זאפה ירושלים 01/12');
  assert.equal(nextDraft.lines[0].sku, 'מחווה');
  assert.equal(nextDraft.lines[0].description, 'מופע מחווה');
});

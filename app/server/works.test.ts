import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// db.ts opens its file on import, so the directory is set before any module is loaded.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'works-test-'));
const { db } = await import('./db.js');
const { listWorks, listClients, workToday, chargeableWorkSql } = await import('./queries.js');

const shift = (days: number) => {
  const d = new Date(`${workToday()}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};

before(() => {
  db.prepare("INSERT INTO clients (id, name) VALUES ('c1', 'Client')").run();
  const add = db.prepare(
    `INSERT INTO works (id, client_id, date, description, amount, vat_amount, total, status)
     VALUES (?, 'c1', ?, ?, 100, 18, 118, ?)`
  );
  add.run('past', shift(-3), 'past gig', 'unpaid');
  add.run('today', shift(0), 'tonight', 'unpaid');
  add.run('future', shift(10), 'next month', 'unpaid');
  add.run('billed', shift(-20), 'billed elsewhere', 'invoiced');
});

test('a future job is upcoming, not waiting to be billed', () => {
  const byId = Object.fromEntries((listWorks() as any[]).map((w) => [w.id, w]));
  assert.equal(byId.future.upcoming, 1);
  assert.equal(byId.past.upcoming, 0);
  assert.equal(byId.today.upcoming, 0);

  assert.deepEqual((listWorks({ status: 'unpaid' }) as any[]).map((w) => w.id).sort(), ['past', 'today']);
  assert.deepEqual((listWorks({ status: 'upcoming' }) as any[]).map((w) => w.id), ['future']);
});

test('the to-bill figures count only jobs whose date has arrived', () => {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM works WHERE ${chargeableWorkSql()}`).get(workToday()) as any;
  assert.equal(row.n, 2);
  const client = (listClients() as any[])[0];
  assert.equal(client.unpaid_count, 2);
  assert.equal(client.unpaid_total, 236);
  assert.equal(client.upcoming_count, 1);
});

test('cancelling an invoice drops the lines Morning mirrored from it and releases the jobs billed here', async () => {
  const { setInvoiceStatus } = await import('./invoiceService.js');
  db.prepare(
    `INSERT INTO invoices (id, number, doc_type, client_id, date, subtotal, vat_amount, total, status, external_id, source)
     VALUES ('inv-x', '9001', 305, 'c1', ?, 200, 36, 236, 'issued', 'ext-x', 'morning')`
  ).run(shift(-5));
  const add = db.prepare(
    `INSERT INTO works (id, client_id, date, description, amount, vat_amount, total, status, invoice_id, source)
     VALUES (?, 'c1', ?, ?, 100, 18, 118, 'invoiced', 'inv-x', ?)`
  );
  add.run('mirrored', shift(-5), 'line from the document', 'morning');
  add.run('own-job', shift(-5), 'job billed from the app', 'app');

  setInvoiceStatus('inv-x', 'cancelled');

  const rows = db.prepare("SELECT id, status, invoice_id FROM works WHERE id IN ('mirrored','own-job')").all() as any[];
  assert.deepEqual(rows, [{ id: 'own-job', status: 'unpaid', invoice_id: null }]);
  db.prepare("DELETE FROM works WHERE id = 'own-job'").run();
});

test('the «באיחור» invoice list is exactly what the inbox counts, across every year', async () => {
  const { listInvoices } = await import('./queries.js');
  const { inboxItems } = await import('./routes.js');
  const add = db.prepare(
    `INSERT INTO invoices (id, number, doc_type, client_id, date, due_date, subtotal, vat_amount, total, status, open_amount)
     VALUES (?, ?, 305, 'c1', ?, ?, 100, 18, 118, ?, ?)`
  );
  add.run('late-old', 'L1', '2024-01-10', '2024-02-10', 'issued', null);
  add.run('late-part', 'L2', shift(-60), shift(-30), 'issued', 50);
  add.run('not-due', 'L3', shift(-5), shift(10), 'issued', null);
  add.run('late-cancelled', 'L4', shift(-90), shift(-60), 'cancelled', null);
  add.run('late-paid', 'L5', shift(-90), shift(-60), 'paid', 0);
  // A חשבון עסקה Morning closed still reports its full open amount.
  db.prepare(
    `INSERT INTO invoices (id, number, doc_type, client_id, date, due_date, subtotal, vat_amount, total, status, open_amount)
     VALUES ('closed-proforma', 'L6', 300, 'c1', ?, ?, 100, 18, 118, 'paid', 118)`
  ).run(shift(-90), shift(-60));

  const late = listInvoices({ status: 'overdue', from: shift(-1), to: shift(0) }) as any[];
  assert.deepEqual(late.map((i) => i.id), ['late-old', 'late-part']);
  assert.equal(late[1].outstanding, 50);
  assert.equal(late[1].days_late, 30);

  const inbox = inboxItems().overdueInvoices;
  assert.equal(inbox.count, late.length);
  assert.equal(inbox.oldest.id, 'late-old');
});

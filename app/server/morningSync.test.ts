import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'morning-sync-test-'));
const { mapStatus, applyLineEdits, MORNING_STATUS } = await import('./morningSync.js');
const { grossOf, payeeVatPercent } = await import('./supplierPayments.js');

test('a document a credit invoice cancelled is cancelled here too, not left open', () => {
  assert.equal(mapStatus({ status: MORNING_STATUS.CANCELLED }), 'cancelled');
  assert.equal(mapStatus({ status: MORNING_STATUS.CANCELS_OTHER }), 'cancelled');
  assert.equal(mapStatus({ status: MORNING_STATUS.OPEN }), 'issued');
  assert.equal(mapStatus({ status: MORNING_STATUS.CLOSED }), 'paid');
  assert.equal(mapStatus({ status: MORNING_STATUS.CLOSED_MANUALLY }), 'paid');
});

const works = [
  { id: 'a', date: '2026-11-01', description: 'הופעה', amount: 1000, vat_amount: 180, total: 1180 },
  { id: 'b', date: '2026-11-02', description: 'חזרה', amount: 500, vat_amount: 90, total: 590 },
];

test('line edits change the text and price, and VAT follows the price', () => {
  const out = applyLineEdits(works, [{ id: 'a', description: 'הופעה בתל אביב', amount: '1200' }], 18);
  assert.deepEqual(out[0], { ...works[0], description: 'הופעה בתל אביב', amount: 1200, vat_amount: 216, total: 1416 });
  assert.equal(out[1], works[1], 'an untouched line is the same work');
});

test('no edits leaves the works exactly as they were', () => {
  assert.equal(applyLineEdits(works, undefined, 18), works);
  assert.equal(applyLineEdits(works, [{ id: 'a', description: 'הופעה', amount: 1000 }], 18)[0], works[0]);
});

test('line edits that cannot be issued are refused before Morning is called', () => {
  assert.throws(() => applyLineEdits(works, [{ id: 'zzz', amount: 1 }], 18), /לא שייכת/);
  assert.throws(() => applyLineEdits(works, [{ id: 'a', description: '  ' }], 18), /תיאור/);
  assert.throws(() => applyLineEdits(works, [{ id: 'a', amount: -5 }], 18), /לא תקין/);
  assert.throws(() => applyLineEdits(works, [{ id: 'a', amount: 0 }, { id: 'b', amount: 0 }], 18), /גדול מאפס/);
});

test('a payment to an עוסק מורשה is grossed up by VAT; a פטור one is not', () => {
  assert.equal(grossOf(1000, 18), 1180);
  assert.equal(grossOf(1000, 0), 1000);
  assert.equal(payeeVatPercent({ charges_vat: false }), 0);
  assert.ok(payeeVatPercent({ charges_vat: true }) > 0);
});

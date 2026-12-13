import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

// As in the other tests: the directory first, then the modules that open the database in it.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-write-test-'));
const { db, uuid } = await import('./db.js');
const { handleRpc } = await import('./mcpServer.js');
const board = await import('./showBoard.js');
const { refreshPrivate } = await import('./showPrivacy.js');
const { getEvent } = await import('./band.js');

const READER = { canWrite: false };
const EDITOR = { canWrite: true };

let rpcId = 0;
function call(name: string, args: Record<string, unknown>, ctx = EDITOR) {
  const reply = handleRpc({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name, arguments: args } }, ctx) as any;
  return reply;
}
/** A tool's own answer, or its refusal text when it refused. */
function result(name: string, args: Record<string, unknown>) {
  const reply = call(name, args);
  assert.ok(reply.result, `${name} answered with a protocol error: ${JSON.stringify(reply.error)}`);
  return reply.result.isError ? { refused: reply.result.content[0].text } : reply.result.structuredContent;
}

function addShow(fields: Record<string, unknown> = {}) {
  const id = uuid();
  const row = { id, venue: 'מועדון', date: '2099-05-01', ...fields };
  const cols = Object.keys(row);
  db.prepare(`INSERT INTO band_events (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...Object.values(row));
  refreshPrivate(id);
  return id;
}

let soundA = '';
let soundB = '';

before(() => {
  soundA = uuid();
  soundB = uuid();
  db.prepare("INSERT INTO band_suppliers (id, name, role) VALUES (?, 'סאונדמן א', 'soundman')").run(soundA);
  db.prepare("INSERT INTO band_suppliers (id, name, role) VALUES (?, 'סאונדמן ב', 'soundman')").run(soundB);
});

test('a read-only connection neither sees nor can call the write tools', () => {
  const listed = (ctx: { canWrite: boolean }) =>
    (handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, ctx) as any).result.tools.map((t: any) => t.name);
  const writes = ['board_mark_not_show', 'band_update_show_report', 'band_update_show_cost', 'band_set_crew'];
  for (const name of writes) {
    assert.ok(!listed(READER).includes(name), `${name} listed to a reader`);
    assert.ok(listed(EDITOR).includes(name), `${name} missing for an editor`);
  }
  assert.ok(listed(READER).includes('board_items'));
  // No context at all is the reader's.
  const reply = handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'band_set_crew', arguments: {} } }) as any;
  assert.match(reply.error.message, /reading only/);
});

test('marking an entry as not a show takes it off both boards and can be undone', () => {
  const id = addShow({ date: '2099-06-01', venue: 'חזרה באולפן' });
  const key = `show:${id}`;
  const token = board.setBoardEnabled('crew', true);
  const onCrew = () => board.crewBoard(token).shows.some((s: any) => s.date === '2099-06-01');
  assert.ok(onCrew());

  const marked = result('board_mark_not_show', { key, not_show: true });
  assert.equal(marked.not_show, true);
  assert.equal(marked.on_public_board, false);
  assert.equal(marked.on_crew_board, false);
  assert.ok(!onCrew());
  // Still in the books.
  assert.ok(getEvent(id));
  const listed = result('board_items', { from: '2099-06-01' }).rows.find((r: any) => r.key === key);
  assert.equal(listed.not_show, true);

  result('board_mark_not_show', { key, not_show: false });
  assert.ok(onCrew());
  assert.match(result('board_mark_not_show', { key: 'show:missing', not_show: true }).refused, /failed/);
  assert.match(result('board_mark_not_show', { key }).refused, /true or false/);
});

test('the report tool fills in income and status, and leaves the fund transfer to the app', () => {
  const id = addShow({ date: '2099-07-01' });
  const out = result('band_update_show_report', { event_id: id, amount_pre_vat: 5000, payment_status: 'invoice_sent' });
  assert.equal(out.after.amount_pre_vat, 5000);
  assert.ok(out.after.amount_with_vat > 5000, 'the VAT side follows');
  assert.equal(out.after.payment_status, 'invoice_sent');

  assert.match(result('band_update_show_report', { event_id: id, payment_status: 'fund_transferred' }).refused, /fund/);
  assert.match(result('band_update_show_report', { event_id: id, amount_pre_vat: -3 }).refused, /0 or more/);
  assert.match(result('band_update_show_report', { event_id: id }).refused, /at least one/);
  assert.match(result('band_update_show_report', { event_id: 'nope', amount_pre_vat: 1 }).refused, /no show/);

  const moved = addShow({ date: '2099-07-02', payment_status: 'fund_transferred' });
  assert.match(result('band_update_show_report', { event_id: moved, payment_status: 'received' }).refused, /already/);
  assert.equal(getEvent(moved).payment_status, 'fund_transferred');
});

test('the cost tool sets one known line and the show is recalculated', () => {
  const id = addShow({ date: '2099-08-01', amount_pre_vat: 4000 });
  const out = result('band_update_show_cost', { event_id: id, field: 'soundman', amount: 700 });
  assert.equal(out.previous, 0);
  assert.equal(out.amount, 700);
  assert.equal(out.show.expenses, 700);
  assert.equal(out.show.profit, 3300);
  assert.match(result('band_update_show_cost', { event_id: id, field: 'not_a_line', amount: 1 }).refused, /unknown cost field/);
});

test('the crew tool swaps one role and checks its arguments', () => {
  const id = addShow({ date: '2099-09-01' });
  result('band_set_crew', { event_id: id, role: 'soundman', supplier_id: soundA });
  const swapped = result('band_set_crew', { event_id: id, role: 'soundman', supplier_id: soundB });
  assert.equal(swapped.assignment.supplier_id, soundB);
  const row = db.prepare("SELECT supplier_id FROM band_event_assignments WHERE event_id = ? AND role = 'soundman'").get(id) as any;
  assert.equal(row.supplier_id, soundB);

  assert.match(result('band_set_crew', { event_id: id, role: 'no_such_role', supplier_id: soundA }).refused, /unknown role/);
  assert.match(result('band_set_crew', { event_id: id, role: 'soundman' }).refused, /exactly one/);
  assert.match(result('band_set_crew', { event_id: id, role: 'soundman', supplier_id: soundA, clear: true }).refused, /exactly one/);
  assert.match(result('band_set_crew', { event_id: id, role: 'soundman', supplier_id: 'ghost' }).refused, /no supplier with id ghost/);

  result('band_set_crew', { event_id: id, role: 'soundman', clear: true });
  assert.equal(db.prepare("SELECT 1 FROM band_event_assignments WHERE event_id = ? AND role = 'soundman'").get(id), undefined);
});

test('the crew tool refuses a supplier of another role', () => {
  const light = uuid();
  db.prepare("INSERT INTO band_suppliers (id, name, role, default_amount) VALUES (?, 'תאורן', 'lightman', 800)").run(light);
  const show = addShow();
  const r = result('band_set_crew', { event_id: show, role: 'soundman', supplier_id: light });
  assert.match(r.refused, /lightman supplier, not soundman/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM band_event_assignments WHERE event_id = ?').get(show) as any).n, 0);
});

test('a cost line already marked paid is left to the app, for its cost and its crew', () => {
  const show = addShow();
  assert.ok(!result('band_set_crew', { event_id: show, role: 'soundman', supplier_id: soundA }).refused);
  assert.ok(!result('band_update_show_cost', { event_id: show, field: 'soundman', amount: 700 }).refused);
  db.prepare('UPDATE band_event_expenses SET soundman_paid = 1 WHERE event_id = ?').run(show);
  assert.match(result('band_update_show_cost', { event_id: show, field: 'soundman', amount: 900 }).refused, /already marked paid/);
  assert.match(result('band_set_crew', { event_id: show, role: 'soundman', supplier_id: soundB }).refused, /already marked paid/);
  assert.equal((db.prepare('SELECT soundman FROM band_event_expenses WHERE event_id = ?').get(show) as any).soundman, 700);
});

test('clearing one side of the fee clears the other', () => {
  const show = addShow();
  result('band_update_show_report', { event_id: show, amount_pre_vat: 5000 });
  assert.ok(Number(getEvent(show).amount_with_vat) > 5000);
  const r = result('band_update_show_report', { event_id: show, amount_pre_vat: 0 });
  assert.equal(r.after.amount_pre_vat, 0);
  assert.equal(r.after.amount_with_vat, 0);
});

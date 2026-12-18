/**
 * A show cancelled in the calendar has to leave the site: the public board, the crew board and
 * «לא חויב». Runs the real sync against a stub Google Calendar on localhost.
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';

// What the stub calendar holds: the list it returns, and what a lookup by id answers.
let listed: any[] = [];
let byId = new Map<string, { status: number; body?: any }>();
let lastListQuery = '';

const server = http.createServer((req, res) => {
  const url = new URL(req.url!, 'http://localhost');
  const send = (status: number, body: any) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === '/token') return send(200, { access_token: 'test', expires_in: 3600 });
  const list = url.pathname.match(/^\/calendars\/[^/]+\/events$/);
  if (list) {
    lastListQuery = url.search;
    const showDeleted = url.searchParams.get('showDeleted') === 'true';
    return send(200, { items: listed.filter((e) => showDeleted || e.status !== 'cancelled') });
  }
  const one = url.pathname.match(/^\/calendars\/[^/]+\/events\/([^/]+)$/);
  if (one) {
    const hit = byId.get(decodeURIComponent(one[1]));
    return hit ? send(hit.status, hit.body ?? {}) : send(404, { error: 'not found' });
  }
  send(404, {});
});

await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

// Set before any module is loaded: db.ts opens its file on import, the client reads its URLs.
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'calendar-cancel-test-'));
process.env.GOOGLE_OAUTH_TOKEN_URL = `${base}/token`;
process.env.GOOGLE_CALENDAR_API_URL = base;
process.env.GOOGLE_CLIENT_ID = 'id';
process.env.GOOGLE_CLIENT_SECRET = 'secret';
process.env.GOOGLE_REFRESH_TOKEN = 'refresh';

const { db, uuid } = await import('./db.js');
const { createRule } = await import('./calendarRules.js');
const { pullShowsFromCalendar } = await import('./calendarSync.js');
const { boardItems } = await import('./showBoard.js');
const { listWorks, listClients } = await import('./queries.js');

after(() => server.close());

// A date inside the sync window, a few days ahead.
const soon = (() => {
  const d = new Date();
  d.setDate(d.getDate() + 7);
  return d.toISOString().slice(0, 10);
})();

let personalRule: any;
let bandRule: any;

before(() => {
  db.prepare('DELETE FROM calendar_rules').run();
  personalRule = createRule({
    name: 'Tribute shows', target: 'personal', keywords: 'טריביוט', client_name: 'Example Productions',
    fixed_amount: 1000, enabled: 1,
  });
  bandRule = createRule({ name: 'Band', target: 'band', keywords: 'הלהקה', enabled: 1 });
});

beforeEach(() => {
  listed = [];
  byId = new Map();
  db.prepare('DELETE FROM works').run();
  db.prepare('DELETE FROM band_event_expenses').run();
  db.prepare('DELETE FROM band_events').run();
});

const event = (id: string, summary: string, extra: any = {}) => ({
  id, status: 'confirmed', summary, start: { dateTime: `${soon}T20:30:00+02:00` },
  location: 'Example Hall, Example City', ...extra,
});

const work = (eventId: string) => db.prepare('SELECT * FROM works WHERE calendar_event_id = ?').get(eventId) as any;
const show = (eventId: string) => db.prepare('SELECT * FROM band_events WHERE calendar_event_id = ?').get(eventId) as any;
const onBoard = (key: string) => boardItems().find((i) => i.key === key);

test('the sync asks Google for deleted events', async () => {
  await pullShowsFromCalendar();
  assert.match(lastListQuery, /showDeleted=true/);
});

test('an event deleted in the calendar removes its unbilled work and its board entry', async () => {
  listed = [event('ev-a', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  const w = work('ev-a');
  assert.ok(w);
  assert.equal(onBoard(`work:${w.id}`)?.on_public, true);

  // Deleted: Google lists it as cancelled, with nothing but its id.
  listed = [{ id: 'ev-a', status: 'cancelled' }];
  const result = await pullShowsFromCalendar();
  assert.equal(work('ev-a'), undefined);
  assert.equal(onBoard(`work:${w.id}`), undefined);
  assert.equal(result.removed, 1);
});

test('an event gone from the list altogether is confirmed by id, then removed', async () => {
  // The case that stayed on the site: deleted months ago, so Google no longer lists it at all.
  listed = [event('ev-b', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  assert.ok(work('ev-b'));

  listed = [];
  byId.set('ev-b', { status: 404 });
  const result = await pullShowsFromCalendar();
  assert.equal(work('ev-b'), undefined);
  assert.equal(result.vanished.checked, 1);
  assert.equal(result.vanished.removed, 1);
});

test('a work priced by hand is kept but marked cancelled: off the board and out of «לא חויב»', async () => {
  listed = [event('ev-c', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  const w = work('ev-c');
  // A price someone typed is bookkeeping, not the sync's to delete.
  db.prepare('UPDATE works SET amount = 1750, total = 2065 WHERE id = ?').run(w.id);

  listed = [];
  byId.set('ev-c', { status: 200, body: { id: 'ev-c', status: 'cancelled' } });
  const result = await pullShowsFromCalendar();
  const kept = work('ev-c');
  assert.ok(kept.calendar_cancelled_at);
  assert.equal(result.cancelled, 1);
  const item = onBoard(`work:${w.id}`)!;
  assert.equal(item.on_public, false);
  assert.equal(item.off_reason, 'בוטל ביומן');
  assert.equal((listWorks({ status: 'upcoming' }) as any[]).length, 0);
  assert.equal((listWorks({ status: 'cancelled' }) as any[]).length, 1);
  const client = (listClients() as any[]).find((c) => c.name === 'Example Productions');
  assert.equal(client.upcoming_count, 0);

  // Restored in the calendar: the mark comes off.
  listed = [event('ev-c', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  assert.equal(work('ev-c').calendar_cancelled_at, null);
});

test('an event that only moved out of the window is not cancelled', async () => {
  listed = [event('ev-d', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  listed = [];
  byId.set('ev-d', { status: 200, body: event('ev-d', 'טריביוט באולם הדוגמה', { start: { dateTime: '2031-06-01T20:30:00+03:00' } }) });
  const result = await pullShowsFromCalendar();
  assert.equal(result.vanished.alive, 1);
  assert.equal(work('ev-d').date, '2031-06-01');
  assert.equal(work('ev-d').calendar_cancelled_at, null);
});

test('a failed lookup decides nothing', async () => {
  listed = [event('ev-e', 'טריביוט באולם הדוגמה')];
  await pullShowsFromCalendar();
  listed = [];
  byId.set('ev-e', { status: 500 });
  const result = await pullShowsFromCalendar();
  assert.equal(result.vanished.skipped, 1);
  assert.ok(work('ev-e'));
  assert.equal(work('ev-e').calendar_cancelled_at, null);
});

test('a band show with money entered is kept, marked, and off both boards', async () => {
  listed = [event('ev-f', 'הלהקה במועדון הדוגמה')];
  await pullShowsFromCalendar();
  const s = show('ev-f');
  assert.ok(s);
  db.prepare('UPDATE band_events SET tickets = 120 WHERE id = ?').run(s.id);

  listed = [{ id: 'ev-f', status: 'cancelled' }];
  await pullShowsFromCalendar();
  const kept = show('ev-f');
  assert.ok(kept.calendar_cancelled_at);
  const item = onBoard(`show:${s.id}`)!;
  assert.equal(item.on_public, false);
  assert.equal(item.cancelled, true);
});

test('an empty band show cancelled in the calendar is removed', async () => {
  listed = [event('ev-g', 'הלהקה במועדון הדוגמה')];
  await pullShowsFromCalendar();
  assert.ok(show('ev-g'));
  listed = [];
  await pullShowsFromCalendar();
  assert.equal(show('ev-g'), undefined);
});

test('a work drawn by another rule is not touched by a cancelled event in this one', async () => {
  // Same id, different rule recorded on the row: a personal rule only cleans up its own works.
  const other = uuid();
  const clientId = (db.prepare('SELECT id FROM clients LIMIT 1').get() as any)?.id
    ?? (db.prepare("INSERT INTO clients (id, name) VALUES (?, 'Other client') RETURNING id").get(uuid()) as any).id;
  db.prepare(
    `INSERT INTO works (id, client_id, date, description, amount, vat_amount, total, status, calendar_event_id,
       calendar_rule_id, source) VALUES (?, ?, ?, 'x', 500, 90, 590, 'unpaid', 'ev-h', 'some-other-rule', 'calendar')`
  ).run(other, clientId, soon);
  listed = [{ id: 'ev-h', status: 'cancelled' }];
  await pullShowsFromCalendar({ ruleId: personalRule.id });
  assert.ok(work('ev-h'));
  assert.equal(work('ev-h').calendar_cancelled_at, null);
  void bandRule;
});

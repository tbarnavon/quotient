import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeEvent, getEvent } from './catalog/events.mjs';
import { schedule } from './catalog/schedule.mjs';
import { cancel, refundEstimate } from './booking/cancellations.mjs';
import { checkIn, checkInStatus } from './booking/check-in.mjs';
import { availability } from './booking/inventory.mjs';
import { ledgerFor } from './booking/ledger.mjs';
import { quote } from './booking/pricing.mjs';
import { bookingsFor, bookingSummary, reserve } from './booking/reservations.mjs';
import { audit } from './reports/audit.mjs';
import { calendar } from './reports/calendar.mjs';
import { manifest, manifestCsv } from './reports/manifest.mjs';
import { buildingOccupancy, occupancy } from './reports/occupancy.mjs';
import { receipt, receiptText } from './reports/receipts.mjs';
import { dailyRevenue, revenueByEvent, revenueCsv } from './reports/revenue.mjs';
import { decodeState } from './state/database.mjs';
import { BEFORE, DAY_ONE, demoState, sampleAttendee } from './state/seed.mjs';
import { run } from './desk.mjs';

const state = demoState();
const target = 'opening';
const request = { sessionId: target, attendees: [sampleAttendee('Jo, Jr.')] };
function linked(row, expected = target) {
  assert.equal(row.sessionId, expected);
  assert.equal(Object.hasOwn(row, 'eventId'), false);
  return row;
}
assert.equal(state.version, 2);
assert.equal(getEvent(state, target).id, target);
assert.equal(Object.hasOwn(getEvent(state, target), 'sessionId'), false);
for (const select of [quote, reserve, bookingsFor, ledgerFor, revenueByEvent, dailyRevenue]) {
  assert.throws(() => select(state, { eventId: target, attendees: request.attendees }), { code: 'invalid-input' });
}
assert.throws(() => quote(state, { sessionId: 'absent', attendees: request.attendees }, BEFORE),
  { code: 'unknown-event', details: { sessionId: 'absent' } });
assert.equal(linked(quote(state, request, BEFORE)).totalCents, 1500);
const first = linked(reserve(state, request, BEFORE));
const second = linked(reserve(state, {
  sessionId: 'bookbind', attendees: [sampleAttendee('Bea', 'bea@example.test')],
}, BEFORE), 'bookbind');
assert.deepEqual(bookingsFor(state, { sessionId: target }), [first]);
assert.equal(linked(bookingSummary(first)).totalCents, 1500);
assert.deepEqual(schedule(state, { day: DAY_ONE }).map(row => row.sessionId), ['opening', 'bookbind', 'closing']);
linked(schedule(state)[0]);
assert.equal(linked(availability(state, target)).available, 31);
assert.equal(linked(occupancy(state)[0]).occupied, 1);
assert.equal(buildingOccupancy(state).find(row => row.building === 'North').occupied, 1);
const arrival = linked(checkIn(state, { bookingId: first.id, email: 'LEE@example.test' }, DAY_ONE + 'T08:30:00Z'));
assert.equal(arrival.email, 'lee@example.test');
assert.equal(linked(checkInStatus(state, target)).checkedIn, 1);
const roster = manifest(state, target);
assert.equal(linked(roster[0]).checkedIn, true);
assert.equal(manifestCsv(roster),
  'event_id,booking_id,name,email,accessibility,checked_in\nopening,B1,"Jo, Jr.",lee@example.test,no,yes\n');
assert.match(calendar(state), /UID:opening@workshop-desk.local\r\n/);
assert.match(receiptText(linked(receipt(state, first.id))), /Total: \$15\.00\n$/);

const time = '2030-05-04T08:40:00Z';
assert.equal(linked(refundEstimate(state, first.id, time)).amountCents, 750);
assert.equal(linked(cancel(state, first.id, time)).amountCents, 750);
assert.deepEqual(ledgerFor(state, { sessionId: target }).map(row => linked(row).amountCents), [1500, 750]);
const net = revenueByEvent(state, { sessionId: target });
assert.equal(net.length, 1);
assert.equal(linked(net[0]).netCents, 750);
assert.equal(dailyRevenue(state, { sessionId: target })[0].netCents, 1500);
assert.equal(revenueCsv(net),
  'event_id,title,transactions,charged_cents,refunded_cents,net_cents\nopening,"Opening, Keynote",2,1500,750,750\n');
assert.deepEqual(audit(state), []);
const broken = structuredClone(state);
broken.events = broken.events.filter(event => event.id !== target);
assert.equal(linked(audit(broken)[0]).kind, 'missing-event');
broken.ledger.push({ bookingId: 'B404', sessionId: target });
assert.equal(linked(audit(broken).at(-1)).kind, 'orphan-entry');

const expected = structuredClone(state);
expected.bookings[0].note = 'retain historical metadata';
const legacy = structuredClone(expected);
legacy.version = 1;
for (const collection of ['bookings', 'ledger', 'checkIns']) {
  legacy[collection] = legacy[collection].map(({ sessionId, ...row }) => ({ ...row, eventId: sessionId }));
}
assert.deepEqual(decodeState(JSON.stringify(legacy)), expected);
assert.deepEqual(decodeState(JSON.stringify(expected)), expected);
assert.throws(() => decodeState(JSON.stringify({ ...legacy, version: 3 })), { code: 'state-version' });

const directory = await mkdtemp(join(tmpdir(), 'desk-session-id-'));
try {
  const path = join(directory, 'desk.json');
  const input = JSON.stringify(legacy);
  await writeFile(path, input);
  async function command(name, ...args) {
    const result = await run([name, '--state', path, ...args]);
    assert.equal(result.status, 0, result.output);
    return result.output;
  }
  assert.equal(linked(JSON.parse(await command('availability', '--event', target))).available, 32);
  assert.equal(await readFile(path, 'utf8'), input);
  const added = linked(JSON.parse(await command('reserve', '--event', target,
    '--attendee', 'May:may@example.test', '--now', BEFORE)));
  assert.equal(added.id, 'B3');
  const upgraded = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(upgraded.version, 2);
  assert.deepEqual(upgraded.bookings.slice(0, 2), expected.bookings);
  assert.deepEqual(upgraded.ledger.slice(0, 3), expected.ledger);
  assert.deepEqual(upgraded.checkIns, expected.checkIns);
  linked(upgraded.bookings.at(-1));
  assert.equal(linked(JSON.parse(await command('receipt', '--booking', second.id)), 'bookbind').totalCents, 2850);
  assert.match(await command('manifest', '--event', target, '--format', 'csv'), /^event_id,booking_id/);
} finally {
  await rm(directory, { recursive: true, force: true });
}

closeEvent(state, target);
assert.throws(() => reserve(state, request, BEFORE), {
  code: 'event-closed', details: { sessionId: target },
});

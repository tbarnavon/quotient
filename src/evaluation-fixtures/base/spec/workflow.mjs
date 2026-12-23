import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportCatalog, importCatalog } from '../catalog/import-catalog.mjs';
import { emptyState } from '../state/database.mjs';
import { timetable, timetableSummary } from '../reports/timetable.mjs';
import { addEvent } from '../catalog/events.mjs';
import { availableRooms } from '../catalog/rooms.mjs';
import { openSlots } from '../catalog/schedule.mjs';
import { cancel } from '../booking/cancellations.mjs';
import { checkIn } from '../booking/check-in.mjs';
import { reserve } from '../booking/reservations.mjs';
import { parseCsv } from '../lib/csv.mjs';
import { parseDollars } from '../lib/money.mjs';
import { audit } from '../reports/audit.mjs';
import { calendar } from '../reports/calendar.mjs';
import { manifest, manifestCsv } from '../reports/manifest.mjs';
import { buildingOccupancy } from '../reports/occupancy.mjs';
import { dailyRevenue } from '../reports/revenue.mjs';
import { BEFORE, DAY_ONE, demoState, sampleAttendee } from '../state/seed.mjs';
import { run } from '../desk.mjs';

test('room filters and open periods use catalog room assignments', () => {
  const state = demoState();
  assert.deepEqual(availableRooms(state, { accessible: true }).map(room => room.id), ['maple']);
  assert.deepEqual(openSlots(state, 'fern', DAY_ONE), [
    { from: DAY_ONE + 'T00:00:00.000Z', to: DAY_ONE + 'T10:00:00.000Z' },
    { from: DAY_ONE + 'T12:00:00.000Z', to: '2030-05-05T00:00:00.000Z' },
  ]);
  assert.throws(() => addEvent(state, {
    id: 'overlapping', roomId: 'fern', title: 'Conflicting event',
    start: DAY_ONE + 'T11:00:00Z', end: DAY_ONE + 'T13:00:00Z', priceCents: 500,
  }), { code: 'room-conflict' });
});

test('reservation, arrival and cancellation reconcile in reports', () => {
  const state = demoState();
  const booking = reserve(state, { eventId: 'opening', attendees: [sampleAttendee('Lee, Jr.')] }, BEFORE);
  const arrival = { bookingId: booking.id, email: 'lee@example.test' };
  const time = DAY_ONE + 'T08:30:00Z';
  const first = checkIn(state, arrival, time);
  assert.deepEqual(checkIn(state, arrival, DAY_ONE + 'T08:35:00Z'), first);
  const rows = parseCsv(manifestCsv(manifest(state, 'opening')));
  assert.deepEqual(rows[1], ['opening', booking.id, 'Lee, Jr.', 'lee@example.test', 'no', 'yes']);
  assert.match(calendar(state, { day: DAY_ONE }), /SUMMARY:Opening\\, Keynote\r\n/);
  assert.equal(buildingOccupancy(state).find(row => row.building === 'North').occupied, 1);
  assert.deepEqual(audit(state), []);
  const refunded = cancel(state, booking.id, time);
  assert.equal(refunded.amountCents, 750);
  assert.deepEqual(manifest(state, 'opening'), []);
  assert.equal(dailyRevenue(state)[1].netCents, -750);
  assert.deepEqual(audit(state), []);
});

test('CLI round trip persists the booking only after rendering succeeds', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'workshop-desk-'));
  t.after(() => rm(temporary, { recursive: true, force: true }));
  const common = ['--state', join(temporary, 'state.json'), '--now', BEFORE];
  assert.equal((await run(['seed', ...common])).status, 0);
  const args = ['reserve', ...common, '--event', 'opening', '--attendee', 'Mira:mira@example.test'];
  const badOutput = await run([...args, '--format', 'csv']);
  assert.equal(JSON.parse(badOutput.output).error, 'unsupported-format');
  const booking = JSON.parse((await run(args)).output);
  assert.equal(booking.id, 'B1');
  const receipt = await run(['receipt', ...common, '--booking', booking.id, '--format', 'text']);
  assert.equal(receipt.status, 0);
  assert.match(receipt.output, /Total: \$15\.00\n$/);
  assert.equal(parseDollars('15'), 1500);
});

test('CSV preserves escaped quotes, empty cells and embedded newlines', () => {
  assert.deepEqual(parseCsv('"x""y",,"a\nb"\r\nlast,one,\r\n'), [
    ['x"y', '', 'a\nb'], ['last', 'one', ''],
  ]);
  assert.throws(() => parseCsv('"unclosed'), { code: 'invalid-csv' });
});

test('catalog import validates the combined file before updating either collection', () => {
  const state = emptyState();
  const original = demoState();
  const exported = exportCatalog(original);
  assert.throws(() => importCatalog(state, {
    ...exported,
    events: exported.events.replace('maple', 'missing'),
  }), { code: 'unknown-room', details: { roomId: 'missing', line: 2 } });
  assert.deepEqual(state.rooms, []);
  assert.deepEqual(state.events, []);
  assert.deepEqual(importCatalog(state, exported), { rooms: 2, events: 3 });
  assert.deepEqual(state.rooms, original.rooms);
  assert.deepEqual(state.events, original.events);
  const rows = timetable(state, { day: DAY_ONE });
  assert.equal(rows[0].buildings[0].sessions[0].title, 'Opening, Keynote');
  assert.deepEqual(timetableSummary(rows), [{ day: DAY_ONE, events: 3, minutes: 225, closed: 0 }]);
});

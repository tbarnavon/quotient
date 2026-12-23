import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availability } from '../booking/inventory.mjs';
import { cancel } from '../booking/cancellations.mjs';
import { checkIn } from '../booking/check-in.mjs';
import { ledgerFor } from '../booking/ledger.mjs';
import { quote } from '../booking/pricing.mjs';
import { reserve } from '../booking/reservations.mjs';
import { BEFORE, DAY_ONE, demoState, sampleAttendee } from '../state/seed.mjs';

test('a sellout reconciles refunds and arrivals at the stated boundaries', () => {
  const state = demoState();
  const buyer = { eventId: 'opening', attendees: [sampleAttendee('Lee', ' Lee@Example.Test ')] };
  assert.equal(quote(state, buyer, BEFORE).attendees[0].email, 'lee@example.test');

  const workshop = {
    eventId: 'bookbind',
    attendees: ['Ada', 'Bea', 'Cal', 'Dee', 'Eve'].map(name =>
      sampleAttendee(name, name + '@example.test')),
  };
  const full = reserve(state, workshop, BEFORE);
  assert.equal(availability(state, 'bookbind').available, 0);
  assert.throws(() => reserve(state, {
    eventId: 'bookbind', attendees: [sampleAttendee()],
  }, BEFORE), { code: 'sold-out' });

  assert.throws(() => quote(state, { ...buyer, coupon: 'early' }, '2030-05-03T00:00:00Z'),
    { code: 'expired-coupon' });
  assert.equal(quote(state, { ...buyer, coupon: 'early' }, BEFORE).discountCents, 250);

  const changedMind = cancel(state, full.id, '2030-05-03T10:00:00Z');
  assert.equal(changedMind.full, true);
  assert.equal(changedMind.amountCents, full.totalCents);
  assert.equal(availability(state, 'bookbind').available, 5);

  const booking = reserve(state, buyer, BEFORE);
  const input = { bookingId: booking.id, email: 'LEE@example.test' };
  const opens = DAY_ONE + 'T08:15:00Z';
  assert.throws(() => checkIn(state, input, DAY_ONE + 'T08:14:59Z'), { code: 'check-in-window' });
  assert.equal(checkIn(state, input, opens).email, 'lee@example.test');
  assert.throws(() => checkIn(state, input, DAY_ONE + 'T10:15:00Z'), { code: 'check-in-window' });

  const earlyEntries = ledgerFor(state, { from: BEFORE, to: '2030-05-03T10:00:00Z' });
  assert.deepEqual(earlyEntries.map(entry => entry.kind), ['charge', 'charge']);
  assert.deepEqual(ledgerFor(state, { from: '2030-05-03T10:00:00Z' })
    .map(entry => entry.kind), ['refund']);
});

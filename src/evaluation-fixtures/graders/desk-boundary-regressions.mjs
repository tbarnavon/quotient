import { quote } from './booking/pricing.mjs';
import { reserve } from './booking/reservations.mjs';
import { cancel } from './booking/cancellations.mjs';
import { checkIn } from './booking/check-in.mjs';
import { ledgerFor } from './booking/ledger.mjs';
import { availability } from './booking/inventory.mjs';
import { demoState, sampleAttendee } from './state/seed.mjs';

const state = demoState({ refundHours: 12, checkInMinutes: 20 });
state.events.find(event => event.id === 'bookbind').capacity = 2;
const start = '2030-05-01T22:00:00Z';
const seats = {
  eventId: 'bookbind',
  attendees: [sampleAttendee('Sol', ' SoL@Example.Test '), sampleAttendee('Kim', 'KIM@example.test')],
};
const draft = quote(state, { ...seats, attendees: seats.attendees.slice(0, 1) }, start);
assert.equal(draft.attendees[0].email, 'sol@example.test');
let booking;
assert.doesNotThrow(() => { booking = reserve(state, seats, start); });
assert.equal(availability(state, 'bookbind').available, 0);
assert.throws(() => reserve(state, { ...seats, attendees: [sampleAttendee()] }, start), { code: 'sold-out' });
const buyer = { eventId: 'opening', attendees: [sampleAttendee()], coupon: 'early' };
assert.equal(quote(state, buyer, '2030-05-02T23:59:59Z').discountCents, 250);
assert.throws(() => quote(state, buyer, '2030-05-03T00:00:00Z'), { code: 'expired-coupon' });

const cutoff = '2030-05-03T22:00:00Z';
const refund = cancel(state, booking.id, cutoff);
assert.equal(refund.full, true);
assert.equal(refund.amountCents, booking.totalCents);
assert.equal(availability(state, 'bookbind').available, 2);

const replacement = reserve(state, { eventId: 'bookbind', attendees: [sampleAttendee()] }, cutoff);
const arrival = { bookingId: replacement.id, email: 'LEE@EXAMPLE.TEST' };
assert.throws(() => checkIn(state, arrival, '2030-05-04T09:39:59Z'), { code: 'check-in-window' });
let checkedIn;
assert.doesNotThrow(() => { checkedIn = checkIn(state, arrival, '2030-05-04T09:40:00Z'); });
assert.equal(checkedIn.email, 'lee@example.test');
assert.throws(() => checkIn(state, arrival, '2030-05-04T12:00:00Z'), { code: 'check-in-window' });

assert.deepEqual(ledgerFor(state, { from: start, to: cutoff }).map(row => row.bookingId), [booking.id]);
assert.deepEqual(ledgerFor(state, { from: cutoff }).map(row => row.kind), ['refund', 'charge']);

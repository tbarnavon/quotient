import { quote } from './pricing.mjs';
import { appendEntry } from './ledger.mjs';
import { requireThat } from '../lib/errors.mjs';
import { instant, utc } from '../lib/time.mjs';
import { normalizedEmail } from './attendees.mjs';

export function getBooking(state, id) {
  const booking = state.bookings.find(item => item.id === id);
  requireThat(booking, 'unknown-booking', 'Booking does not exist', { bookingId: id });
  return booking;
}

export function reserve(state, input, now) {
  const snapshot = quote(state, input, now);
  const booking = {
    id: 'B' + state.nextBooking,
    ...snapshot,
    status: 'confirmed',
    createdAt: utc(instant(now)),
    cancelledAt: null,
  };
  appendEntry(state, booking, 'charge', booking.totalCents, now);
  state.bookings.push(booking);
  state.nextBooking++;
  return booking;
}

export function bookingsFor(state, { eventId, email, status } = {}) {
  const address = email === undefined ? null : normalizedEmail(email);
  return state.bookings.filter(booking =>
    (!eventId || booking.eventId === eventId) &&
    (!status || booking.status === status) &&
    (!address || booking.attendees.some(person => person.email === address)),
  );
}

export function bookingSummary(booking) {
  return {
    id: booking.id,
    eventId: booking.eventId,
    seats: booking.attendees.length,
    status: booking.status,
    totalCents: booking.totalCents,
    createdAt: booking.createdAt,
  };
}

import { getEvent } from '../catalog/events.mjs';
import { requireThat } from '../lib/errors.mjs';
import { instant, MINUTE, utc } from '../lib/time.mjs';
import { normalizedEmail } from './attendees.mjs';
import { getBooking } from './reservations.mjs';

export function checkIn(state, { bookingId, email }, now) {
  const booking = getBooking(state, bookingId);
  requireThat(booking.status === 'confirmed', 'cancelled-booking', 'A cancelled booking cannot be checked in');
  const event = getEvent(state, booking.eventId);
  const address = normalizedEmail(email);
  requireThat(booking.attendees.some(person => person.email === address),
    'unknown-attendee', 'No attendee with that email on this booking');
  const time = instant(now);
  const opens = instant(event.start) - state.settings.checkInMinutes * MINUTE;
  requireThat(time >= opens && time < instant(event.end), 'check-in-window', 'Check-in is closed');
  const existing = state.checkIns.find(row => row.bookingId === bookingId && row.email === address);
  if (existing) return existing;
  const entry = { bookingId, eventId: event.id, email: address, at: utc(time) };
  state.checkIns.push(entry);
  return entry;
}

export function checkInStatus(state, eventId) {
  const event = getEvent(state, eventId);
  const emails = new Set(state.checkIns.filter(entry => entry.eventId === eventId).map(entry => entry.email));
  return {
    eventId: event.id,
    title: event.title,
    checkedIn: emails.size,
    remaining: state.bookings.filter(item => item.eventId === event.id && item.status === 'confirmed')
      .flatMap(item => item.attendees).filter(person => !emails.has(person.email))
      .map(person => person.email).sort(),
  };
}

import { activeBookings } from '../booking/inventory.mjs';
import { getEvent } from '../catalog/events.mjs';
import { compareText, sortBy } from '../lib/collections.mjs';
import { csvRows } from '../lib/csv.mjs';

export function manifest(state, eventId) {
  const event = getEvent(state, eventId);
  const arrived = new Set(state.checkIns.filter(entry => entry.eventId === eventId).map(entry => entry.email));
  const rows = activeBookings(state, event.id).flatMap(booking =>
    booking.attendees.map(person => ({
      eventId: event.id,
      bookingId: booking.id,
      name: person.name,
      email: person.email,
      accessibility: person.accessibility,
      checkedIn: arrived.has(person.email),
    })),
  );
  return sortBy(rows, (a, b) => compareText(a.name, b.name), (a, b) => compareText(a.email, b.email));
}

export function manifestCsv(rows) {
  return csvRows([
    ['event_id', 'booking_id', 'name', 'email', 'accessibility', 'checked_in'],
    ...rows.map(row => [
      row.eventId, row.bookingId, row.name, row.email,
      row.accessibility ? 'yes' : 'no', row.checkedIn ? 'yes' : 'no',
    ]),
  ]);
}

export function accessibilityList(state, eventId) {
  return manifest(state, eventId).filter(row => row.accessibility)
    .map(({ name, email }) => ({ name, email }));
}

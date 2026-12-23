import { requireThat } from '../lib/errors.mjs';
import { getEvent } from '../catalog/events.mjs';
import { getRoom } from '../catalog/rooms.mjs';
import { attendeeCounts } from './attendees.mjs';

export function activeBookings(state, eventId) {
  return state.bookings.filter(booking => booking.eventId === eventId && booking.status === 'confirmed');
}

export function availability(state, eventId) {
  const event = getEvent(state, eventId);
  const bookings = activeBookings(state, eventId);
  const counts = attendeeCounts(bookings);
  return {
    eventId,
    capacity: event.capacity,
    occupied: counts.people,
    available: event.closed ? 0 : event.capacity - counts.people,
    accessibility: counts.accessibility,
  };
}

export function checkInventory(state, event, attendees) {
  const room = getRoom(state, event.roomId);
  requireThat(!event.closed, 'event-closed', 'Bookings are closed', { eventId: event.id });
  const { available } = availability(state, event.id);
  requireThat(attendees.length <= available, 'sold-out', 'Not enough seats',
    { requested: attendees.length, available });
  requireThat(room.accessible || !attendees.some(person => person.accessibility),
    'inaccessible-room', 'This room does not meet the accessibility request');
  const seated = new Set(activeBookings(state, event.id)
    .flatMap(booking => booking.attendees.map(person => person.email)));
  for (const person of attendees) {
    requireThat(!seated.has(person.email), 'already-booked', 'Attendee already has a seat',
      { email: person.email });
  }
}

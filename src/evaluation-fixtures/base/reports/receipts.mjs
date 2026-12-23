import { getEvent } from '../catalog/events.mjs';
import { dollars } from '../lib/money.mjs';
import { getBooking } from '../booking/reservations.mjs';
import { getRoom } from '../catalog/rooms.mjs';

export function receipt(state, id) {
  const booking = getBooking(state, id);
  const event = getEvent(state, booking.eventId);
  const room = getRoom(state, event.roomId);
  return {
    id,
    eventId: event.id,
    eventTitle: event.title,
    startsAt: event.start,
    venue: room.building + ' / ' + room.name,
    status: booking.status,
    attendees: booking.attendees.map(person => person.name),
    subtotalCents: booking.subtotalCents,
    discountCents: booking.discountCents,
    feeCents: booking.feeCents,
    taxCents: booking.taxCents,
    totalCents: booking.totalCents,
  };
}

export function receiptText(document) {
  const lines = [
    'Booking ' + document.id + ' (' + document.status + ')',
    document.eventTitle + ' at ' + document.venue,
    document.startsAt,
    'Attendees: ' + document.attendees.join(', '),
    'Subtotal: ' + dollars(document.subtotalCents),
  ];
  if (document.discountCents) lines.push('Discount: -' + dollars(document.discountCents));
  return lines.concat(
    'Fee: ' + dollars(document.feeCents),
    'Tax: ' + dollars(document.taxCents),
    'Total: ' + dollars(document.totalCents),
  ).join('\n') + '\n';
}

import { requireThat } from '../lib/errors.mjs';
import { quote } from '../booking/pricing.mjs';
import { bookingSummary, bookingsFor, reserve } from '../booking/reservations.mjs';
import { cancel, refundEstimate } from '../booking/cancellations.mjs';
import { checkIn } from '../booking/check-in.mjs';
import { receipt, receiptText } from '../reports/receipts.mjs';
import { attendeeFlags, getFlag } from './arguments.mjs';

export const bookingCommands = new Set(['quote', 'reserve', 'cancel', 'refund', 'check-in', 'receipt', 'bookings']);

export function bookingCommand(state, command, flags, now) {
  const eventId = getFlag(flags, 'event');
  const id = getFlag(flags, 'booking');
  const email = getFlag(flags, 'email');
  const input = {
    eventId,
    attendees: attendeeFlags(flags),
    coupon: getFlag(flags, 'coupon'),
  };
  switch (command) {
    case 'quote':
      return { data: quote(state, input, now) };
    case 'reserve':
      return { data: bookingSummary(reserve(state, input, now)), dirty: true };
    case 'refund':
      return { data: refundEstimate(state, id, now) };
    case 'cancel':
      return { data: cancel(state, id, now), dirty: true };
    case 'check-in':
      return { data: checkIn(state, { bookingId: id, email }, now), dirty: true };
    case 'receipt': {
      const data = receipt(state, id);
      return { data, text: receiptText(data) };
    }
    case 'bookings':
      return { data: bookingsFor(state, { eventId, email }).map(bookingSummary) };
    default:
      requireThat(false, 'unknown-command', 'Unknown booking command', { command });
  }
}

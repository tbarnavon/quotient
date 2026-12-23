import { getEvent } from '../catalog/events.mjs';
import { requireThat } from '../lib/errors.mjs';
import { percentage } from '../lib/money.mjs';
import { HOUR, instant, utc } from '../lib/time.mjs';
import { appendEntry } from './ledger.mjs';
import { getBooking } from './reservations.mjs';

export function refundEstimate(state, id, now) {
  const booking = getBooking(state, id);
  const event = getEvent(state, booking.eventId);
  const remaining = instant(event.start) - instant(now);
  requireThat(remaining > 0, 'event-started', 'Bookings cannot be cancelled after the event starts');
  const full = remaining >= state.settings.refundHours * HOUR;
  const amountCents = full ? booking.totalCents : percentage(booking.totalCents, state.settings.lateRefundBasisPoints);
  return { id, eventId: event.id, full, amountCents };
}

export function cancel(state, id, now) {
  const booking = getBooking(state, id);
  requireThat(booking.status === 'confirmed', 'already-cancelled', 'Booking has already been cancelled');
  const estimate = refundEstimate(state, id, now);
  appendEntry(state, booking, 'refund', estimate.amountCents, now);
  booking.status = 'cancelled';
  booking.cancelledAt = utc(instant(now));
  return { ...estimate, status: booking.status, cancelledAt: booking.cancelledAt };
}

export function cancellationsBetween(state, start, end) {
  const lower = instant(start);
  const upper = instant(end);
  return state.bookings.filter(booking => {
    if (booking.status !== 'cancelled') return false;
    const time = instant(booking.cancelledAt);
    return lower <= time && time < upper;
  });
}

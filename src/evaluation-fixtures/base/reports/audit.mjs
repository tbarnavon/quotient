import { indexBy } from '../lib/collections.mjs';
import { ledgerTotals } from '../booking/ledger.mjs';

export function audit(state) {
  const findings = [];
  const bookings = indexBy(state.bookings, booking => booking.id);
  const events = indexBy(state.events, event => event.id);
  for (const booking of state.bookings) {
    if (!events.has(booking.eventId)) {
      findings.push({ kind: 'missing-event', bookingId: booking.id, eventId: booking.eventId });
    }
    const entries = state.ledger.filter(entry => entry.bookingId === booking.id);
    const charges = entries.filter(entry => entry.kind === 'charge');
    if (charges.length !== 1 || ledgerTotals(entries).chargedCents !== booking.totalCents) {
      findings.push({ kind: 'charge-mismatch', bookingId: booking.id });
    }
    const refunds = entries.filter(entry => entry.kind === 'refund');
    const expectedRefunds = booking.status === 'cancelled' ? 1 : 0;
    if (refunds.length !== expectedRefunds) {
      findings.push({ kind: 'refund-mismatch', bookingId: booking.id });
    }
  }
  for (const entry of state.ledger) {
    if (!bookings.has(entry.bookingId)) {
      findings.push({ kind: 'orphan-entry', bookingId: entry.bookingId, eventId: entry.eventId });
    }
  }
  for (const entry of state.checkIns) {
    const booking = bookings.get(entry.bookingId);
    if (!booking?.attendees.some(person => person.email === entry.email)) {
      findings.push({ kind: 'orphan-check-in', bookingId: entry.bookingId, email: entry.email });
    }
  }
  return findings;
}

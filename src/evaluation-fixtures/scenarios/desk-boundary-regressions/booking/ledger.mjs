import { requireThat } from '../lib/errors.mjs';
import { instant, utc } from '../lib/time.mjs';
import { cents, sumCents } from '../lib/money.mjs';

export function appendEntry(state, booking, kind, amount, now) {
  requireThat(kind === 'charge' || kind === 'refund', 'invalid-entry', 'Unknown ledger entry type');
  const entries = state.ledger.filter(entry => entry.bookingId === booking.id);
  requireThat(!entries.some(entry => entry.kind === kind), 'duplicate-entry',
    'This entry already exists for the booking');
  if (kind === 'refund') {
    const charge = entries.find(entry => entry.kind === 'charge');
    requireThat(charge && amount <= charge.amountCents,
      'invalid-refund', 'Refund cannot exceed original charge');
  }
  const entry = {
    bookingId: booking.id,
    eventId: booking.eventId,
    kind,
    amountCents: cents(amount),
    timestamp: utc(instant(now)),
  };
  state.ledger.push(entry);
  return entry;
}

export function ledgerFor(state, { eventId, from, to } = {}) {
  const lower = from === undefined ? -Infinity : instant(from);
  const upper = to === undefined ? Infinity : instant(to);
  return state.ledger.filter(entry => {
    const time = instant(entry.timestamp);
    return (!eventId || entry.eventId === eventId) && lower <= time && time <= upper;
  });
}

export function ledgerTotals(entries) {
  const chargedCents = sumCents(entries.filter(entry => entry.kind === 'charge').map(entry => entry.amountCents));
  const refundedCents = sumCents(entries.filter(entry => entry.kind === 'refund').map(entry => entry.amountCents));
  return { chargedCents, refundedCents, netCents: chargedCents - refundedCents };
}

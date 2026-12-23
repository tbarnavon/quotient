import { getEvent } from '../catalog/events.mjs';
import { requireThat } from '../lib/errors.mjs';
import { percentage, subtotal, sumCents } from '../lib/money.mjs';
import { instant } from '../lib/time.mjs';
import { normalizeAttendees } from './attendees.mjs';
import { couponDiscount } from './discounts.mjs';
import { checkInventory } from './inventory.mjs';

export function priceBreakdown(state, event, attendees, coupon, now) {
  const lines = [{ label: 'Seat', unitCents: event.priceCents, quantity: attendees.length }];
  const subtotalCents = subtotal(lines);
  const discount = couponDiscount(state, event, coupon, subtotalCents, now);
  const taxable = subtotalCents - discount.discountCents;
  const feeCents = taxable === 0 ? 0 : state.settings.bookingFeeCents;
  const taxCents = percentage(taxable, state.settings.taxBasisPoints);
  return {
    lines,
    subtotalCents,
    ...discount,
    feeCents,
    taxCents,
    totalCents: sumCents([taxable, feeCents, taxCents]),
  };
}

export function quote(state, input, now) {
  const event = getEvent(state, input.eventId);
  requireThat(instant(now) < instant(event.start), 'event-started', 'Event has already started');
  const attendees = normalizeAttendees(input.attendees);
  checkInventory(state, event, attendees);
  return {
    eventId: event.id,
    attendees,
    ...priceBreakdown(state, event, attendees, input.coupon, now),
  };
}

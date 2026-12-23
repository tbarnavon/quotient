import { identifier, requireThat, wholeNumber } from '../lib/errors.mjs';
import { percentage } from '../lib/money.mjs';
import { instant } from '../lib/time.mjs';

export function makeCoupon(input) {
  const rate = wholeNumber(input.basisPoints, 'coupon rate', 1);
  requireThat(rate <= 10000, 'invalid-rate', 'Coupon cannot exceed 100%');
  instant(input.expiresAt);
  return {
    code: identifier(input.code, 'coupon code'),
    basisPoints: rate,
    expiresAt: input.expiresAt,
    maxUses: wholeNumber(input.maxUses, 'coupon uses', 1),
    tag: input.tag === undefined ? null : identifier(input.tag, 'coupon tag'),
  };
}

export function couponUses(state, code) {
  return state.bookings.filter(booking => booking.coupon === code && booking.status === 'confirmed').length;
}

export function couponDiscount(state, event, code, subtotalCents, now) {
  if (code === undefined || code === null) return { coupon: null, discountCents: 0 };
  const coupon = state.coupons.find(candidate => candidate.code === code);
  requireThat(coupon, 'unknown-coupon', 'Coupon does not exist', { code });
  requireThat(instant(now) <= instant(coupon.expiresAt), 'expired-coupon', 'Coupon has expired', { code });
  requireThat(!coupon.tag || event.tags.includes(coupon.tag),
    'ineligible-coupon', 'Coupon does not apply to this event', { code });
  requireThat(couponUses(state, code) < coupon.maxUses, 'spent-coupon', 'Coupon has no remaining uses', { code });
  return { coupon: code, discountCents: percentage(subtotalCents, coupon.basisPoints) };
}

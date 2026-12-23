import { wholeNumber, requireThat } from '../lib/errors.mjs';
import { cents } from '../lib/money.mjs';

export const defaults = Object.freeze({
  bookingFeeCents: 150,
  taxBasisPoints: 800,
  refundHours: 24,
  lateRefundBasisPoints: 5000,
  checkInMinutes: 45,
});

function rate(value, field) {
  wholeNumber(value, field);
  requireThat(value <= 10000, 'invalid-settings', field + ' cannot exceed 10000');
  return value;
}

export function settings(input = {}) {
  for (const key of Object.keys(input)) {
    requireThat(Object.hasOwn(defaults, key), 'invalid-settings', 'Unknown setting', { key });
  }
  const merged = { ...defaults, ...input };
  return {
    bookingFeeCents: cents(merged.bookingFeeCents),
    taxBasisPoints: rate(merged.taxBasisPoints, 'taxBasisPoints'),
    refundHours: wholeNumber(merged.refundHours, 'refundHours'),
    lateRefundBasisPoints: rate(merged.lateRefundBasisPoints, 'lateRefundBasisPoints'),
    checkInMinutes: wholeNumber(merged.checkInMinutes, 'checkInMinutes'),
  };
}

export function updateSettings(state, patch) {
  const next = settings({ ...state.settings, ...patch });
  state.settings = next;
  return { ...next };
}

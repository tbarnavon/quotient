import { requireThat, wholeNumber } from './errors.mjs';

export function cents(value) {
  return wholeNumber(value, 'cents');
}

export function sumCents(values) {
  let total = 0;
  for (const value of values) {
    total = cents(total + cents(value));
  }
  return total;
}

export function percentage(amount, basisPoints) {
  cents(amount);
  wholeNumber(basisPoints, 'basis points');
  requireThat(basisPoints <= 10000, 'invalid-rate', 'Rate cannot exceed 100%');
  const numerator = BigInt(amount) * BigInt(basisPoints) + 5000n;
  return Number(numerator / 10000n);
}

export function dollars(amount) {
  cents(amount);
  const decimal = String(amount % 100).padStart(2, '0');
  return '$' + Math.floor(amount / 100) + '.' + decimal;
}

export function parseDollars(text) {
  const parts = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text);
  requireThat(parts, 'invalid-money', 'Expected a dollar amount', { text });
  const [, whole, decimal = ''] = parts;
  return cents(Number(whole) * 100 + Number(decimal.padEnd(2, '0')));
}

export function subtotal(lines) {
  return sumCents(lines.map(line => cents(line.unitCents * line.quantity)));
}

import { requireThat } from './errors.mjs';

export const MINUTE = 60000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function instant(text) {
  const value = typeof text === 'string' && /Z$/.test(text) ? Date.parse(text) : NaN;
  requireThat(Number.isFinite(value), 'invalid-time', 'Expected a UTC timestamp', { text });
  return value;
}

export function utc(milliseconds) {
  return new Date(milliseconds).toISOString();
}

export function dayOf(text) {
  return utc(instant(text)).slice(0, 10);
}

export function dayStart(day) {
  requireThat(/^\d{4}-\d{2}-\d{2}$/.test(day), 'invalid-time', 'Expected YYYY-MM-DD', { day });
  const start = instant(day + 'T00:00:00Z');
  requireThat(dayOf(utc(start)) === day, 'invalid-time', 'Unknown day', { day });
  return start;
}

export function overlaps(start, end, otherStart, otherEnd) {
  return instant(start) < instant(otherEnd) && instant(otherStart) < instant(end);
}

export function minutesBetween(start, end) {
  return (instant(end) - instant(start)) / MINUTE;
}

export function compareInstants(a, b) {
  return instant(a) - instant(b);
}

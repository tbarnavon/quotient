import { compareText, groupBy, sortBy } from '../lib/collections.mjs';
import { compareInstants, DAY, dayStart, instant, minutesBetween, utc } from '../lib/time.mjs';
import { getRoom } from './rooms.mjs';

export function schedule(state, { day, tag, building, includeClosed = false } = {}) {
  const start = day === undefined ? -Infinity : dayStart(day);
  const end = start + DAY;
  const events = state.events.filter(event => {
    const time = instant(event.start);
    return (day === undefined || (start <= time && time < end)) &&
      (includeClosed || !event.closed) &&
      (!tag || event.tags.includes(tag)) &&
      (!building || getRoom(state, event.roomId).building === building);
  });
  return sortBy(events,
    (a, b) => compareInstants(a.start, b.start),
    (a, b) => compareText(a.id, b.id),
  ).map(event => ({
    eventId: event.id,
    title: event.title,
    room: getRoom(state, event.roomId).name,
    start: event.start,
    durationMinutes: minutesBetween(event.start, event.end),
    closed: event.closed,
  }));
}

export function scheduleByRoom(state, options) {
  return Array.from(groupBy(schedule(state, options), row => row.room),
    ([room, events]) => ({ room, events }));
}

export function openSlots(state, roomId, day) {
  getRoom(state, roomId);
  const start = dayStart(day);
  const end = start + DAY;
  const intervals = state.events
    .filter(event => event.roomId === roomId && instant(event.end) > start && instant(event.start) < end)
    .map(event => [Math.max(instant(event.start), start), Math.min(instant(event.end), end)])
    .sort(([a], [b]) => a - b);
  const gaps = [];
  let cursor = start;
  for (const [from, to] of intervals) {
    if (cursor < from) gaps.push({ from: utc(cursor), to: utc(from) });
    cursor = Math.max(cursor, to);
  }
  if (cursor < end) gaps.push({ from: utc(cursor), to: utc(end) });
  return gaps;
}

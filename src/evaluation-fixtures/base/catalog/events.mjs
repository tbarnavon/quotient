import { identifier, requiredText, requireThat, wholeNumber } from '../lib/errors.mjs';
import { instant, overlaps, utc } from '../lib/time.mjs';
import { cents } from '../lib/money.mjs';
import { unique } from '../lib/collections.mjs';
import { getRoom } from './rooms.mjs';

export function makeEvent(input, room) {
  const start = instant(input.start);
  const end = instant(input.end);
  requireThat(end > start, 'invalid-slot', 'End must be after start');
  const capacity = wholeNumber(input.capacity ?? room.capacity, 'event capacity', 1);
  requireThat(capacity <= room.capacity, 'room-capacity', 'Event exceeds room capacity');
  return {
    id: identifier(input.id, 'event ID'),
    roomId: room.id,
    title: requiredText(input.title, 'event title'),
    start: utc(start),
    end: utc(end),
    capacity,
    priceCents: cents(input.priceCents),
    tags: unique((input.tags ?? []).map(tag => identifier(tag, 'tag'))),
    closed: false,
  };
}

export function getEvent(state, eventId) {
  const event = state.events.find(candidate => candidate.id === eventId);
  requireThat(event, 'unknown-event', 'Event does not exist', { eventId });
  return event;
}

export function addEvent(state, input) {
  const room = getRoom(state, input.roomId);
  const event = makeEvent(input, room);
  requireThat(!state.events.some(candidate => candidate.id === event.id),
    'duplicate-event', 'Event already exists', { eventId: event.id });
  const conflict = state.events.find(candidate => candidate.roomId === room.id &&
    overlaps(event.start, event.end, candidate.start, candidate.end));
  requireThat(!conflict, 'room-conflict', 'Room is occupied during the requested slot',
    { roomId: room.id, conflict: conflict?.id });
  state.events.push(event);
  return event;
}

export function closeEvent(state, eventId) {
  const event = getEvent(state, eventId);
  event.closed = true;
  return event;
}

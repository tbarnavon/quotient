import { identifier, requiredText, requireThat, wholeNumber } from '../lib/errors.mjs';

export function makeRoom(input) {
  return {
    id: identifier(input.id, 'room ID'),
    name: requiredText(input.name, 'room name'),
    capacity: wholeNumber(input.capacity, 'room capacity', 1),
    accessible: Boolean(input.accessible),
    building: requiredText(input.building, 'building'),
  };
}

export function getRoom(state, roomId) {
  const room = state.rooms.find(candidate => candidate.id === roomId);
  requireThat(room, 'unknown-room', 'Room does not exist', { roomId });
  return room;
}

export function addRoom(state, input) {
  const room = makeRoom(input);
  requireThat(!state.rooms.some(candidate => candidate.id === room.id),
    'duplicate-room', 'Room already exists', { roomId: room.id });
  state.rooms.push(room);
  return room;
}

export function availableRooms(state, { capacity = 1, accessible = false, building } = {}) {
  return state.rooms.filter(room =>
    room.capacity >= capacity &&
    (!accessible || room.accessible) &&
    (!building || room.building === building),
  ).sort((a, b) => a.capacity - b.capacity || a.id.localeCompare(b.id));
}

import { availability } from '../booking/inventory.mjs';
import { getEvent } from '../catalog/events.mjs';
import { schedule } from '../catalog/schedule.mjs';
import { getRoom } from '../catalog/rooms.mjs';
import { compareText, groupBy } from '../lib/collections.mjs';

export function occupancy(state, criteria) {
  return schedule(state, criteria).map(({ eventId, title }) => {
    const counts = availability(state, eventId);
    return {
      ...counts,
      title,
      fillPercent: Math.round(counts.occupied * 100 / counts.capacity),
    };
  });
}

export function buildingOccupancy(state, options) {
  const rows = occupancy(state, options);
  const building = row => getRoom(state, getEvent(state, row.eventId).roomId).building;
  return Array.from(groupBy(rows, building), ([name, group]) => {
    let occupied = 0;
    let capacity = 0;
    for (const row of group) {
      occupied += row.occupied;
      capacity += row.capacity;
    }
    return {
      building: name,
      events: group.length,
      occupied,
      capacity,
      fillPercent: Math.round(occupied * 100 / capacity),
    };
  }).sort((a, b) => compareText(a.building, b.building));
}

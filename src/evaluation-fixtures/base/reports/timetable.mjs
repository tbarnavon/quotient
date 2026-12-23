import { compareText, groupBy } from '../lib/collections.mjs';
import { dayOf } from '../lib/time.mjs';
import { getEvent } from '../catalog/events.mjs';
import { getRoom } from '../catalog/rooms.mjs';
import { schedule } from '../catalog/schedule.mjs';

export function timetable(state, criteria) {
  const rows = schedule(state, criteria);
  return Array.from(groupBy(rows, row => dayOf(row.start)), ([day, dayRows]) => {
    const byBuilding = groupBy(dayRows, row => getRoom(state, getEvent(state, row.eventId).roomId).building);
    return {
      day,
      buildings: Array.from(byBuilding, ([name, buildingRows]) => ({
        name,
        sessions: buildingRows.map(row => ({
          eventId: row.eventId,
          room: row.room,
          title: row.title,
          time: row.start.slice(11, 16),
          durationMinutes: row.durationMinutes,
          closed: row.closed,
        })),
      })).sort((a, b) => compareText(a.name, b.name)),
    };
  });
}

export function timetableText(days) {
  if (days.length === 0) return 'No scheduled events.\n';
  const lines = [];
  for (const { day, buildings } of days) {
    if (lines.length > 0) lines.push('');
    lines.push(day + ' (UTC)');
    for (const building of buildings) {
      lines.push(building.name);
      for (const entry of building.sessions) {
        const duration = entry.durationMinutes + ' min';
        const marker = entry.closed ? ' [closed]' : '';
        lines.push('  ' + entry.time + '  ' + entry.title + marker + ' / ' + entry.room + ' (' + duration + ')');
      }
    }
  }
  return lines.join('\n') + '\n';
}

export function timetableSummary(days) {
  return days.map(day => {
    let events = 0;
    let minutes = 0;
    let closed = 0;
    for (const building of day.buildings) {
      for (const slot of building.sessions) {
        events++;
        minutes += slot.durationMinutes;
        if (slot.closed) closed++;
      }
    }
    return { day: day.day, events, minutes, closed };
  });
}

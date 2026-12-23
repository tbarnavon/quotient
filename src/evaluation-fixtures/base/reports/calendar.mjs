import { getEvent } from '../catalog/events.mjs';
import { getRoom } from '../catalog/rooms.mjs';
import { schedule } from '../catalog/schedule.mjs';

function calendarText(text) {
  return text.replaceAll('\\', '\\\\').replaceAll('\n', '\\n')
    .replaceAll(',', '\\,').replaceAll(';', '\\;');
}

function calendarDate(timestamp) {
  return timestamp.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}

function fold(line) {
  let segment = '';
  let result = '';
  for (const point of line) {
    if (Buffer.byteLength(segment + point) > 75) {
      result += segment + '\r\n';
      segment = ' ';
    }
    segment += point;
  }
  return result + segment;
}

export function calendar(state, criteria) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Workshop Desk//Schedule//EN'];
  for (const row of schedule(state, criteria)) {
    const event = getEvent(state, row.eventId);
    const room = getRoom(state, event.roomId);
    lines.push('BEGIN:VEVENT',
      'UID:' + event.id + '@workshop-desk.local',
      'DTSTAMP:' + calendarDate(event.start),
      'DTSTART:' + calendarDate(event.start),
      'DTEND:' + calendarDate(event.end),
      'SUMMARY:' + calendarText(event.title),
      'LOCATION:' + calendarText(room.building + ' / ' + room.name),
      'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

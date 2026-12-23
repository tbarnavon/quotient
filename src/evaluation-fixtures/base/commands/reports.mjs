import { requireThat } from '../lib/errors.mjs';
import { availability } from '../booking/inventory.mjs';
import { checkInStatus } from '../booking/check-in.mjs';
import { schedule } from '../catalog/schedule.mjs';
import { audit } from '../reports/audit.mjs';
import { calendar } from '../reports/calendar.mjs';
import { manifest, manifestCsv } from '../reports/manifest.mjs';
import { occupancy } from '../reports/occupancy.mjs';
import { revenueByEvent, revenueCsv } from '../reports/revenue.mjs';
import { timetable, timetableText } from '../reports/timetable.mjs';
import { getFlag } from './arguments.mjs';

export const reportCommands = new Set([
  'schedule', 'calendar', 'availability', 'manifest', 'occupancy', 'arrivals', 'revenue', 'audit',
]);

export function reportCommand(state, command, flags) {
  const eventId = getFlag(flags, 'event');
  const day = getFlag(flags, 'day');
  const tag = getFlag(flags, 'tag');
  switch (command) {
    case 'schedule':
      return {
        data: schedule(state, { day, tag }),
        text: timetableText(timetable(state, { day, tag })),
      };
    case 'calendar':
      return { text: calendar(state, { day, tag }) };
    case 'availability':
      return { data: availability(state, eventId) };
    case 'arrivals':
      return { data: checkInStatus(state, eventId) };
    case 'manifest': {
      const data = manifest(state, eventId);
      return { data, csv: manifestCsv(data) };
    }
    case 'occupancy':
      return { data: occupancy(state, { day, tag }) };
    case 'revenue': {
      const data = revenueByEvent(state, { eventId });
      return { data, csv: revenueCsv(data) };
    }
    case 'audit':
      return { data: audit(state) };
    default:
      requireThat(false, 'unknown-command', 'Unknown report command', { command });
  }
}

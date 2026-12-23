import { csvRows, parseCsv } from '../lib/csv.mjs';
import { requireThat } from '../lib/errors.mjs';
import { dollars, parseDollars } from '../lib/money.mjs';
import { addEvent } from './events.mjs';
import { addRoom } from './rooms.mjs';

const roomColumns = ['id', 'name', 'building', 'capacity', 'accessible'];
const eventColumns = ['id', 'room', 'title', 'start', 'end', 'capacity', 'price', 'tags'];

function readTable(text, required) {
  const [header, ...rows] = parseCsv(text);
  requireThat(header, 'catalog-header', 'Missing catalog header');
  const columns = header.map(name => name.trim());
  requireThat(new Set(columns).size === columns.length, 'catalog-header', 'Duplicate catalog column');
  const unknown = columns.find(name => !required.includes(name));
  const missing = required.find(name => !columns.includes(name));
  requireThat(!unknown && !missing && columns.length === required.length,
    'catalog-header', 'Incorrect catalog columns', { unknown, missing });
  return rows.flatMap((row, index) => {
    if (row.every(cell => cell.trim() === '')) return [];
    requireThat(row.length === columns.length, 'catalog-row', 'Incorrect column count', { line: index + 2 });
    return [{
      line: index + 2,
      record: Object.fromEntries(columns.map((name, position) => [name, row[position].trim()])),
    }];
  });
}

function readCapacity(text, optional) {
  if (!text && optional) return undefined;
  requireThat(/^\d+$/.test(text), 'catalog-capacity', 'Expected a whole seat capacity');
  const value = Number(text);
  requireThat(Number.isSafeInteger(value) && value > 0, 'catalog-capacity', 'Capacity must be positive');
  return value;
}

function readAccessibility(text) {
  requireThat(text === 'yes' || text === 'no', 'catalog-accessibility', 'Expected yes or no');
  return text === 'yes';
}

function importRows(rows, apply) {
  for (const { line, record } of rows) {
    try {
      apply(record);
    } catch (error) {
      if (error.details) error.details.line = line;
      throw error;
    }
  }
}

export function importCatalog(state, { rooms, events }) {
  const draft = { ...state, rooms: [...state.rooms], events: [...state.events] };
  const roomsTable = rooms === undefined ? [] : readTable(rooms, roomColumns);
  const eventTable = events === undefined ? [] : readTable(events, eventColumns);
  importRows(roomsTable, row => addRoom(draft, {
    id: row.id,
    name: row.name,
    building: row.building,
    capacity: readCapacity(row.capacity, false),
    accessible: readAccessibility(row.accessible),
  }));
  importRows(eventTable, row => addEvent(draft, {
    id: row.id,
    roomId: row.room,
    title: row.title,
    start: row.start,
    end: row.end,
    capacity: readCapacity(row.capacity, true),
    priceCents: parseDollars(row.price),
    tags: row.tags ? row.tags.split('|').map(tag => tag.trim()) : [],
  }));
  state.rooms = draft.rooms;
  state.events = draft.events;
  return { rooms: roomsTable.length, events: eventTable.length };
}

export function exportCatalog(state) {
  const rooms = state.rooms.map(room => [
    room.id,
    room.name,
    room.building,
    room.capacity,
    room.accessible ? 'yes' : 'no',
  ]);
  const events = state.events.map(event => [
    event.id,
    event.roomId,
    event.title,
    event.start,
    event.end,
    event.capacity,
    dollars(event.priceCents).slice(1),
    event.tags.join('|'),
  ]);
  return {
    rooms: csvRows([roomColumns, ...rooms]),
    events: csvRows([eventColumns, ...events]),
  };
}

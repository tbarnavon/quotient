import { addRoom } from '../catalog/rooms.mjs';
import { addEvent } from '../catalog/events.mjs';
import { makeCoupon } from '../booking/discounts.mjs';
import { emptyState } from './database.mjs';

export const BEFORE = '2030-05-01T10:00:00Z';
export const DAY_ONE = '2030-05-04';
export const OPENING = DAY_ONE + 'T09:00:00Z';

export function demoState(overrides) {
  const state = emptyState(overrides);
  addRoom(state, {
    id: 'maple', name: 'Maple Hall', building: 'North', capacity: 40, accessible: true,
  });
  addRoom(state, {
    id: 'fern', name: 'Fern Studio', building: 'South', capacity: 6, accessible: false,
  });
  addEvent(state, {
    id: 'opening', roomId: 'maple', title: 'Opening, Keynote',
    start: OPENING, end: DAY_ONE + 'T10:15:00Z',
    priceCents: 1250, capacity: 32, tags: ['talk', 'featured'],
  });
  addEvent(state, {
    id: 'bookbind', roomId: 'fern', title: 'Bookbinding',
    start: DAY_ONE + 'T10:00:00Z', end: DAY_ONE + 'T12:00:00Z',
    priceCents: 2500, capacity: 5, tags: ['workshop'],
  });
  addEvent(state, {
    id: 'closing', roomId: 'maple', title: 'Closing Remarks',
    start: DAY_ONE + 'T16:00:00Z', end: DAY_ONE + 'T16:30:00Z',
    priceCents: 0, tags: ['talk'],
  });
  state.coupons.push(makeCoupon({
    code: 'early', basisPoints: 2000, maxUses: 2,
    expiresAt: '2030-05-03T00:00:00Z', tag: 'talk',
  }));
  return state;
}

export function sampleAttendee(name = 'Lee', email = 'lee@example.test') {
  return { name, email };
}

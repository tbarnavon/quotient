import { ledgerFor, ledgerTotals } from '../booking/ledger.mjs';
import { compareText, groupBy } from '../lib/collections.mjs';
import { getEvent } from '../catalog/events.mjs';
import { dayOf } from '../lib/time.mjs';
import { csvRows } from '../lib/csv.mjs';

export function revenueByEvent(state, criteria) {
  const entries = ledgerFor(state, criteria);
  return Array.from(groupBy(entries, entry => entry.eventId), ([eventId, group]) => ({
    eventId,
    title: getEvent(state, eventId).title,
    transactions: group.length,
    ...ledgerTotals(group),
  })).sort((a, b) => compareText(a.eventId, b.eventId));
}

export function dailyRevenue(state, criteria) {
  const entries = ledgerFor(state, criteria);
  return Array.from(groupBy(entries, entry => dayOf(entry.timestamp)), ([day, group]) => ({
    day,
    transactions: group.length,
    ...ledgerTotals(group),
  })).sort((a, b) => compareText(a.day, b.day));
}

export function revenueCsv(report) {
  return csvRows([
    ['event_id', 'title', 'transactions', 'charged_cents', 'refunded_cents', 'net_cents'],
    ...report.map(row => [
      row.eventId, row.title, row.transactions, row.chargedCents, row.refundedCents, row.netCents,
    ]),
  ]);
}

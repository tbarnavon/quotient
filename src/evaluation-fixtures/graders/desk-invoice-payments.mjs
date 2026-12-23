import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cancel } from './booking/cancellations.mjs';
import { ledgerFor } from './booking/ledger.mjs';
import { quote } from './booking/pricing.mjs';
import { bookingSummary, bookingsFor, reserve } from './booking/reservations.mjs';
import { receipt, receiptText } from './reports/receipts.mjs';
import { revenueByEvent } from './reports/revenue.mjs';
import { run } from './desk.mjs';
import { BEFORE, demoState, sampleAttendee } from './state/seed.mjs';

const state = demoState({ bookingFeeCents: 325, taxBasisPoints: 450 });
const attendees = ['Ash', 'Ira', 'Jo', 'Kris'].map(name => sampleAttendee(name, name + '@example.test'));
const input = { eventId: 'opening', attendees, payment: 'invoice' };
const invoice = quote(state, input, BEFORE);
assert.deepEqual({
  subtotal: invoice.subtotalCents, fee: invoice.feeCents, tax: invoice.taxCents, total: invoice.totalCents,
  coupon: invoice.coupon, discount: invoice.discountCents, payment: invoice.payment, lines: invoice.lines,
}, {
  subtotal: 5000, fee: 0, tax: 225, total: 5225, coupon: null, discount: 0, payment: 'invoice',
  lines: [{ label: 'Seat', unitCents: 1250, quantity: 4 }],
});
assert.throws(() => reserve(state, { ...input, payment: 'wire' }, BEFORE), { code: 'invalid-payment' });
assert.throws(() => reserve(state, { ...input, attendees: attendees.slice(0, 2) }, BEFORE), { code: 'invoice-ineligible' });
assert.throws(() => reserve(state, { ...input, eventId: 'closing' }, BEFORE), { code: 'invoice-ineligible' });
assert.throws(() => reserve(state, { ...input, coupon: 'early' }, BEFORE), { code: 'invoice-coupon' });
assert.throws(() => reserve(state, input, '2030-05-04T09:00:00Z'), { code: 'event-started' });
assert.equal(state.bookings.length, 0);
assert.equal(state.ledger.length, 0);

const booking = reserve(state, input, BEFORE);
assert.equal(booking.id, 'B1');
assert.equal(booking.payment, 'invoice');
assert.equal(bookingSummary(booking).payment, 'invoice');
assert.equal(receipt(state, booking.id).payment, 'invoice');
assert.match(receiptText(receipt(state, booking.id)), /^Payment: invoice$/m);
assert.throws(() => reserve(state, input, BEFORE), { code: 'already-booked' });

const regular = { eventId: 'opening', attendees: [sampleAttendee()], coupon: 'early' };
const cardQuote = quote(state, regular, BEFORE);
assert.deepEqual(quote(state, { ...regular, payment: 'card' }, BEFORE), cardQuote);
assert.equal(cardQuote.totalCents, 1370);
assert.equal(Object.hasOwn(cardQuote, 'payment'), false);
const card = reserve(state, regular, BEFORE);
assert.equal(Object.hasOwn(bookingSummary(card), 'payment'), false);
assert.equal(Object.hasOwn(receipt(state, card.id), 'payment'), false);
assert.doesNotMatch(receiptText(receipt(state, card.id)), /^Payment:/m);

const refund = cancel(state, booking.id, '2030-05-04T07:30:00Z');
assert.equal(refund.amountCents, 2613);
const invoiceRows = ledgerFor(state, { eventId: 'opening', payment: 'invoice' });
assert.deepEqual(invoiceRows.map(({ kind, payment, amountCents }) => [kind, payment, amountCents]), [
  ['charge', 'invoice', 5225], ['refund', 'invoice', 2613],
]);
const cardRows = ledgerFor(state, { payment: 'card' });
assert.equal(cardRows.length, 1);
assert.equal(cardRows[0].bookingId, card.id);
assert.equal(Object.hasOwn(cardRows[0], 'payment'), false);
assert.deepEqual(bookingsFor(state, { eventId: 'opening', payment: 'invoice', status: 'cancelled' }).map(row => row.id), [booking.id]);
assert.deepEqual(bookingsFor(state, { payment: 'card', email: 'lee@example.test' }).map(row => row.id), [card.id]);
assert.deepEqual(bookingsFor(state, { payment: 'invoice', eventId: 'bookbind' }), []);
assert.deepEqual(ledgerFor(state, { payment: 'invoice', from: '2030-05-02T00:00:00Z' }), invoiceRows.slice(1));
assert.equal(revenueByEvent(state, { payment: 'invoice' })[0].netCents, 2612);
assert.equal(revenueByEvent(state)[0].netCents, 3982);
for (const select of [bookingsFor, ledgerFor, revenueByEvent]) {
  assert.throws(() => select(state, { payment: 'wire' }), { code: 'invalid-payment' });
}

const directory = await mkdtemp(join(tmpdir(), 'desk-invoice-'));
try {
  const options = ['--state', join(directory, 'desk.json'), '--now', BEFORE];
  async function command(name, ...args) {
    const result = await run([name, ...options, ...args]);
    assert.equal(result.status, 0, result.output);
    return result.output;
  }
  await command('seed');
  assert.match(await command('help'), /--payment/);
  const group = attendees.slice(0, 3).flatMap(person => ['--attendee', person.name + ':' + person.email]);
  assert.equal(JSON.parse(await command('quote', '--event', 'opening', '--payment', 'invoice', ...group)).feeCents, 0);
  assert.equal(JSON.parse(await command('reserve', '--event', 'opening', '--payment', 'invoice', ...group)).payment, 'invoice');
  await command('reserve', '--event', 'opening', '--attendee', 'Lee:lee@example.test');
  assert.equal(JSON.parse(await command('receipt', '--booking', 'B1')).payment, 'invoice');
  assert.deepEqual(JSON.parse(await command('bookings', '--payment', 'card')).map(row => row.id), ['B2']);
  const csv = await command('revenue', '--format', 'csv', '--payment', 'invoice');
  assert.equal(csv, 'event_id,title,transactions,charged_cents,refunded_cents,net_cents\nopening,"Opening, Keynote",1,4050,0,4050\n');
} finally {
  await rm(directory, { recursive: true, force: true });
}

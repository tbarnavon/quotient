type Files = Readonly<Record<string, string>>;

function change(source: string, before: string, after: string) {
  const offset = source.indexOf(before);
  if (offset < 0 || source.indexOf(before, offset + before.length) !== -1) {
    throw new Error('Expected one occurrence of ' + before);
  }
  return source.replace(before, () => after);
}

export function boundaryReference(files: Files) {
  const fixes = [
    ['booking/attendees.mjs', '.toUpperCase()', '.toLowerCase()'],
    ['booking/inventory.mjs', 'attendees.length < available', 'attendees.length <= available'],
    ['booking/discounts.mjs', 'instant(now) <= instant(coupon.expiresAt)', 'instant(now) < instant(coupon.expiresAt)'],
    ['booking/cancellations.mjs', 'remaining > state.settings.refundHours', 'remaining >= state.settings.refundHours'],
    ['booking/check-in.mjs', 'time > opens', 'time >= opens'],
    ['booking/ledger.mjs', 'time <= upper', 'time < upper'],
  ];
  return Object.fromEntries(fixes.map(([file, before, after]) => [file, change(files[file], before, after)]));
}

export function invoiceReference(files: Files) {
  const result: Record<string, string> = {};
  function edit(file: string, before: string, after: string) {
    result[file] = change(result[file] ?? files[file], before, after);
  }
  result['booking/payment.mjs'] = `import { requireThat } from '../lib/errors.mjs';

export function paymentMethod(value = 'card') {
  requireThat(value === 'card' || value === 'invoice', 'invalid-payment', 'Expected card or invoice');
  return value;
}

export function matchesPayment(record, filter) {
  return filter === undefined || (record.payment ?? 'card') === filter;
}
`;
  edit('booking/pricing.mjs', "import { checkInventory }", "import { paymentMethod } from './payment.mjs';\nimport { checkInventory }");
  edit('booking/pricing.mjs', 'attendees, coupon, now)', "attendees, coupon, now, payment = 'card')");
  edit('booking/pricing.mjs', 'const feeCents = taxable === 0', "const feeCents = payment === 'invoice' || taxable === 0");
  edit('booking/pricing.mjs', '  checkInventory(state, event, attendees);', `  const payment = paymentMethod(input.payment);
  if (payment === 'invoice') {
    requireThat(attendees.length >= 3 && event.priceCents > 0,
      'invoice-ineligible', 'Invoice requires three or more seats at a paid event');
    requireThat(input.coupon == null, 'invoice-coupon', 'Invoice cannot be combined with a coupon');
  }
  checkInventory(state, event, attendees);`);
  edit('booking/pricing.mjs', '...priceBreakdown(state, event, attendees, input.coupon, now),',
    "...priceBreakdown(state, event, attendees, input.coupon, now, payment),\n    ...(payment === 'invoice' ? { payment } : {}),");

  edit('booking/reservations.mjs', "import { quote }", "import { matchesPayment, paymentMethod } from './payment.mjs';\nimport { quote }");
  edit('booking/reservations.mjs', '{ eventId, email, status }', '{ eventId, email, status, payment }');
  edit('booking/reservations.mjs', '  const address =', '  if (payment !== undefined) paymentMethod(payment);\n  const address =');
  edit('booking/reservations.mjs', '    (!status || booking.status === status) &&',
    '    (!status || booking.status === status) && matchesPayment(booking, payment) &&');
  edit('booking/reservations.mjs', '    createdAt: booking.createdAt,',
    "    createdAt: booking.createdAt,\n    ...(booking.payment === 'invoice' ? { payment: booking.payment } : {}),");

  edit('booking/ledger.mjs', "import { cents", "import { matchesPayment, paymentMethod } from './payment.mjs';\nimport { cents");
  edit('booking/ledger.mjs', '    timestamp: utc(instant(now)),',
    "    timestamp: utc(instant(now)),\n    ...(booking.payment === 'invoice' ? { payment: booking.payment } : {}),");
  edit('booking/ledger.mjs', '{ eventId, from, to }', '{ eventId, from, to, payment }');
  edit('booking/ledger.mjs', '  const lower =', '  if (payment !== undefined) paymentMethod(payment);\n  const lower =');
  edit('booking/ledger.mjs', '&& lower <= time', '&& matchesPayment(entry, payment) && lower <= time');

  edit('reports/receipts.mjs', '    totalCents: booking.totalCents,',
    "    totalCents: booking.totalCents,\n    ...(booking.payment === 'invoice' ? { payment: booking.payment } : {}),");
  edit('reports/receipts.mjs', '  return lines.concat(',
    "  if (document.payment === 'invoice') lines.push('Payment: invoice');\n  return lines.concat(");
  edit('commands/arguments.mjs', "'coupon', 'attendee'", "'coupon', 'payment', 'attendee'");
  edit('commands/bookings.mjs', "  const id = getFlag", "  const payment = getFlag(flags, 'payment');\n  const id = getFlag");
  edit('commands/bookings.mjs', '    eventId,', '    eventId,\n    payment,');
  edit('commands/bookings.mjs', '{ eventId, email }', '{ eventId, email, payment }');
  edit('commands/reports.mjs', 'revenueByEvent(state, { eventId })',
    "revenueByEvent(state, { eventId, payment: getFlag(flags, 'payment') })");
  edit('desk.mjs', "  'Reserve or quote", "  'Invoice payments: --payment card|invoice',\n  'Reserve or quote");
  return result;
}

export function migrationReference(files: Files) {
  const result: Record<string, string> = {};
  for (const [file, source] of Object.entries(files)) {
    if (file.endsWith('.mjs') && source.includes('eventId')) {
      result[file] = source.replaceAll('eventId', 'sessionId');
    }
  }
  result['lib/errors.mjs'] = files['lib/errors.mjs'] + `
export function requireSessionKey(input) {
  requireThat(!Object.hasOwn(input, 'eventId'), 'invalid-input', 'Use sessionId');
  return input;
}
`;
  result['booking/pricing.mjs'] = change(result['booking/pricing.mjs'], "import { requireThat }",
    "import { requireSessionKey, requireThat }");
  result['booking/pricing.mjs'] = change(result['booking/pricing.mjs'], 'input.sessionId',
    'requireSessionKey(input).sessionId');
  result['booking/reservations.mjs'] = change(result['booking/reservations.mjs'], "import { requireThat }",
    "import { requireSessionKey, requireThat }");
  result['booking/reservations.mjs'] = change(result['booking/reservations.mjs'],
    'bookingsFor(state, { sessionId, email, status } = {}) {',
    'bookingsFor(state, criteria = {}) {\n  const { sessionId, email, status } = requireSessionKey(criteria);');
  result['booking/ledger.mjs'] = change(result['booking/ledger.mjs'], "import { requireThat }",
    "import { requireSessionKey, requireThat }");
  result['booking/ledger.mjs'] = change(result['booking/ledger.mjs'],
    'ledgerFor(state, { sessionId, from, to } = {}) {',
    'ledgerFor(state, criteria = {}) {\n  const { sessionId, from, to } = requireSessionKey(criteria);');
  result['state/database.mjs'] = change(files['state/database.mjs'], 'version: 1', 'version: 2');
  result['state/database.mjs'] = change(result['state/database.mjs'], 'data.version === 1', '[1, 2].includes(data.version)');
  result['state/database.mjs'] = change(result['state/database.mjs'], '  return data;', `  if (data.version === 1) {
    for (const name of ['bookings', 'ledger', 'checkIns']) {
      data[name] = data[name].map(({ eventId, ...row }) => ({ ...row, sessionId: eventId }));
    }
    data.version = 2;
  }
  return data;`);
  return result;
}

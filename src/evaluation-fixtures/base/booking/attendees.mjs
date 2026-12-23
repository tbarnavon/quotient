import { requiredText, requireThat } from '../lib/errors.mjs';

export function normalizedEmail(email) {
  const cleaned = requiredText(email, 'email').toLowerCase();
  requireThat(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned),
    'invalid-email', 'Expected an email address');
  return cleaned;
}

export function normalizeAttendees(input) {
  requireThat(Array.isArray(input) && input.length > 0, 'missing-attendees',
    'At least one attendee is required');
  const attendees = input.map(person => ({
    name: requiredText(person.name, 'attendee name'),
    email: normalizedEmail(person.email),
    accessibility: person.accessibility === undefined ? false : Boolean(person.accessibility),
  }));
  const addresses = new Set();
  for (const person of attendees) {
    requireThat(!addresses.has(person.email), 'duplicate-attendee',
      'Each email can appear once in a booking', { email: person.email });
    addresses.add(person.email);
  }
  return attendees;
}

export function attendeeCounts(bookings) {
  const counts = { people: 0, accessibility: 0 };
  for (const booking of bookings) {
    for (const person of booking.attendees) {
      counts.people++;
      if (person.accessibility) counts.accessibility++;
    }
  }
  return counts;
}

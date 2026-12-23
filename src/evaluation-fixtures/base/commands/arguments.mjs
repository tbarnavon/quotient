import { requireThat } from '../lib/errors.mjs';

const flagNames = new Set(['state', 'now', 'format', 'event', 'email', 'booking', 'day', 'tag', 'coupon', 'attendee']);

export function parseArguments(args) {
  const [command, ...rest] = args;
  const flags = new Map();
  for (let index = 0; index < rest.length; index += 2) {
    const token = rest[index];
    const value = rest[index + 1];
    const name = token.startsWith('--') ? token.slice(2) : '';
    requireThat(flagNames.has(name), 'unknown-flag', 'Unknown flag', { flag: token });
    requireThat(value && !value.startsWith('--'), 'missing-value', 'Flag needs a value', { flag: token });
    requireThat(name === 'attendee' || !flags.has(name), 'duplicate-flag', 'Duplicate option', { flag: token });
    const previous = flags.get(name) ?? [];
    flags.set(name, [...previous, value]);
  }
  return { command: command ?? 'help', flags };
}

export function getFlag(flags, name) {
  return flags.get(name)?.[0];
}

export function attendeeFlags(flags) {
  return (flags.get('attendee') ?? []).map(value => {
    const separator = value.lastIndexOf(':');
    requireThat(separator > 0, 'invalid-attendee', 'Attendee must be NAME:EMAIL');
    return { name: value.slice(0, separator), email: value.slice(separator + 1) };
  });
}

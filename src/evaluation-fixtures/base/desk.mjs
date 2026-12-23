import { bookingCommand, bookingCommands } from './commands/bookings.mjs';
import { getFlag, parseArguments } from './commands/arguments.mjs';
import { reportCommand, reportCommands } from './commands/reports.mjs';
import { describeError, requireThat } from './lib/errors.mjs';
import { readState, writeState } from './state/database.mjs';
import { demoState } from './state/seed.mjs';

const help = [
  'Workshop Desk',
  'Usage: node desk.mjs COMMAND --state FILE [OPTIONS]',
  'Initialize a demo: seed',
  'Booking: ' + Array.from(bookingCommands).join(', '),
  'Reports: ' + Array.from(reportCommands).join(', '),
  'Common flags: --event ID, --booking ID, --day YYYY-MM-DD, --format json|text|csv',
  'Reserve or quote with one --attendee NAME:EMAIL per seat.',
].join('\n');

function render(result, format) {
  if (format === 'json' && Object.hasOwn(result, 'data')) {
    return JSON.stringify(result.data, null, 2) + '\n';
  }
  requireThat(result[format] !== undefined, 'unsupported-format', 'Output format is unavailable', { format });
  return result[format];
}

export async function run(args, clock = () => new Date().toISOString()) {
  try {
    const { command, flags } = parseArguments(args);
    if (command === 'help') return { status: 0, output: help + '\n' };
    const path = getFlag(flags, 'state') ?? 'workshop.json';
    const now = getFlag(flags, 'now') ?? clock();
    const format = getFlag(flags, 'format') ?? (command === 'calendar' ? 'text' : 'json');
    if (command === 'seed') {
      await writeState(path, demoState());
      return { status: 0, output: JSON.stringify({ seeded: true }) + '\n' };
    }
    const state = await readState(path);
    requireThat(bookingCommands.has(command) || reportCommands.has(command),
      'unknown-command', 'Unknown command', { command });
    const result = bookingCommands.has(command)
      ? bookingCommand(state, command, flags, now)
      : reportCommand(state, command, flags);
    const output = render(result, format);
    if (result.dirty) await writeState(path, state);
    return { status: 0, output };
  } catch (error) {
    return { status: 1, output: JSON.stringify(describeError(error)) + '\n' };
  }
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], 'file:').href) {
  const result = await run(process.argv.slice(2));
  (result.status === 0 ? process.stdout : process.stderr).write(result.output);
  process.exitCode = result.status;
}

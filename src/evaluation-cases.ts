import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

export type WorkspaceEvaluationCase = {
  id: string;
  task: string;
  files: Readonly<Record<string, string>>;
  preserveSources?: boolean;
  followUps?: readonly string[];
};

export const mediumEvaluationCases = [
  {
    id: 'shipment-zones',
    task: 'Add pickup shipping to the quote flow. Inspect quote, the rate calculator and the destination map. Pickup is available only in the local zone, costs zero, and leaves merchandise totals unchanged. Nonlocal pickup throws RangeError with message "pickup unavailable". Preserve standard shipping rates, the free standard threshold and unknown destination errors. quote accepts the shipping method as its third argument, defaulting to standard. Reject unknown methods with RangeError "unknown shipping method".',
    files: {
      'quote.mjs': `import { zoneFor } from './shipping/zones.mjs';
import { deliveryCharge } from './shipping/rates.mjs';
import { subtotal } from './cart.mjs';
export function quote(lines, postalCode) {
  const merchandise = subtotal(lines);
  const shipping = deliveryCharge(zoneFor(postalCode), merchandise);
  return { merchandise, shipping, total: merchandise + shipping };
}`,
      'cart.mjs': `export const subtotal = lines => lines.reduce((sum, {unitPrice, quantity}) => sum + unitPrice * quantity, 0);`,
      'shipping/zones.mjs': `const zones = new Map([['10', 'local'], ['20', 'regional']]);
export function zoneFor(postalCode) {
  const zone = zones.get(postalCode.slice(0, 2));
  if (!zone) throw new RangeError('unknown destination');
  return zone;
}`,
      'shipping/rates.mjs': `const rates = { local: 500, regional: 900 };
export const deliveryCharge = (zone, amount) => amount >= 5_000 ? 0 : rates[zone];`,
    },
  },
  {
    id: 'attendance-regressions',
    task: 'Fix every failure in test/attendance.test.mjs. attend(log, day) returns {day, present, excused}, arrays of unique nonblank names in input order within each status. Trim surrounding spaces from names. Status P means present and E means excused, and other statuses are ignored. Dates may be ISO YYYY-MM-DD or M/D/YYYY (US order), normalized to ISO and matched to the requested ISO day. Preserve the existing entry point and run node --test.',
    files: {
      'attendance.mjs': `import { normalize } from './lib/day.mjs';
import { classify } from './lib/status.mjs';
export function attend(log, day) {
  const result = { day, present: [], excused: [] };
  for (const {date, name, status} of log) {
    if (normalize(date) !== day) continue;
    const group = classify(status);
    if (group && !result[group].includes(name)) result[group].push(name);
  }
  return result;
}`,
      'lib/day.mjs': `export function normalize(date) {
  if (!date.includes('/')) return date;
  const [day, month, year] = date.split('/');
  return [year, month.padStart(2, '0'), day.padStart(2, '0')].join('-');
}`,
      'lib/status.mjs': `export const classify = status => ({ P:'present', E:'present' })[status];`,
      'test/attendance.test.mjs': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attend } from '../attendance.mjs';
const day = '2026-03-14';
test('alternate date', () => assert.deepEqual(attend([{date:'3/14/2026', name:'Jo', status:'P'}], day).present,['Jo']));
test('excused', () => assert.deepEqual(attend([{date:day,name:'Mo',status:'E'}], day).excused,['Mo']));
test('blank and repeated names', () => assert.deepEqual(attend(['Jo',' Jo ','  '].map(name=>({date:day,name,status:'P'})),day).present,['Jo']));`,
    },
  },
  {
    id: 'shared-catalog-formatter',
    task: 'Extract the duplicated catalog row traversal into format/catalog.mjs as formatCatalog(items, render). It filters to enabled items, sorts by ascending numeric rank with ties retaining input order, applies render to each surviving item and returns the rendered array without mutating input. Both textCatalog and csvCatalog must import and use this shared function. Keep their existing behavior including line separators, empty output, CSV header and quote escaping, and the text and CSV entry points.',
    files: {
      'format/text.mjs': `export function textCatalog(items) {
  return items.filter(item => item.enabled).sort((a,b) => a.rank-b.rank)
    .map(item => item.id + ': ' + item.label).join('\\n');
}`,
      'format/csv.mjs': `import { escape } from './escape.mjs';
export function csvCatalog(items) {
  const rows = items.filter(item => item.enabled).sort((a,b) => a.rank-b.rank)
    .map(item => escape(item.id) + ',' + escape(item.label));
  return ['id,label', ...rows].join('\\n');
}`,
      'format/escape.mjs': `export const escape = value => /[",\\n]/.test(value) ? '"' + value.replaceAll('"','""') + '"' : value;`,
      'index.mjs': `export { textCatalog } from './format/text.mjs';
export { csvCatalog } from './format/csv.mjs';`,
    },
  },
  {
    id: 'dispatch-codebase-answers',
    preserveSources: true,
    task: 'Trace the dispatch code and write answers.json with exactly these keys. nicoDestination, miraDestination and missingDestination are the destinations returned for lookup(" NICO "), lookup("mira") and lookup("zed"). operatorAction is the action returned by dispatch({name:"mira", urgent:true, attempts:1}); exhaustedAction is the action returned by dispatch({name:"nico", urgent:false, attempts:4}); unknownAction is the action returned by dispatch({name:"zed", urgent:true, attempts:0}). Preserve implementation files.',
    files: {
      'dispatch.mjs': `import { lookup } from './routes/index.mjs';
import { choose } from './policy/actions.mjs';
export function dispatch({ name, urgent, attempts }) {
  const destination = lookup(name);
  return { destination, action: choose(destination, urgent, attempts) };
}`,
      'routes/index.mjs': `import { routes, fallback } from './table.mjs';
export const lookup = name => routes[name.trim().toLowerCase()] ?? fallback;`,
      'routes/table.mjs': `export const routes = { nico:'dock-7', mira:'desk-2' };
export const fallback = 'unassigned';`,
      'policy/actions.mjs': `import { limits } from './limits.mjs';
import { fallback } from '../routes/table.mjs';
export function choose(destination, urgent, attempts) {
  if (destination === fallback) return 'manual-review';
  if (attempts >= limits[destination]) return 'suspend';
  return urgent ? 'page-operator' : 'enqueue';
}`,
      'policy/limits.mjs': `export const limits = { 'dock-7':3, 'desk-2':2 };`,
    },
  },
  {
    id: 'release-build-pipeline',
    task: 'Repair the dependency-free release pipeline. Run node scripts/build.mjs followed by node scripts/smoke.mjs. The build reads data/sources.json each time, normalizes labels by trimming and uppercasing, computes integer cents by rounding each price times 100, and writes out/catalog.json as {version:1,totalCents,items}. Each output item has exactly id, label and cents, in source order. The build must work from a clean checkout without out/ and refresh existing output after inputs change. Keep the two script entry points.',
    files: {
      'data/sources.json': '[{"id":"pen","label":" Fine pen ","price":1.15},{"id":"pad","label":" Note pad ","price":2.1}]',
      'scripts/build.mjs': `import {readFile, writeFile} from 'node:fs/promises';
import { assemble } from '../lib/catalog.mjs';
const products = JSON.parse(await readFile(new URL('../data/sources.json', import.meta.url), 'utf8'));
await writeFile(new URL('../out/catalog.json', import.meta.url), JSON.stringify(assemble(products)));`,
      'lib/catalog.mjs': `import { row } from './row.mjs';
export function assemble(products) {
  const items = products.map(row);
  return {version:0,totalCents:0,items};
}`,
      'lib/row.mjs': `export const row = ({id,label,price}) => ({id,label,cents:Math.floor(price*100)});`,
      'scripts/smoke.mjs': `import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
const catalog = JSON.parse(await readFile(new URL('../out/catalog.json', import.meta.url), 'utf8'));
assert.deepEqual(catalog, {version:1,totalCents:325,items:[
  {id:'pen',label:'FINE PEN',cents:115}, {id:'pad',label:'NOTE PAD',cents:210},
]});`,
    },
  },
  {
    id: 'late-renewal-reminders',
    task: 'Fix renewal reminder timing. Sender and transport expect a delay in seconds; account plans store grace in minutes. Preserve configurable nonnegative grace values (including zero), integer clock timestamps in seconds, and clamp past due reminders to zero delay. Keep enqueue(account, now, send) calling send(account.id, delaySeconds) and returning its result. Trace the data through the planner instead of changing the transport contract.',
    files: {
      'reminders.mjs': `import { planRenewal } from './renewals/planner.mjs';
import { schedule } from './delivery/schedule.mjs';
export const enqueue = (account, now, send) => schedule(planRenewal(account), now, send);`,
      'delivery/schedule.mjs': `export const schedule = (job, now, send) => send(job.id, Math.max(0, job.due - now));`,
      'renewals/planner.mjs': `import { grace } from './plan.mjs';
import { addGrace } from './clock.mjs';
export const planRenewal = account => ({id:account.id,due:addGrace(account.renewAt, grace(account))});`,
      'renewals/plan.mjs': `export const grace = account => account.plan.graceMinutes;`,
      'renewals/clock.mjs': `import { toClockTicks } from './time/units.mjs';
export const addGrace = (renewAt, graceMinutes) => renewAt + toClockTicks(graceMinutes, 'minutes');`,
      'renewals/time/units.mjs': `// One clock tick represents one second.
const ticksPerUnit = { seconds: 1, minutes: 1, hours: 3600 };
export function toClockTicks(value, unit) {
  if (!Object.hasOwn(ticksPerUnit, unit)) throw new RangeError('unknown clock unit');
  return value * ticksPerUnit[unit];
}`,
      'test/reminders.test.mjs': `import {test} from 'node:test';
import assert from 'node:assert/strict';
import {enqueue} from '../reminders.mjs';
test('arranges delivery after the grace period', () => {
  const account = {id:'renew-42',renewAt:1800,plan:{graceMinutes:10}};
  const delay = enqueue(account, 1765, (id, delay) => delay);
  assert.equal(delay,635);
});`,
    },
  },
  {
    id: 'parking-fee-follow-up',
    task: 'Fix the parking fee. quote(entry, exit) takes ISO timestamps and returns {hours, cents}. A stay of up to 15 minutes is free and reports zero hours. Otherwise every started hour counts and costs 250 cents. An exit before the entry throws RangeError. The logic is spread over the modules under parking/.',
    followUps: ['Now add a daily cap to the same quote: each 24-hour period counted from the entry costs at most 2000 cents, the last partial period included. The free first 15 minutes apply to the whole stay only, not to each period. hours still counts every started hour of the stay, and everything else stays as before.'],
    files: {
      'parking/quote.mjs': `import { stayMinutes } from './duration.mjs';
import { feeCents } from './rates.mjs';
export function quote(entry, exit) {
  const hours = Math.floor(stayMinutes(entry, exit) / 60);
  return { hours, cents: feeCents(hours) };
}`,
      'parking/duration.mjs': `export const stayMinutes = (entry, exit) => Math.abs(Date.parse(exit) - Date.parse(entry)) / 60_000;`,
      'parking/rates.mjs': `const hourly = 250;
export const feeCents = hours => hours * hourly;`,
    },
  },
] as const satisfies readonly WorkspaceEvaluationCase[];

const fixtures = new URL('./evaluation-fixtures/', import.meta.url);

function fixtureFiles(directory: string): Record<string, string> {
  const root = fileURLToPath(new URL(directory, fixtures));
  return Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const file = join(entry.parentPath, entry.name);
      return [relative(root, file), readFileSync(file, 'utf8')];
    }));
}

const deskCases = [
  { id: 'desk-invoice-payments', task: 'Add invoice payment across Workshop Desk. Follow the contract in TASK.md.' },
  { id: 'desk-boundary-regressions', task: 'Repair the failing booking boundary workflow. See TASK.md for the repro and expected behavior.' },
  { id: 'desk-session-id-migration', task: 'Migrate Workshop Desk to the sessionId API and state format. Follow TASK.md.' },
] as const;

let deskBase: Record<string, string> | undefined;

export const largeEvaluationCases = deskCases.map(entry => {
  let files: Record<string, string> | undefined;
  return {
    ...entry,
    size: 'large' as const,
    get files() {
      return files ??= {
        ...(deskBase ??= fixtureFiles('base/')),
        ...fixtureFiles('scenarios/' + entry.id + '/'),
      };
    },
  };
});

export function workspaceEvaluationCheck(id: string) {
  return readFileSync(new URL('graders/' + id + '.mjs', fixtures), 'utf8');
}

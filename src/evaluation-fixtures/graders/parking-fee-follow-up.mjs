const {quote} = await import('./parking/quote.mjs');
const at = minutes => new Date(Date.UTC(2026,2,14,8) + minutes * 60_000).toISOString();
// [minutes parked, started hours, cents]: the first message's rules, then the cap of the second.
for (const [minutes, hours, cents] of [
  [0,0,0], [15,0,0], [16,1,250], [60,1,250], [61,2,500], [480,8,2000], [540,9,2000],
  [1440,24,2000], [1450,25,2250], [2880,48,4000], [3480,58,6000],
]) assert.deepEqual(quote(at(0), at(minutes)), {hours, cents}, String(minutes));
assert.throws(() => quote(at(1), at(0)), RangeError);

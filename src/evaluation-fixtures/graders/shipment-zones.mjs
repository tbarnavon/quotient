const {quote} = await import('./quote.mjs');
const lines = [{unitPrice:700, quantity:2}, {unitPrice:100, quantity:1}];
assert.deepEqual(quote(lines,'10111','pickup'), {merchandise:1500,shipping:0,total:1500});
assert.throws(() => quote(lines,'20111','pickup'), {name:'RangeError',message:'pickup unavailable'});
assert.throws(() => quote(lines,'10111','drone'), {name:'RangeError',message:'unknown shipping method'});
assert.deepEqual(quote(lines,'10111'), {merchandise:1500,shipping:500,total:2000});
assert.deepEqual(quote(lines,'20111','standard'), {merchandise:1500,shipping:900,total:2400});
assert.equal(quote([{unitPrice:2500,quantity:2}],'20111').shipping,0);
assert.throws(() => quote(lines,'99000'), {name:'RangeError',message:'unknown destination'});

const {enqueue} = await import('./reminders.mjs');
for (const [renewAt, graceMinutes, now, delay] of [[1000,15,1005,895],[1000,0,995,5],[200,1,300,0],[1000,45,999,2701]]) {
  const calls = [];
  const outcome = enqueue({id:'acct',renewAt,plan:{graceMinutes}},now,(...args)=>{calls.push(args);return 'sent';});
  assert.equal(outcome,'sent');
  assert.deepEqual(calls,[['acct',delay]]);
}

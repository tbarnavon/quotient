const {attend} = await import('./attendance.mjs');
const day = '2025-11-09';
const log = [
  ['11/9/2025',' Neha ','P'], [day,'Amy','P'], [day,'Neha','P'], [day,'   ','P'],
  [day,'Ben','E'], ['11/09/2025',' Sara ','E'], [day,'Ben ','E'],
  [day,'Zoe','X'], ['11/10/2025','Eve','P'],
].map(([date,name,status])=>({date,name,status}));
assert.deepEqual(attend(log,day),{day,present:['Neha','Amy'],excused:['Ben','Sara']});
assert.deepEqual(attend(log,'2024-01-01'),{day:'2024-01-01',present:[],excused:[]});

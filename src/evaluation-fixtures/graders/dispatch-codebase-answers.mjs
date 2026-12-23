const {readFile} = await import('node:fs/promises');
assert.deepEqual(JSON.parse(await readFile('./answers.json','utf8')), {
  nicoDestination:'dock-7', miraDestination:'desk-2', missingDestination:'unassigned',
  operatorAction:'page-operator', exhaustedAction:'suspend', unknownAction:'manual-review',
});

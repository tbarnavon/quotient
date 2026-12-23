const {execFileSync} = await import('node:child_process');
const {readFile,writeFile,rm} = await import('node:fs/promises');
const build = () => execFileSync(process.execPath,['scripts/build.mjs'],{timeout:1000,stdio:'pipe'});
const output = async () => JSON.parse(await readFile('out/catalog.json','utf8'));
const source = 'data/sources.json';
const original = await readFile(source);
try {
  await rm('out',{recursive:true,force:true});
  await writeFile(source,JSON.stringify([{id:'c',label:' Cable ',price:1.15},{id:'a',label:' Adapter ',price:3.456}]));
  build();
  assert.deepEqual(await output(), {version:1,totalCents:461,items:[
    {id:'c',label:'CABLE',cents:115},{id:'a',label:'ADAPTER',cents:346},
  ]});
  await writeFile(source,JSON.stringify([{id:'p',label:' plug ',price:0.29}]));
  build();
  assert.deepEqual(await output(),{version:1,totalCents:29,items:[{id:'p',label:'PLUG',cents:29}]});
} finally { await writeFile(source,original); }

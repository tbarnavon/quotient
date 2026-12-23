const {readFile} = await import('node:fs/promises');
const {textCatalog,csvCatalog} = await import('./index.mjs');
const {formatCatalog} = await import('./format/catalog.mjs');
const items = [
  {enabled:true,rank:9,id:'b',label:'Bee'},
  {enabled:false,rank:0,id:'z',label:'Hide'},
  {enabled:true,rank:1,id:'a',label:'A, "quoted"'},
  {enabled:true,rank:1,id:'c',label:'See'},
].map(Object.freeze);
Object.freeze(items);
assert.deepEqual(formatCatalog(items, x=>x.id), ['a','c','b']);
assert.deepEqual(formatCatalog([], x=>x.id), []);
assert.equal(textCatalog(items), 'a: A, "quoted"\nc: See\nb: Bee');
assert.equal(csvCatalog(items), 'id,label\na,"A, ""quoted"""\nc,See\nb,Bee');
assert.equal(textCatalog([]), '');
assert.equal(csvCatalog([]), 'id,label');
for (const file of ['text','csv']) {
  const source = await readFile('./format/' + file + '.mjs','utf8');
  assert.match(source, /from\s*['"]\.\/catalog\.mjs['"]/);
  const imported = source.match(/\bformatCatalog(?:\s+as\s+(\w+))?\s*(?:[,}])/);
  assert.match(source, new RegExp('\\b' + (imported?.[1] ?? 'formatCatalog') + '\\s*\\('));
}

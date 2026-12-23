import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basic, choose, display, parseSurface, splitSurfaces, submission, tables, titleId } from '../t3/packages/shared/src/a2ui.js';
import { showUiExample } from '../src/mcp-tools.js';

const wrap = (components: unknown[], dataModel = {}) => JSON.stringify({
  version: '1.0', createSurface: { surfaceId: 'form', catalogId: basic, components, dataModel },
});
const text = { id: 'root', component: 'Text', text: 'OK' };

test('strict component tree, inert strings and bounded catalog', () => {
  for (const nodes of [
    [{ ...text, component: 'WebView' }], [{ ...text, href: 'https://example.org' }],
    [{ ...text, text: '<img>' }], [{ ...text, text: { '@call': 'eval' } }],
    [{ ...text, text: { '@path': '/constructor' } }], [text, text], Array(65).fill(text),
    [{ id: 'root', component: 'Card', child: 'root' }],
    [{ id: 'root', component: 'Button', child: 'x', action: { functionCall: {} } }],
    [{ id: 'root', component: 'Table', '@catalogId': tables, columns: ['A'], rows: [['a','b']] }],
    Array.from({length: 9}, (_,i) => i===8 ? {...text,id:'n8'} :
      {id:i?'n'+i:'root',component:'Card',child:'n'+(i+1)}),
  ]) assert.throws(() => parseSurface(wrap(nodes)));
  assert.throws(() => parseSurface(' '.repeat(16385)));
  assert.deepEqual(splitSurfaces('```a2ui\nbad\n```'), ['```a2ui\nbad\n```']);
});

test('round trip bindings and choice changes', () => {
  const path = { '@path':'/name' };
  const json = wrap([{id:'root',component:'Row',children:['a','b']},
    {id:'a',component:'TextField',label:'Name',value:path},{...text,id:'b',text:path}],{name:'Ada'});
  const surface = parseSurface(json);
  assert.equal(display(surface.nodes.get('b')!,surface.initial),'Ada');
  assert.deepEqual(splitSurfaces('before\n```a2ui\n'+json+'\n```\nafter'),['before\n',surface,'\nafter']);
  assert.deepEqual(choose(['a'],'b',false),['b']);
  assert.deepEqual(choose(['a'],'b',true),['a','b']);
  assert.deepEqual(choose(['a'],'a',true),[]);
});

test('submission retries failures and locks synchronously', async () => {
  const once = submission();
  await assert.rejects(once(async()=>null));
  const sent = once(async()=>true);
  assert.equal(await once(async()=>true),false);
  assert.equal(await sent,true);
  assert.equal(await once(async()=>true),false);
});

test('the example in the show_ui description is valid', () => {
  assert.doesNotThrow(() => parseSurface(showUiExample));
});

test('the text that opens a form is its title', () => {
  const send = [{ id: 'send', component: 'Button', child: 'caption', action: { event: { name: 'go' } } }, { id: 'caption', component: 'Text', text: 'Go' }];
  const column = (children: string[]) => ({ id: 'root', component: 'Column', children });
  const intro = { id: 'intro', component: 'Text', text: 'Trip' };
  assert.equal(titleId(parseSurface(wrap([column(['intro', 'send']), intro, ...send]))), 'intro');
  assert.equal(titleId(parseSurface(wrap([column(['send', 'intro']), intro, ...send]))), undefined);
  assert.equal(titleId(parseSurface(wrap([text]))), undefined);
});

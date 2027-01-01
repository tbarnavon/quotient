import { test } from 'node:test';
import assert from 'node:assert/strict';
import { basic, blocked, buttonVariant, carryAnswers, charts, currentSurfaces, surfaceFence, updateSurface, visibleParts, choose, interactive, isMoment, type Of, display, parseSurface, splitSurfaces, submission, tables, titleId } from '../t3/packages/shared/src/a2ui.js';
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

test('identifiers may hold hyphens, and a refused one is named', () => {
  const surface = (id: string, field: string) => JSON.stringify({ version: '1.0', createSurface: { surfaceId: id, catalogId: basic, dataModel: { [field]: 'x' },
    components: [{ id: 'root', component: 'TextField', label: 'Name', value: { '@path': `/${field}` } }] } });
  const parsed = parseSurface(surface('server-map', 'first-name'));
  assert.equal(parsed.surfaceId, 'server-map'); assert.deepEqual(parsed.initial, { 'first-name': 'x' });
  for (const bad of ['1st', 'server map', '-a', 'a'.repeat(49), 'constructor'])
    assert.throws(() => parseSurface(surface(bad, 'name')), (error: Error) => error.message.startsWith(`Identifier "${bad}" is refused`));
});

const path = (name: string) => ({ '@path': '/' + name });
const button = { id: 'go', component: 'Button', child: 'caption', action: { event: { name: 'go' } } };
const caption = { id: 'caption', component: 'Text', text: 'Go' };
const column = (...children: string[]) => ({ id: 'root', component: 'Column', children });

test('the rest of the basic catalog, tables and charts are accepted', () => {
  const surface = parseSurface(wrap([
    column('tabs', 'more', 'line', 'row', 'go'), button, caption,
    { id: 'tabs', component: 'Tabs', tabs: [{ title: 'A', child: 'list' }, { title: 'B', child: 'chart' }] },
    { id: 'list', component: 'List', direction: 'horizontal', children: ['icon', 'image', 'video', 'sound'] },
    { id: 'icon', component: 'Icon', name: 'home' },
    { id: 'image', component: 'Image', url: 'https://example.org/a.png?x=1', description: 'A', fit: 'cover', variant: 'avatar' },
    { id: 'video', component: 'Video', url: 'https://example.org/a.mp4' },
    { id: 'sound', component: 'AudioPlayer', url: 'https://example.org/a.mp3' },
    { id: 'chart', component: 'Chart', '@catalogId': charts, type: 'line', labels: ['Mon', 'Tue'], series: [{ name: 'Visits', values: [1, -2.5] }] },
    { id: 'more', component: 'Modal', trigger: 'open', content: 'details' },
    { id: 'open', component: 'Text', text: 'More' }, { id: 'details', component: 'Text', text: 'Details', variant: 'caption' },
    { id: 'line', component: 'Divider' },
    { id: 'row', component: 'Row', justify: 'spaceBetween', align: 'center', children: ['ok', 'size', 'day'] },
    { id: 'ok', component: 'CheckBox', label: 'OK', value: path('ok'), weight: 2 },
    { id: 'size', component: 'Slider', label: 'Size', min: 2, max: 10, value: path('size') },
    { id: 'day', component: 'DateTimeInput', label: 'Day', enableDate: true, value: path('day') },
  ], { day: '2026-12-24' }));
  assert.deepEqual(surface.initial, { ok: false, size: 2, day: '2026-12-24' });
  assert.equal(interactive(surface), true);
});

test('unsafe or meaningless values are refused', () => {
  const chart = { id: 'root', component: 'Chart', '@catalogId': charts, type: 'pie', labels: ['A'], series: [{ name: 'S', values: [1] }] };
  assert.equal(interactive(parseSurface(wrap([chart]))), false);
  for (const node of [
    ...['http://example.org/a.png', 'javascript:alert(1)', 'https://user:pw@example.org/', 'data:image/png;base64,AA'].map(url => ({ id: 'root', component: 'Image', url })),
    { id: 'root', component: 'Icon', name: 'constructor' },
    { id: 'root', component: 'TextField', label: 'Password', variant: 'obscured', value: path('a') },
    { id: 'root', component: 'Slider', label: 'S', min: 3, max: 3, value: path('a') },
    { id: 'root', component: 'DateTimeInput', label: 'D', value: path('a') },
    { id: 'root', component: 'Tabs', tabs: [{ title: 'A', child: 'root' }] },
    { id: 'root', component: 'TextField', label: 'T', value: path('a'), '@checks': [{ condition: { '@call': 'regex', args: { value: path('a'), pattern: '(a+)+$' } } }] },
    { id: 'root', component: 'TextField', label: 'T', value: path('a'), '@checks': [{ condition: { '@call': 'required', args: { value: path('b') } } }] },
    { ...chart, series: [{ name: 'S', values: [-1] }] }, { ...chart, series: [{ name: 'S', values: [1, 2] }] },
    { ...chart, '@catalogId': basic },
  ]) assert.throws(() => parseSurface(wrap([node])), JSON.stringify(node));
  assert.equal(isMoment('2026-02-30', true, false), false);
  assert.equal(isMoment('2026-02-28T09:30', true, true), true);
  assert.equal(isMoment('09:30', false, true), true);
  assert.equal(isMoment('', true, false), false);
});

test('a button waits until every rule holds', () => {
  const rule = (call: string, name: string, extra = {}) => ({ '@call': call, args: { value: path(name), ...extra } });
  const surface = parseSurface(wrap([
    column('mail', 'age', 'go'), caption,
    { ...button, '@checks': [{ condition: { '@call': 'or', args: { values: [rule('required', 'mail'), rule('required', 'age')] } }, message: 'Fill one' }] },
    { id: 'mail', component: 'TextField', label: 'Mail', value: path('mail'), '@checks': [{ condition: rule('email', 'mail'), message: 'Bad mail' }] },
    { id: 'age', component: 'TextField', label: 'Age', variant: 'number', value: path('age'), '@checks': [{ condition: rule('numeric', 'age', { min: 18 }) }] },
  ]));
  const go = surface.nodes.get('go') as Of<'Button'>;
  assert.equal(buttonVariant(surface, go), 'primary');
  assert.deepEqual(blocked(surface, go, { mail: '', age: '' }), { message: 'Fill one' });
  assert.deepEqual(blocked(surface, go, { mail: 'ada', age: '' }), { message: 'Bad mail' });
  assert.deepEqual(blocked(surface, go, { mail: 'ada@example.org', age: '17' }), {});
  assert.equal(blocked(surface, go, { mail: 'ada@example.org', age: '18' }), undefined);
});

test('round trip bindings and choice changes', () => {
  const path = { '@path':'/name' };
  const json = wrap([{id:'root',component:'Row',children:['a','b']},
    {id:'a',component:'TextField',label:'Name',value:path},{...text,id:'b',text:path}],{name:'Ada'});
  const surface = parseSurface(json);
  assert.equal(display(surface.nodes.get('b')!,surface.initial),'Ada');
  assert.deepEqual(splitSurfaces('before\n```a2ui\n'+json+'\n```\nafter'),['before\n',{surface,update:false},'\nafter']);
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

const field = (label: string) => ({ id: 'name', component: 'TextField', label, value: path('name') });
const update = (json: string, components: unknown[]) => updateSurface(json, { version: '1.0', updateComponents: { surfaceId: 'form', components } });

test('updates merge by id, drop what is no longer used and are checked whole', () => {
  const json = wrap([column('name', 'go'), button, caption, field('Name')], { name: 'Ada' });
  assert.equal((parseSurface(update(json, [field('Full name')])).nodes.get('name') as Of<'TextField'>).label, 'Full name');
  const closed = parseSurface(update(json, [{ id: 'root', component: 'Text', text: 'Thanks' }]));
  assert.deepEqual([...closed.nodes.keys()], ['root']);
  assert.deepEqual(closed.initial, {});
  assert.throws(() => update(json, [column('missing')]));
  assert.throws(() => updateSurface(json, { version: '1.0', updateComponents: { surfaceId: 'form', components: [], extra: 1 } }));
  const data = (body: object) => parseSurface(updateSurface(json, { version: '1.0', updateDataModel: { surfaceId: 'form', ...body } })).initial;
  assert.deepEqual(data({ path: '/name', value: 'Bob' }), { name: 'Bob' });
  assert.deepEqual(data({ path: '/name', value: null }), { name: '' });
  assert.deepEqual(data({ value: { name: 'Eve' } }), { name: 'Eve' });
  assert.throws(() => data({ path: '/other', value: 1 }));
});

test('an update is drawn at its surface, or in its own place when that is not loaded', () => {
  const first = wrap([{ ...text, text: 'One' }]), second = wrap([{ ...text, text: 'Two' }]), third = wrap([{ ...text, text: 'Three' }]);
  const messages = [['a', 'Hi\n' + surfaceFence(first, false)], ['b', surfaceFence(second, true)], ['c', surfaceFence(third, true) + '\nDone']] as const;
  const shown = (from: number) => {
    const loaded = messages.slice(from);
    const current = currentSurfaces(loaded.map(([id, value]) => ({ id, parts: splitSurfaces(value) })));
    return loaded.map(([id, value]) => visibleParts(id, value, current).map(part => typeof part === 'string' ? part.trim() : display(part.surface.nodes.get('root')!, {})));
  };
  assert.deepEqual(shown(0), [['Hi', 'Three'], [], ['Done']]);
  assert.deepEqual(shown(1), [['Three'], ['Done']]);
  // A second createSurface with the same id starts a separate surface.
  assert.equal(currentSurfaces([{ id: 'a', parts: splitSurfaces(messages[0][1] + '\n' + surfaceFence(second, false)) }]).size, 2);
});

test('an update keeps what the user entered and reopens only for a new question', () => {
  const json = wrap([column('name', 'go'), button, caption, field('Name')], { name: 'Ada' });
  const before = parseSurface(json), typed = { values: { name: 'Zoe' }, touched: new Set(['name']) };
  const note = parseSurface(update(json, [column('note', 'name', 'go'), { id: 'note', component: 'Text', text: 'Checking' }]));
  assert.deepEqual(carryAnswers(before, note, typed, false), { ...typed, reopened: false });
  const suggested = parseSurface(updateSurface(json, { version: '1.0', updateDataModel: { surfaceId: 'form', path: '/name', value: 'Bob' } }));
  assert.equal(carryAnswers(before, suggested, typed, false).values.name, 'Zoe');
  assert.equal(carryAnswers(before, suggested, { values: { name: 'Ada' }, touched: new Set() }, false).values.name, 'Bob');
  assert.deepEqual(carryAnswers(before, suggested, typed, true), { values: { name: 'Bob' }, touched: new Set(), reopened: true });
  const checkbox = parseSurface(update(json, [{ id: 'name', component: 'CheckBox', label: 'Agree', value: path('name') }]));
  assert.equal(carryAnswers(before, checkbox, typed, false).values.name, false);
});

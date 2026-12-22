import api from './__mocks__/api';
import { NoteDatabase, processNote } from '../src/db';
import { getTagSettings, invalidateSettingsCache } from '../src/settings';
import { GroupedResult, runPanelSearch, runSearch } from '../src/search';
import { renderHTML } from '../src/searchPanel';
import { defTagRegex } from '../src/utils';
import { JSDOM } from 'jsdom';

function render(section: string, marker = true, colorTodos = true): DocumentFragment {
  const result = { text: [section], lineNumbers: [section.split('\n').map((_, i) => i)] } as GroupedResult;
  return JSDOM.fragment(renderHTML([result], defTagRegex, marker, colorTodos)[0].html[0]);
}
const tags = (dom: DocumentFragment) => Array.from(dom.querySelectorAll('.itags-search-renderedTag'), el => el.textContent);

test.each(['heading', 'none'])('expanded indented code retains its source syntax (%s grouping)', async grouping => {
  invalidateSettingsCache();
  const body = ['Notes about the build', '', '    #!/bin/bash', '    #define MAX 10', '', 'and the #realtag line', '', 'and another #realtag'].join('\n');
  const note = {id:'n',title:'Example',parent_id:'folder',body,markup_language:1,is_conflict:0,updated_time:1};
  api.settings.values.mockResolvedValue({'itags.todayTag':'#today','itags.monthTag':'#month','itags.weekTag':'#week','itags.contextExpansionStep':2, 'itags.ignoreCodeBlocks':true});
  api.workspace.selectedNote.mockResolvedValue(note);
  api.data.get.mockImplementation(async path => path[0] === 'notes' ? {...note} : {title:'Folder'});
  const db = new NoteDatabase();
  await processNote(db, note, await getTagSettings());
  const results = await runPanelSearch(db,{query:[[{tag:'#realtag',negated:false}]],filter:'',displayInNote:'false',options:{resultGrouping:grouping}});
  renderHTML(results, defTagRegex, true, true, 2);
  for (let level = 0; level < 3; level++) {
    const result = results.find(r => r.lineNumbers[0].includes(5));
    const dom = JSDOM.fragment(result.htmlExpanded[0][level]);
    expect(tags(dom)).toContain('#realtag');
    expect(tags(dom).every(tag => tag === '#realtag')).toBe(true);
    expect(dom.querySelector('pre code').textContent).toContain('#define MAX 10');
    expect(dom.querySelector('pre code').textContent).not.toContain('<span');
    const tag = dom.querySelector('.itags-search-renderedTag');
    expect(result.lineNumbersExpanded[0][level][Number(tag.getAttribute('data-line-number'))]).toBe(5);
  }
});

test.each(['    #code', '\t#code', '~~~\n#code\n~~~', '````\n`#code`\n````'])('never inserts spans into rendered code: %s', code => {
  const dom = render(code + '\n\n#prose');
  expect(tags(dom)).toEqual(['#prose']);
  expect(dom.querySelector('pre code').textContent).toContain('#code');
  expect(dom.querySelector('pre code').textContent).not.toContain('<span');
});

test('nested list tags are still styled and line numbers remain local to the excerpt', () => {
  const dom = render('- parent\n    - child #nested\n\n#outside');
  expect(tags(dom)).toEqual(['#nested', '#outside']);
  expect(Array.from(dom.querySelectorAll('.itags-search-renderedTag'), el => el.getAttribute('data-line-number'))).toEqual(['1', '3']);
});

test.each([
  ['formula $x + #inside$ and #outside', ['#outside']],
  ['formula $$x + #inside$$ and #outside', ['#outside']],
  ['$$\nx + #inside\n$$\n#outside', ['#outside']],
  ['Cost $5 and $10 #outside', ['#outside']],
  ['unclosed $x + #outside', ['#outside']],
  ['escaped \\$ and #outside', ['#outside']],
  ['text ``one ` #code`` and #outside', ['#outside']],
])('protects literal spans without suppressing ordinary tags: %s', (text, expected) => {
  expect(tags(render(text))).toEqual(expected);
});

test('marker-disabled rendering still keeps indented code literal', () => {
  const dom = render('    - [ ] #code\n\n#outside', false);
  expect(dom.querySelector('pre code').textContent).toContain('- [ ] #code');
  expect(dom.querySelector('input, .itags-search-checkbox')).toBeNull();
});

test.each([
  ['```sh\n#code\n#more\n```\n#real', [2, 3, 4], '#more'],
  ['    #code\n    <img src="x">\n\n#real', [1, 2, 3], '<img src="x">'],
])('clipped source code stays escaped and cannot consume following prose', (body, indices, codeText) => {
  const { rememberMarkdownContext } = require('../src/resultMarkdown');
  const { normalizeIndentation } = require('../src/search');
  const result = { text: [normalizeIndentation(body.split('\n'), indices)], lineNumbers: [indices] } as GroupedResult;
  rememberMarkdownContext(result, body, {});
  const dom = JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]);
  expect(dom.querySelector('pre code').textContent).toContain(codeText);
  expect(dom.querySelector('img')).toBeNull();
  expect(tags(dom)).toEqual(['#real']);
  expect(dom.querySelector('.itags-search-renderedTag').getAttribute('data-line-number')).toBe('2');
});

test('a clipped source math block does not style its contents', () => {
  const { rememberMarkdownContext } = require('../src/resultMarkdown');
  const body = '$$\nx + #formula\n$$\n#real';
  const result = { text: ['x + #formula\n$$\n#real'], lineNumbers: [[1, 2, 3]] } as GroupedResult;
  rememberMarkdownContext(result, body, {});
  expect(tags(JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]))).toEqual(['#real']);
});

test('backslashes inside inline code do not escape its closing backtick', () => {
  expect(tags(render('code `#inside \\` #outside'))).toEqual(['#outside']);
});

async function searchBody(body: string, query: string, panel = true, grouping = 'consecutive') {
  invalidateSettingsCache();
  const note = {id:'n', title:'Example', parent_id:'folder', body, markup_language:1, is_conflict:0, updated_time:1};
  api.settings.values.mockResolvedValue({'itags.todayTag':'#today','itags.monthTag':'#month','itags.weekTag':'#week','itags.contextExpansionStep':2,'itags.ignoreCodeBlocks':true,'itags.ignoreFrontMatter':false});
  api.workspace.selectedNote.mockResolvedValue(note);
  api.data.get.mockImplementation(async path => path[0] === 'notes' ? {...note} : {title:'Folder'});
  const db = new NoteDatabase();
  await processNote(db, note, await getTagSettings());
  const params = {query:[[{tag:query,negated:false}]],filter:'',displayInNote:'false' as const,options:{resultGrouping:grouping}};
  return panel ? runPanelSearch(db,params) : runSearch(db,params);
}

test.each([
  '```sh\r\n#code\r\n```\r\n\r\n#outside',
  '> ```sh\n> #code\n> ```\n> #outside',
  '- item\n\n  ```sh\n  #code\n  ```\n\n#outside',
])('source and expanded fences do not consume the following tag: %s', async body => {
  const results = await searchBody(body, '#outside');
  renderHTML(results,defTagRegex,true,true,2);
  expect(results).toHaveLength(1);
  const result = results[0];
  expect(tags(JSDOM.fragment(result.html[0]))).toContain('#outside');
  const outsideLine = body.split('\n').findIndex(line => line.includes('#outside'));
  for (let level=0; level<3; level++) {
    const dom = JSDOM.fragment(result.htmlExpanded[0][level]);
    expect(tags(dom)).toEqual(['#outside']);
    expect(dom.querySelector('pre code')?.textContent ?? '').not.toContain('<span');
    const span = dom.querySelector('.itags-search-renderedTag');
    expect(result.lineNumbersExpanded[0][level][Number(span.getAttribute('data-line-number'))]).toBe(outsideLine);
  }
});

test('frontmatter search keeps an indented YAML list inside its original code block', async () => {
  const results = await searchBody('---\ntags:\n\n    - example\n---\n#outside', '#frontmatter');
  renderHTML(results,defTagRegex,true,true,2);
  expect(results).toHaveLength(1);
  const dom = JSDOM.fragment(results[0].html[0]);
  const code = dom.querySelector('pre code');
  expect(code.textContent).toContain('    - example');
  expect(code.textContent).not.toContain('<pre>');
});

test.each([
  'outside `code\n#inside` #outside',
  'outside $x + #inside\ny$ #outside',
])('multiline inline literal protects content and preserves tag position: %s', text => {
  const dom = render(text);
  expect(tags(dom)).toEqual(['#outside']);
  expect(dom.querySelector('.itags-search-renderedTag').getAttribute('data-line-number')).toBe('1');
  expect(dom.querySelector('code')?.textContent ?? '').not.toContain('<span');
});

test('ordinary search avoids panel-specific source Markdown classification', async () => {
  const markdown = require('../src/resultMarkdown');
  const spy = jest.spyOn(markdown, 'rememberMarkdownContext');
  try {
    const body = '    #code\n\n#outside';
    expect(await searchBody(body, '#outside', false)).toHaveLength(1);
    expect(spy).not.toHaveBeenCalled();
    expect(await searchBody(body, '#outside', true)).toHaveLength(1);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally { spy.mockRestore(); }
});

test('math delimiter cannot manufacture a start-of-line tag boundary', () => {
  expect(tags(render('formula $x$#notatag and #real'))).toEqual(['#real']);
});

test.each([
  ['outside `code\n#inside` #real', [1]],
  ['outside $x +\n#inside y$ #real', [1]],
])('clipped multiline inline literals retain source boundaries: %s', (body, indices) => {
  const { rememberMarkdownContext } = require('../src/resultMarkdown');
  const { normalizeIndentation } = require('../src/search');
  const result = { text: [normalizeIndentation(body.split('\n'), indices)], lineNumbers: [indices] } as GroupedResult;
  rememberMarkdownContext(result, body, {});
  expect(tags(JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]))).toEqual(['#real']);
});

test('disconnected source lines cannot manufacture a math span', () => {
  const { rememberMarkdownContext } = require('../src/resultMarkdown');
  const body = 'one $x #real\n\n#fruit y$ #real';
  const result = { text: ['one $x #real\n#fruit y$ #real'], lineNumbers: [[0, 2]] } as GroupedResult;
  rememberMarkdownContext(result, body, {});
  expect(tags(JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]))).toEqual(['#real','#fruit','#real']);
});

test('expanded ordinary horizontal rule is not interpreted as frontmatter', async () => {
  const results = await searchBody('Intro\n\n---\nWorking\n#real\n\n---\nOutro', '#real');
  renderHTML(results, defTagRegex, true, true, 2);
  for (const html of results[0].htmlExpanded[0]) {
    const dom = JSDOM.fragment(html);
    expect(tags(dom)).toEqual(['#real']);
    expect(dom.querySelector('pre')).toBeNull();
  }
});

test('complete source fence keeps its original content despite normalized indentation', async () => {
  const results = await searchBody('  ~~~\n    ~~~\n  #code\n  ~~~\n#real', '#real');
  renderHTML(results, defTagRegex, true, true, 2);
  const dom = JSDOM.fragment(results[0].htmlExpanded[0][2]);
  expect(tags(dom)).toEqual(['#real']);
  expect(dom.querySelector('pre code').textContent).toContain('#code');
});

test.each(['heading','none','consecutive','item'])('checklist note retains literal contexts (%s)', async grouping => {
  const body = [
    '# Test heading','','- [ ] Open task #test','- [x] Completed task #test','- [@] Ongoing task #test','- [ ] ','',
    '## Code examples','','    #indented_code','','```python','#code_comment','print("Hello")','```','',
    '> ~~~','> #quoted_code','> ~~~','','Inline code `#code` and a genuine #test tag.','',
    'Inline math $x + #formula$ and a genuine #test tag.','','$$','x + #formula','$$','','---','','## Another heading','','- Parent #test','    - Child #nested'
  ].join('\n');
  const results = await searchBody(body, '#test', true, grouping);
  renderHTML(results,defTagRegex,true,true,2);
  for (const result of results) for (const [i, html] of result.html.entries()) {
    for (const rendered of [html, ...result.htmlExpanded[i]]) {
      const dom = JSDOM.fragment(rendered);
      expect(tags(dom).filter(tag => /#(?:formula|quoted_code|indented_code|code_comment)/.test(tag))).toEqual([]);
      for (const block of dom.querySelectorAll('pre code')) expect(block.textContent).not.toContain('<span');
    }
  }
});

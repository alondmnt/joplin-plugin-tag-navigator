import api from './__mocks__/api';
import { NoteDatabase, processNote } from '../src/db';
import { getTagSettings, invalidateSettingsCache } from '../src/settings';
import { GroupedResult, runSearch } from '../src/search';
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
  const results = await runSearch(db,{query:[[{tag:'#realtag',negated:false}]],filter:'',displayInNote:'false',options:{resultGrouping:grouping}});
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
  const { markdownContext } = require('../src/resultMarkdown');
  const { resultMarkdownContext, normalizeIndentation } = require('../src/search');
  const result = { text: [normalizeIndentation(body.split('\n'), indices)], lineNumbers: [indices] } as GroupedResult;
  resultMarkdownContext.set(result, markdownContext(body));
  const dom = JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]);
  expect(dom.querySelector('pre code').textContent).toContain(codeText);
  expect(dom.querySelector('img')).toBeNull();
  expect(tags(dom)).toEqual(['#real']);
  expect(dom.querySelector('.itags-search-renderedTag').getAttribute('data-line-number')).toBe('2');
});

test('a clipped source math block does not style its contents', () => {
  const { markdownContext } = require('../src/resultMarkdown');
  const { resultMarkdownContext } = require('../src/search');
  const body = '$$\nx + #formula\n$$\n#real';
  const result = { text: ['x + #formula\n$$\n#real'], lineNumbers: [[1, 2, 3]] } as GroupedResult;
  resultMarkdownContext.set(result, markdownContext(body));
  expect(tags(JSDOM.fragment(renderHTML([result], defTagRegex, true, true)[0].html[0]))).toEqual(['#real']);
});

test('backslashes inside inline code do not escape its closing backtick', () => {
  expect(tags(render('code `#inside \\` #outside'))).toEqual(['#outside']);
});

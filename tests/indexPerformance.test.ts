import { groupLines, normalizeIndentation, GroupedResult, runSearch, sortResults } from '../src/search';
import { parseLinkLines } from '../src/parser';
import api from './__mocks__/api';
import { NoteDatabase, processNote } from '../src/db';
import { getTagSettings, invalidateSettingsCache } from '../src/settings';

test('heading grouping preserves headings and unheaded matches', async () => {
  const lines = ['before', '# first', 'body', '## second', 'more', 'end'];
  const result = { lineNumbers: [[0, 2, 3, 5]] } as GroupedResult;
  expect(await groupLines(lines, result, 'heading')).toEqual([[[0], [2], [3, 5]], [-1, 1, 3]]);
});
test('normalization retains hierarchy and closes scopes on unmatched lines', () => {
  const lines = ['  parent', '    ignored', '      child', '  ignored sibling', '    new root', '', '      child 2'];
  expect(normalizeIndentation(lines, [0, 2, 4, 5, 6])).toBe('parent\n    child\nnew root\n\n  child 2');
});
test('large groups do not exceed the argument limit or repeatedly scan headings', async () => {
  const count = 150000;
  const lines = Array.from({ length: count }, () => 'match');
  const result = { lineNumbers: [Array.from({ length: count }, (_, i) => i)] } as GroupedResult;
  const [groups] = await groupLines(lines, result, 'heading');
  expect(groups).toHaveLength(1);
  expect(normalizeIndentation(lines, groups[0]).split('\n')).toHaveLength(count);
});
test('expired links can be inherited again when encountered in a new scope', async () => {
  const lines = ['- [[first]]', '  child', '- [[second]]', '  child', '- [[first]]', '  child'];
  const links = await parseLinkLines(lines.join('\n'), true, true);
  expect(links.filter(link => link.title === 'first').map(link => link.line)).toEqual([0, 1, 4, 5]);
});

test.each([2,0])('runSearch supports 150k matching lines with expansion=%d', async (step) => {
  invalidateSettingsCache();
  const count=150000;
  const note={id:'note1',title:'Test note',parent_id:'folder1',body:Array(count).fill('match #same').join('\n'),markup_language:1,is_conflict:0,updated_time:1,user_updated_time:1,user_created_time:1,created_time:1};
  (api.settings.values as jest.Mock).mockResolvedValue({'itags.todayTag':'#today','itags.monthTag':'#month','itags.weekTag':'#week','itags.contextExpansionStep':step});
  (api.workspace.selectedNote as jest.Mock).mockResolvedValue(note);
  (api.data.get as jest.Mock).mockImplementation(async (path)=>path[0]==='notes'?{...note}:{title:'Test Folder'});
  const db=new NoteDatabase();
  await processNote(db,note,await getTagSettings());
  expect(db.searchBy('tag','#same',false)[note.id].size).toBe(count);
  const result=await runSearch(db,{query:[[{tag:'#same',negated:false}]],filter:'',displayInNote:'false'});
  expect(result[0].text[0].split('\n')).toHaveLength(count);
});

test('sortResults handles large tied sections and result groups', async () => {
  const large = Array.from({length: 150000}, (_, i) => i + 5);
  const first = {externalId:'first', title:'same', color:'', lineNumbers:[large, [1]], tags:[[], []], text:['a','b'], html:['a','b']} as GroupedResult;
  const second = {externalId:'second', title:'same', color:'', lineNumbers:[[0]], tags:[[]], text:['c'], html:['c']} as GroupedResult;
  const settings = await getTagSettings();
  const defaults = {resultSort:'title', resultOrder:'asc'};
  // Force the result tie-breaker to compare a large section.
  expect(sortResults([first, second], {sortBy:'title',sortOrder:'asc'},settings,defaults)[0]).toBe(second);
  sortResults([first], {sortBy:'#custom',sortOrder:'asc'},settings,defaults);
  expect(first.lineNumbers[0]).toEqual([1]);
});

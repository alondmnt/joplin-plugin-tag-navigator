import { groupLines, normalizeIndentation, GroupedResult } from '../src/search';
import { parseLinkLines } from '../src/parser';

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

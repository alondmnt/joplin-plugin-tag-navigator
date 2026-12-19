import { loadQuery } from '../src/searchPanel';
import { queryStart, queryEnd } from '../src/settings';
import { isFilterRegexSafe } from '../src/utils';

const condition = { tag: '#work', negated: false };
const load = (query: any, filter = '') => loadQuery({
  body: queryStart + JSON.stringify({ query, filter, displayInNote: 'table' }) + queryEnd,
});

test('valid saved query remains executable', () => {
  expect(load([[condition]], 'hello').displayInNote).toBe('table');
});
test.each([
  [Array.from({ length: 51 }, () => [condition])],
  [[Array.from({ length: 101 }, () => condition)]],
  [[[{ tag: '#' + 'x'.repeat(201), negated: false }]]],
])('oversized saved query is disabled', query => {
  expect(load(query).displayInNote).toBe('false');
});
test('oversized saved filter is disabled', () => {
  expect(load([[condition]], 'x'.repeat(1001)).displayInNote).toBe('false');
});
test.each(['(a+)+$', '(a|aa)*$', '(a?){100}', 'a+a+a+$', '(a)\\1', '(?=a)'])(
  'rejects unsafe synchronous filter %s', pattern => expect(isFilterRegexSafe(pattern)).toBe(false)
);
test.each(['word', 'foo.*bar', '\\d+', '^foo|bar$'])(
  'allows simple filter %s', pattern => expect(isFilterRegexSafe(pattern)).toBe(true)
);

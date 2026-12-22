import api from './__mocks__/api';
import { validatePanelMessage } from '../src/validation';
import { loadQuery, saveQuery } from '../src/searchPanel';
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

test('interactive query accepted by validator can be saved and reopened', async () => {
  const query = [Array.from({length: 100}, (_, i) => ({ tag: '#project-' + String(i).padStart(3,'0') + 'x'.repeat(30), negated: false }))];
  const message = validatePanelMessage({ name: 'saveQuery', query: JSON.stringify(query), filter: 'note' });
  const note = { id: 'view', body: 'notes here' };
  api.workspace.selectedNote.mockResolvedValue(note);
  const body = await saveQuery({ query: message.query, filter: message.filter, displayInNote: 'table', mode: 'dnf' });
  expect(body.length).toBeGreaterThan(10000);
  expect(api.data.put).toHaveBeenCalledWith(['notes','view'], null, {body});
  expect(loadQuery({body}).displayInNote).toBe('table');
  expect(loadQuery({body}).query).toEqual(query);
});

test('compact query size is still bounded even inside a valid envelope', async () => {
  const query = [Array.from({length: 70}, (_, i) => ({ tag: '#' + i + 'x'.repeat(150), negated: false }))];
  expect(load(query).displayInNote).toBe('false');
  api.data.put.mockClear();
  api.workspace.selectedNote.mockResolvedValue({ id: 'view', body: 'notes here' });
  await expect(saveQuery({ query, filter: '', displayInNote: 'table' })).rejects.toThrow('maximum length');
  expect(api.data.put).not.toHaveBeenCalled();
});
test('oversized saved record envelope is disabled', () => {
  const json = JSON.stringify({ query: [[condition]], filter: '', displayInNote: 'table' });
  const body = (size: number) => queryStart + json.padEnd(size, ' ') + queryEnd;
  expect(loadQuery({body: body(65536)}).displayInNote).toBe('table');
  expect(loadQuery({body: body(65537)}).displayInNote).toBe('false');
});

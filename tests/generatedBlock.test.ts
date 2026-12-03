import api from './__mocks__/api';
import { removeResults, withGeneratedBlock } from '../src/noteView';
import { resultsStart, resultsEnd } from '../src/settings';

const old = resultsStart + 'old' + resultsEnd;
const body = 'before\n\n' + old + '\nafter';
beforeEach(() => jest.resetAllMocks());

test('replaces literal text and preserves surrounding prose', () => {
  expect(withGeneratedBlock(body, '$&', 'before')).toBe('before\n\n$&\nafter');
});
test.each([old + old, resultsEnd + resultsStart, resultsStart, resultsEnd])('preserves ambiguous markers', text => {
  expect(withGeneratedBlock(text, '', 'before')).toBe(text);
});
test('a concurrent edit cancels removal', async () => {
  api.data.get.mockResolvedValue({ body: body + 'edited' });
  await removeResults({ id: 'view', body });
  expect(api.data.put).not.toHaveBeenCalled();
});
test('a switched editor receives no update', async () => {
  api.data.get.mockResolvedValue({ body });
  api.workspace.selectedNote.mockResolvedValue({ id: 'other' });
  await removeResults({ id: 'view', body });
  expect(api.data.put).toHaveBeenCalledWith(['notes', 'view'], null, { body: 'before\n\n\nafter' });
  expect(api.commands.execute).not.toHaveBeenCalled();
});

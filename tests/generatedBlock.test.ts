import api from './__mocks__/api';
import { NoteDatabase, processNote } from '../src/db';
import { displayResultsInNote, removeResults, withGeneratedBlock } from '../src/noteView';
import { getNoteViewSettings, getResultSettings, getTagSettings, queryStart, queryEnd, resultsStart, resultsEnd } from '../src/settings';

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

test.each([
  [resultsStart, resultsEnd],
  [queryStart, queryEnd],
])('a view can refresh twice and be removed when a result quotes %s', async (start, end) => {
  api.settings.values.mockResolvedValue({ 'itags.todayTag': '', 'itags.monthTag': '', 'itags.weekTag': '' });
  const query = { query: [[{ tag: '#work', negated: false }]], filter: '', displayInNote: 'list' };
  const original = queryStart + JSON.stringify(query) + queryEnd + '\nMy conclusion';
  const view = { id: 'view', body: original, parent_id: 'folder', share_id: '', is_shared: 0 };
  const source = {
    id: 'source', title: 'Guide to ' + start + ' and ' + end, body: 'First draft #work',
    parent_id: 'folder', updated_time: 1, markup_language: 1, is_conflict: 0,
  };
  api.data.get.mockImplementation(async ([kind, id]) => {
    if (kind === 'folders') return { title: 'Folder', parent_id: '', share_id: '' };
    return id === view.id ? { ...view } : { ...source };
  });
  api.data.put.mockImplementation(async (_path, _query, changes) => { view.body = changes.body; });
  const db = new NoteDatabase();
  const tags = await getTagSettings();
  const settings = await getNoteViewSettings();
  const results = await getResultSettings();

  for (const text of ['First draft #work', 'Second draft #work']) {
    source.body = text;
    await processNote(db, { ...source }, tags);
    await displayResultsInNote(db, { ...view }, tags, settings, results);
    expect(view.body).toContain(text);
  }
  expect(view.body).toContain('Guide to &lt;' + start.slice(1) + ' and &lt;' + end.slice(1));
  for (const marker of [resultsStart, resultsEnd, queryStart, queryEnd]) {
    expect(view.body.split(marker)).toHaveLength(2);
  }
  await removeResults({ ...view });
  expect(view.body).toBe(original);
});

import api from './__mocks__/api';
import { DatabaseManager, NoteDatabase, processNote } from '../src/db';
import { displayInAllNotes, displayResultsInNote } from '../src/noteView';
import { notebookShare } from '../src/viewSharing';
import { getTagSettings, getNoteViewSettings, getResultSettings, queryStart, queryEnd, resultsStart, resultsEnd } from '../src/settings';

beforeEach(() => {
  jest.resetAllMocks();
  DatabaseManager.clearDatabase();
  api.settings.values.mockResolvedValue({ 'itags.todayTag': '', 'itags.monthTag': '', 'itags.weekTag': '', 'itags.nestedTags': true });
});

/** Exercise the real index, saved-query reader, renderer and Data API write boundary together. */
async function refresh(display: string, share: string, published = 0, move = false) {
  const query = { query: [[{ tag: '#work', negated: false }]], filter: '', displayInNote: display };
  const body = queryStart + JSON.stringify(query) + queryEnd + resultsStart + 'stale result' + resultsEnd;
  const target = { id: 'view', body, share_id: share, parent_id: share || 'personal', is_shared: published };
  const notes = Object.fromEntries(['team', 'other', 'personal'].map(folder => [folder, {
    id: folder, parent_id: folder, share_id: folder === 'personal' ? '' : folder, title: folder + ' title',
    body: '- [ ] ' + folder + ' text #work #constructor=example', updated_time: 1, markup_language: 1, is_conflict: 0,
  }]));
  api.data.get.mockImplementation(async ([kind, id], options) => {
    if (kind === 'folders') return { title: id, parent_id: '', share_id: id === 'personal' ? '' : id };
    if (id === 'view') return move && options.fields.includes('body') ? { ...target, parent_id: 'other' } : { ...target };
    return { ...notes[id] };
  });
  const db = DatabaseManager.getDatabase();
  const tags = await getTagSettings();
  for (const note of Object.values(notes)) await processNote(db, note, tags);
  await displayResultsInNote(db, target, tags, await getNoteViewSettings(), await getResultSettings());
  return api.data.put.mock.calls[0]?.[2].body;
}

test.each(['list', 'table', 'kanban'])('a shared %s writes only same-share results', async view => {
  const body = await refresh(view, 'team');
  expect(body).toContain('team title');
  if (view === 'table') expect(body).toContain('| Example |');
  for (const value of ['other title', 'personal title', ':/personal', ':/other', 'stale result']) {
    expect(body).not.toContain(value);
  }
});
test('a personal view still searches across notebooks', async () => {
  expect(await refresh('list', '')).toContain('personal text');
});
test('a published destination keeps its existing body', async () => {
  expect(await refresh('list', 'team', 1)).toBeUndefined();
});
test('moving the destination during rendering cancels the write', async () => {
  expect(await refresh('list', 'team', 0, true)).toBeUndefined();
});

test.each([
  Object.assign(new Error('missing folder'), { httpCode: 404 }),
  new Error('Not Found'),
  'Error: Not Found (Calling api.joplin.data.get) (Calling api.joplin.data.get)',
])('a missing ancestor skips only its own view', async missingFolder => {
  const db = new NoteDatabase();
  jest.spyOn(db, 'getResultNotes').mockReturnValue(['first', 'second']);
  const query = { query: [[{ tag: '#work', negated: false }]], filter: '', displayInNote: 'list' };
  const savedQuery = queryStart + JSON.stringify(query) + queryEnd;
  const body = savedQuery + resultsStart + 'old results' + resultsEnd;
  api.data.get.mockImplementation(async ([kind, id]) => {
    if (kind === 'notes') return { id, body, parent_id: id, share_id: '', is_shared: 0 };
    if (id === 'missing') throw missingFolder;
    return { parent_id: id === 'first' ? 'missing' : '', share_id: '' };
  });

  await displayInAllNotes(db);
  expect(api.data.put.mock.calls).toEqual([[['notes', 'second'], null, { body: savedQuery }]]);
});

test('unexpected folder lookup errors remain visible', async () => {
  const error = new Error('Database is busy');
  api.data.get.mockRejectedValue(error);
  await expect(notebookShare({ parent_id: 'folder', share_id: '' })).rejects.toBe(error);
});

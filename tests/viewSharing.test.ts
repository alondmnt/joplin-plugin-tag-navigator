import api from './__mocks__/api';
import { DatabaseManager, processNote } from '../src/db';
import { displayResultsInNote } from '../src/noteView';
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

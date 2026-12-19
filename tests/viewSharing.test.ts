import api from './__mocks__/api';
import { DatabaseManager, NoteDatabase, processNote } from '../src/db';
import { displayInAllNotes, displayResultsInNote } from '../src/noteView';
import { notebookShare } from '../src/viewSharing';
import { getTagSettings, getNoteViewSettings, getResultSettings, invalidateSettingsCache, queryStart, queryEnd, resultsStart, resultsEnd } from '../src/settings';

beforeEach(() => {
  jest.resetAllMocks();
  invalidateSettingsCache();
  DatabaseManager.clearDatabase();
  api.settings.values.mockResolvedValue({ 'itags.todayTag': '', 'itags.monthTag': '', 'itags.weekTag': '', 'itags.nestedTags': true });
});

/** Exercise the real index, saved-query reader, renderer and Data API write boundary together. */
async function refresh(display: string, share: string, published = 0, move = false, reindex = false) {
  const query = { query: [[{ tag: '#work', negated: false }]], filter: '', displayInNote: display };
  const body = queryStart + JSON.stringify(query) + queryEnd + resultsStart + 'stale result' + resultsEnd;
  const target = { id: 'view', body, share_id: share, parent_id: share || 'personal', is_shared: published };
  const notes = Object.fromEntries(['team', 'other', 'personal'].map(folder => [folder, {
    id: folder, parent_id: folder, share_id: folder === 'personal' ? '' : folder, title: folder + ' title',
    body: '- [ ] ' + folder + ' text #work #constructor=example', updated_time: 1, markup_language: 1, is_conflict: 0,
  }]));
  api.data.get.mockImplementation(async ([kind, id], options) => {
    if (kind === 'folders') {
      if (reindex && id === 'team' && options.fields.includes('title')) {
        await processNote(db, { ...notes.team, body: '#work #private=secret', updated_time: 2 }, tags);
      }
      return { title: id, parent_id: '', share_id: id === 'personal' ? '' : id };
    }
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
  expect(api.views.dialogs.showMessageBox).not.toHaveBeenCalled();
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

test('a missing ancestor during full-path rendering leaves the first view intact and refreshes the next', async () => {
  api.settings.values.mockResolvedValue({
    'itags.todayTag': '', 'itags.monthTag': '', 'itags.weekTag': '', 'itags.tableNotebookPath': true,
  });
  const db = new NoteDatabase();
  const tags = await getTagSettings();
  const views = ['first', 'second'];
  jest.spyOn(db, 'getResultNotes').mockReturnValue(views);
  const notes = new Map();
  for (const id of views) {
    const query = { query: [[{ tag: '#' + id, negated: false }]], filter: '', displayInNote: 'table' };
    const body = queryStart + JSON.stringify(query) + queryEnd + resultsStart + 'old results' + resultsEnd;
    notes.set(id, { id, body, parent_id: 'team', share_id: 'team', is_shared: 0 });
    const source = {
      id: id + '-source', title: id + ' source', body: 'Paragraph #' + id, parent_id: id + '-leaf',
      share_id: 'team', updated_time: 1, markup_language: 1, is_conflict: 0,
    };
    notes.set(source.id, source);
    await processNote(db, { ...source }, tags);
  }
  api.data.get.mockImplementation(async ([kind, id], { fields }) => {
    if (kind === 'notes') return { ...notes.get(id) };
    // Sharing metadata was available. The ancestor disappears during the later title lookup.
    if (id === 'first-parent' && fields.includes('title')) throw new Error('Not Found');
    return { title: id, parent_id: id.endsWith('-leaf') ? id.replace('-leaf', '-parent') : '', share_id: 'team' };
  });

  await displayInAllNotes(db);
  expect(api.data.put.mock.calls).toEqual([[
    ['notes', 'second'], null, { body: expect.stringContaining('/second-parent/second-leaf/') },
  ]]);
});

test.each(['list', 'table', 'kanban'])('reindex during shared %s rendering aborts the write', async view => {
  expect(await refresh(view, 'team', 0, false, true)).toBeUndefined();
  expect(api.data.put).not.toHaveBeenCalled();
});

test('reindex before live source read should not publish a private prior color', async () => {
  api.settings.values.mockResolvedValue({'itags.todayTag':'','itags.monthTag':'','itags.weekTag':'','itags.nestedTags':true,'itags.noteViewColorTitles':true});
  const query = {query:[[{tag:'#work',negated:false}]],filter:'',displayInNote:'list'};
  const target = {id:'view',body:queryStart+JSON.stringify(query)+queryEnd+resultsStart+'stale'+resultsEnd, share_id:'team',parent_id:'team',is_shared:0};
  const db=new NoteDatabase();
  const tags=await getTagSettings();
  const original = {id:'source', title:'private', body:'old #work #color=private-secret', parent_id:'personal', share_id:'',updated_time:1,markup_language:1,is_conflict:0};
  const current = {...original,title:'shared',body:'new #work',parent_id:'team',share_id:'team',updated_time:2};
  await processNote(db, original, tags);
  let moved=false;
  api.data.get.mockImplementation(async ([kind,id],options)=>{
    if(kind==='folders') return {title:id,parent_id:'',share_id:id==='team'?'team':''};
    if(id==='view') return {...target};
    if(!moved){moved=true; await processNote(db,current,tags);}
    return {...current};
  });
  await displayResultsInNote(db,target,tags,await getNoteViewSettings(),await getResultSettings());
  expect(moved).toBe(true);
  expect(api.data.put).not.toHaveBeenCalled();
  // An unchanged fresh search should render only the current shared source.
  await displayResultsInNote(db,target,tags,await getNoteViewSettings(),await getResultSettings());
  expect(api.data.put.mock.calls[0][2].body).toContain('new #work');
  expect(api.data.put.mock.calls[0][2].body).not.toContain('private-secret');
});

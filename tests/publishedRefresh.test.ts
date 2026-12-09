import api from './__mocks__/api';
import { queryStart, queryEnd, resultsStart, resultsEnd } from '../src/settings';
import '../src/index';

test('only an explicit refresh can approve one update to a published note', async () => {
  const query = [[{ tag: '#work', negated: false }]];
  const stale = resultsStart + 'previous results' + resultsEnd;
  const common = { parent_id: 'folder', share_id: '', markup_language: 1, is_conflict: 0, updated_time: 1 };
  const view = { ...common, id: 'view', title: 'Report', is_shared: 1,
    body: queryStart + JSON.stringify({ query, filter: '', displayInNote: 'list' }) + queryEnd + stale };
  const source = { ...common, id: 'source', title: 'Private note', is_shared: 0, body: 'First paragraph #work' };
  api.versionInfo.mockResolvedValue({ platform: 'desktop' });
  api.settings.values.mockResolvedValue({ 'itags.todayTag': '', 'itags.weekTag': '', 'itags.monthTag': '' });
  api.workspace.selectedNote.mockImplementation(async () => ({ ...view }));
  api.views.panels.create.mockImplementation(async id => id);
  api.data.get.mockImplementation(async ([kind, id]) => {
    if (kind === 'folders') return { parent_id: '', share_id: '', title: 'Folder' };
    if (!id) return { items: [{ ...source }, { ...view }], has_more: false };
    return id === view.id ? { ...view } : { ...source };
  });
  api.data.put.mockImplementation(async ([, id], _, { body }) => {
    expect(id).toBe(view.id);
    view.body = body;
  });
  await api.plugins.register.mock.calls[0][0].onStart();
  api.commands.execute.mockImplementation(async (name, ...args) =>
    api.commands.register.mock.calls.find(([cmd]) => cmd.name === name)?.[0].execute(...args));

  await api.commands.execute('itags.loadQuery');
  const onMessage = api.views.panels.onMessage.mock.calls.find(([panel]) => panel === 'itags.searchPanel')[1];
  await onMessage({ name: 'saveQuery', query: JSON.stringify(query), filter: 'paragraph' });
  expect(view.body).toContain('"filter": "paragraph"');
  expect(view.body).toContain(stale);
  expect(api.views.dialogs.showMessageBox).not.toHaveBeenCalled();

  const prompt = api.views.dialogs.showMessageBox;
  prompt.mockResolvedValueOnce(1);
  await api.commands.execute('itags.refreshNoteView');
  expect(view.body).toContain(stale);
  expect(prompt).toHaveBeenCalledWith(expect.stringContaining('may publish text from private notes'));

  prompt.mockResolvedValueOnce(0);
  await api.commands.execute('itags.refreshNoteView');
  expect(view.body).toContain('First paragraph');
  expect(view.body).not.toContain(stale);

  source.body = 'Second paragraph #work';
  prompt.mockResolvedValueOnce(1);
  await api.commands.execute('itags.refreshNoteView');
  expect(view.body).toContain('First paragraph');
  expect(prompt).toHaveBeenCalledTimes(3);

  // The publication status can change while the confirmation is open.
  prompt.mockImplementationOnce(async () => {
    view.is_shared = 0;
    return 0;
  });
  await api.commands.execute('itags.refreshNoteView');
  expect(view.body).toContain('First paragraph');
  expect(view.body).not.toContain('Second paragraph');
});

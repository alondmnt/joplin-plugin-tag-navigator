import api from './__mocks__/api';
import { queryStart, queryEnd, resultsStart, resultsEnd } from '../src/settings';
import '../src/index';

/** Create a saved table query for the panel or the generated view. */
function savedQuery(tag: string): string {
  return queryStart + JSON.stringify({
    query: [[{ tag, negated: false }]], filter: '', displayInNote: 'table',
  }) + queryEnd;
}

test('post-sync refresh continues past a missing panel ancestor and propagates unexpected errors', async () => {
  api.settings.values.mockResolvedValue({
    'itags.todayTag': '', 'itags.weekTag': '', 'itags.monthTag': '', 'itags.tableNotebookPath': true,
  });
  api.settings.value.mockImplementation(async key =>
    ['itags.updateAfterSync', 'itags.periodicNoteUpdate'].includes(key));
  api.workspace.selectedNote.mockImplementation(async () => ({ id: 'panel-query', body: savedQuery('#panel') }));

  const common = { markup_language: 1, is_conflict: 0, updated_time: 1, is_shared: 0, share_id: '' };
  const source = { ...common, id: 'source', title: 'Source', parent_id: 'leaf', body: '#panel' };
  const view = {
    ...common, id: 'view', title: 'View', parent_id: 'healthy',
    body: savedQuery('#other') + resultsStart + 'old results' + resultsEnd,
  };
  let ancestorError = new Error('Not Found');
  api.data.get.mockImplementation(async ([kind, id]) => {
    if (kind === 'notes') {
      if (!id) return { items: [{ ...source }, { ...view }], has_more: false };
      return id === source.id ? { ...source } : { ...view };
    }
    if (id === 'ancestor') throw ancestorError;
    return { title: id, parent_id: id === 'leaf' ? 'ancestor' : '', share_id: '' };
  });

  await api.plugins.register.mock.calls[0][0].onStart();
  const loadQuery = api.commands.register.mock.calls.find(([cmd]) => cmd.name === 'itags.loadQuery')[0];
  await loadQuery.execute();
  const onSyncComplete = api.workspace.onSyncComplete.mock.calls[0][0];
  await onSyncComplete();
  expect(api.data.get).toHaveBeenCalledWith(['folders', 'ancestor'], { fields: ['title', 'parent_id'] });
  expect(api.data.put.mock.calls).toEqual([[['notes', 'view'], null, { body: savedQuery('#other') }]]);

  ancestorError = new Error('Database is busy');
  await expect(onSyncComplete()).rejects.toBe(ancestorError);
});

import { buildTable } from '../src/noteView';
import { QueryRecord } from '../src/searchPanel';
import { NoteViewSettings, TagSettings } from '../src/settings';

const { JSDOM } = require('jsdom');
const md = require('markdown-it')();

test.each(['Country', 'A|B|C', 'A\\|B', 'C:\\Notes', 'A\\', 'A\\\\B', 'A\\*B'])(
  'preserves the renamed header %s and the next column', async display => {
    const query = { options: { includeCols: 'title:' + display + ',line:Line' } } as QueryRecord;
    const [table] = await buildTable([], {}, query, { spaceReplace: '_' } as TagSettings, {} as NoteViewSettings);
    const headers = JSDOM.fragment(md.render(table)).querySelectorAll('th');
    expect([...headers].map(cell => cell.textContent)).toEqual([display, 'Line']);
  },
);

test('line column handles an exceptionally large unsorted group', async () => {
  const result = {
    title: 'Large note', externalId: 'note', columns: { '#tag': '#tag' },
    lineNumbers: [Array.from({ length: 150000 }, (_, i) => 150005 - i)],
  };
  const query = { options: { includeCols: 'title,line' } } as QueryRecord;
  const [table] = await buildTable([result as any], {}, query, { spaceReplace: '_' } as TagSettings, {} as NoteViewSettings);
  expect(JSDOM.fragment(md.render(table)).querySelector('tbody td:last-child').textContent).toBe('7');
});

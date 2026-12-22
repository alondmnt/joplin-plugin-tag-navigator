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

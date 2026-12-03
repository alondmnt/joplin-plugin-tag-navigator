import { resolveResultLink } from '../src/searchPanel';
import { NoteDatabase } from '../src/db';
const db = new NoteDatabase();
const id = 'b'.repeat(32);
jest.spyOn(db, 'getNoteId').mockImplementation(title => title === 'Weekly review' ? id : undefined);

test.each([':/' + id, ':/' + id + '#heading', 'https://example.org/a?q=1', 'mailto:reader@example.org'])(
  'dispatches an approved item destination', href => {
    expect(resolveResultLink(href, db)).toMatchObject({ command: 'openItem', target: href });
  });
test('resolves an encoded wiki title locally', () => {
  expect(resolveResultLink('Weekly%20review', db)).toMatchObject({ command: 'openNote', target: id });
});
test.each(['file:///document', 'unknown:thing', '//example.org', '', 'Missing title'])(
  'ignores unsupported or unresolved destinations', href => expect(resolveResultLink(href, db)).toBeNull());

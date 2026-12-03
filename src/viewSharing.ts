import joplin from 'api';

/** Rendering must stop when the reader cannot establish the destination or source scope. */
export class ViewScopeError extends Error {}

/** Read fresh notebook ancestry, including parents whose share has not yet propagated. */
export async function notebookShare(note: { parent_id?: string, share_id?: string }): Promise<string> {
  if (!note?.parent_id || typeof note.share_id !== 'string') {
    throw new ViewScopeError('The note’s sharing information is unavailable.');
  }
  let folderId = note.parent_id;
  const seen = new Set<string>();
  while (folderId) {
    if (seen.has(folderId)) throw new ViewScopeError('The notebook hierarchy is inconsistent.');
    seen.add(folderId);
    const folder = await joplin.data.get(['folders', folderId], { fields: ['parent_id', 'share_id'] });
    if (typeof folder?.parent_id !== 'string' || folder.share_id !== note.share_id) {
      throw new ViewScopeError('The note and its notebooks have inconsistent sharing information.');
    }
    folderId = folder.parent_id;
  }
  return note.share_id;
}

/** Check direct publication separately from notebook sharing. */
export async function destinationShare(note: { is_shared?: number, share_id?: string, parent_id?: string }): Promise<string> {
  if (note?.is_shared !== 0) throw new ViewScopeError('The note is published or its publication status is unavailable.');
  return notebookShare(note);
}

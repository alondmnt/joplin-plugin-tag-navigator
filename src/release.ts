export const RELEASE_NOTES = {
    version: "v2.13.1",
    notes: `- fixed: generated views in shared notebooks only include results from the same share
- fixed: notes published by link keep their results until you choose 'Note view: Refresh' and confirm
- fixed: refreshing a view preserves text around the results and skips the update if it detects an edit
- fixed: heading links in search results open in the source note
- improved: notes with many front matter fields use less memory during indexing
`};

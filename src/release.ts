export const RELEASE_NOTES = {
    version: "v2.13.0",
    notes: `- added: 'Tag conversion exclusion regex' - exclude full inline tags from conversion and tracking in both directions
- added: 'Expand tags during conversion' - turn off inferred parent tags and bare value keys for inline → Joplin conversion (enabled by default)
- fixed: Created / Modified sorting follows the dates shown in Joplin, including in kanban views
- fixed: 'Replace date tags in current lines' keeps the cursor attached to the surrounding text as dates change length
- fixed: converting Joplin tags to inline tags preserves recognised prefixes and avoids duplicate tags
- fixed: tracked removal preserves longer tag names and still-assigned parents; tag lists handle alternative prefixes and a 'List prefix' without trailing whitespace
`};

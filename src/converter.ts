import joplin from 'api';
import { parseTagsFromFrontMatter, parseTagsLines, TagParseOptions } from './parser';
import { formatInlineTag, InlineTagSettings, isRegexSafe } from './utils';
import { ConversionSettings, TagSettings, getConversionSettings, getTagSettings } from './settings';
import { isNotebookAllowed } from './db';
import { clearObjectReferences, clearApiResponse } from './memory';
import {
  saveTagConversionData,
  getTagConversionData,
  computeTagDiff,
  removeJoplinTags,
  getAllTags,
  removeInlineTags,
  addInlineTags,
  hasExistingTagLines,
  isTagListLine,
  filterTagListLines,
  formatTagList,
  separateTagListPrefix,
  setsEqual
} from './tracker';

/**
 * Extracts inline tags from a note's content
 * @param noteBody - The note content
 * @param tagSettings - Tag settings for parsing
 * @param options - Occurrence filtering and expansion controls
 * @returns Array of inline tag names (without prefix)
 */
export function extractInlineTags(noteBody: string, tagSettings: TagSettings, options: TagParseOptions = {}): string[] {
  const frontMatterTags = parseTagsFromFrontMatter(noteBody, tagSettings, options);
  const bodyTags = parseTagsLines(noteBody, tagSettings, options);
  
  const allTags = [...frontMatterTags, ...bodyTags]
    .map(tag => (tag.tag.startsWith(tagSettings.tagPrefix)
        ? tag.tag.slice(tagSettings.tagPrefix.length) : tag.tag)
      .replace(RegExp(tagSettings.spaceReplace, 'g'), ' '))
    .filter(tag => tag.length > 0);
  
  // Remove duplicates
  return allTags.filter((tag, index, self) => self.indexOf(tag) === index);
}

/** Validates exclusions before conversion; invalid settings never fall back to managing all tags. */
async function conversionFilter(settings: ConversionSettings): Promise<((tag: string) => boolean) | null> {
  if (!settings.conversionExcludeRegex) return () => true;
  try {
    if (!isRegexSafe(settings.conversionExcludeRegex)) throw new Error('Unsafe regex');
    const regex = new RegExp(settings.conversionExcludeRegex, 'i');
    return tag => !regex.test(tag.trim());
  } catch {
    const message = 'Invalid tag conversion exclusion regex. Conversion cancelled.';
    try {
      await joplin.views.dialogs.showToast({ message });
    } catch {
      // Older supported Joplin clients do not expose the toast API.
      await joplin.views.dialogs.showMessageBox(message);
    }
    return null;
  }
}

/**
 * Converts all inline tags in notes to Joplin tags
 * Processes notes in batches to avoid memory issues
 */
export async function convertAllNotesToJoplinTags(): Promise<void> {
  const tagSettings = await getTagSettings();
  const conversionSettings = await getConversionSettings();
  if (!await conversionFilter(conversionSettings)) return;

  let allTags = await getAllTags();

  // Get all notes
  let hasMore = true;
  let page = 0;
  while (hasMore) {
    const notes = await joplin.data.get(['notes'], {
      fields: ['id', 'body', 'markup_language', 'parent_id'],
      limit: 50,
      page: page++,
    });
    hasMore = notes.has_more;

    // Process the notes synchronously to avoid issues
    for (let note of notes.items) {
      if (tagSettings.ignoreHtmlNotes && (note.markup_language === 2)) {
        note = clearObjectReferences(note);
        continue;
      }
      if (!isNotebookAllowed(note.parent_id, tagSettings)) {
        note = clearObjectReferences(note);
        continue;
      }
      try {
        await convertNoteToJoplinTags(note, tagSettings, conversionSettings, allTags);
      } catch (error) {
        console.error(`Error converting note ${note.id} to tags: ${error}`);
      }
      note = clearObjectReferences(note);
    }
    // Clear the API response to prevent memory leaks
    clearApiResponse(notes);
  }
  allTags = clearObjectReferences(allTags);
}

/**
 * Converts all Joplin tags to inline tags in notes
 * @param conversionSettings - The settings for the conversion
 */
export async function convertAllNotesToInlineTags(
  conversionSettings: ConversionSettings
): Promise<void> {
  const ignoreHtmlNotes = true;
  const tagSettings = await getTagSettings();
  if (!await conversionFilter(conversionSettings)) return;
  
  // Get all notes
  let hasMore = true;
  let page = 0;
  while (hasMore) {
    const notes = await joplin.data.get(['notes'], {
      fields: ['id', 'body', 'markup_language', 'parent_id'],
      limit: 50,
      page: page++,
    });
    hasMore = notes.has_more;

    // Process the notes synchronously to avoid issues
    for (let note of notes.items) {
      if (ignoreHtmlNotes && (note.markup_language === 2)) {
        note = clearObjectReferences(note);
        continue;
      }
      if (!isNotebookAllowed(note.parent_id, tagSettings)) {
        note = clearObjectReferences(note);
        continue;
      }
      await convertNoteToInlineTags(note, conversionSettings, tagSettings);
      note = clearObjectReferences(note);
    }
    // Clear the API response to prevent memory leaks
    clearApiResponse(notes);
  }
}

/**
 * Converts inline tags in a single note to Joplin tags
 * @param note - The note to process
 * @param tagSettings - Settings for tag processing
 * @param conversionSettings - Settings for conversion
 * @param allTags - All tags in the database
 */
export async function convertNoteToJoplinTags(
  note: { id: string; body: string; markup_language: number }, 
  tagSettings: TagSettings,
  conversionSettings: ConversionSettings,
  allTags?: { id: string; title: string }[]
): Promise<void> {

  const includeTag = await conversionFilter(conversionSettings);
  if (!includeTag) return;
  // Parse all inline tags from the note
  const currentInlineTags = extractInlineTags(note.body, tagSettings, {
    includeTag, expandTags: conversionSettings.conversionExpandTags,
  })
    .filter(tag => includeTag(formatInlineTag(tag, tagSettings)));
  // Excluding a raw occurrence also protects its currently resolved family.
  const excludedTags = new Set(conversionSettings.conversionExcludeRegex
    ? extractInlineTags(note.body, tagSettings, { includeTag: tag => !includeTag(tag) }) : []);
  const managedTag = (tag: string) => includeTag(formatInlineTag(tag, tagSettings))
    && (!excludedTags.has(tag) || currentInlineTags.includes(tag));

  let tagsToAdd = currentInlineTags;
  let tagsToRemove: string[] = [];

  if (conversionSettings.enableTagTracking) {
    // Get previous conversion data
    const previousData = await getTagConversionData(note.id);

    if (currentInlineTags.length === 0) {
      // If no inline tags, only clean up previously converted tags if any
      const previousTags = previousData ? previousData.joplinTags.filter(managedTag) : [];
      if (previousTags.length > 0) {
        await removeJoplinTags(note.id, previousTags);
        await saveTagConversionData(note.id, {
          joplinTags: [], // No more inline tags to track
          inlineTags: [], // Initialize inline tags tracking
          lastUpdated: Date.now()
        });
      }
      return;
    }

    // Get current Joplin tags
    let noteTags = await joplin.data.get(['notes', note.id, 'tags'], { fields: ['id', 'title'] });
    const noteTagNames = noteTags.items.map(tag => tag.title);
    clearApiResponse(noteTags); // Clear immediately after extracting data

    if (previousData) {
      // Compute diff based on previous conversion
      const diff = computeTagDiff(currentInlineTags, previousData.joplinTags.filter(managedTag));
      tagsToAdd = diff.toAdd.filter(tag => !noteTagNames.includes(tag));
      tagsToRemove = diff.toRemove;

    } else {
      // No previous data - add all current inline tags (except those already in Joplin)
      tagsToAdd = currentInlineTags.filter(tag => !noteTagNames.includes(tag));
      tagsToRemove = [];
    }

    // Remove old Joplin tags that are no longer in inline tags
    if (tagsToRemove.length > 0) {
      await removeJoplinTags(note.id, tagsToRemove);
    }

  } else {
    // Simple mode: just get current Joplin tags and filter out existing ones
    let noteTags = await joplin.data.get(['notes', note.id, 'tags'], { fields: ['id', 'title'] });
    const noteTagNames = noteTags.items.map(tag => tag.title);
    tagsToAdd = currentInlineTags.filter(tag => !noteTagNames.includes(tag));
    clearApiResponse(noteTags); // Clear API response
  }

  // Add new Joplin tags
  if (tagsToAdd.length > 0) {
    // Get the existing tags
    if (!allTags) {
      allTags = await getAllTags();
    }
    const allTagNamesSet = new Set(allTags.map(tag => tag.title));

    // Create the tags that don't exist
    const tagsToAddSet = new Set(tagsToAdd);
    const curTags = allTags.filter(tag => tagsToAddSet.has(tag.title));
    const newTags = tagsToAdd.filter(tag => !allTagNamesSet.has(tag));

    for (const tag of newTags) {
      const newTag = await joplin.data.post(['tags'], null, { title: tag });
      // Add the tag to allTags
      allTags.push({ id: newTag.id, title: tag });
      // Update the note tags
      await joplin.data.post(['tags', newTag.id, 'notes'], null, {
        id: note.id
      });
    }

    for (const tag of curTags) {
      // Update the note tags
      await joplin.data.post(['tags', tag.id, 'notes'], null, {
        id: note.id
      });
    }
    
    // Clear Sets
    allTagNamesSet.clear();
    tagsToAddSet.clear();
  }

  // Save conversion data only if tags have actually changed
  if (conversionSettings.enableTagTracking) {
    const existingData = await getTagConversionData(note.id);
    // Check both fields: legacy data (pre-fix) may have stale inlineTags that
    // need migrating even when joplinTags hasn't changed.
    if (!existingData
        || !setsEqual(currentInlineTags, existingData.joplinTags)
        || !setsEqual(currentInlineTags, existingData.inlineTags)) {
      await saveTagConversionData(note.id, {
        joplinTags: currentInlineTags,
        // Track inline state too so Joplin→INLINE can detect Joplin-side deletions
        // on the next call (was previously left stale, breaking the cycle).
        inlineTags: currentInlineTags,
        lastUpdated: Date.now()
      });
    }
  }
}

/**
 * Converts Joplin tags to inline tags for a single note
 * @param note - The note to process
 * @param conversionSettings - The settings for the conversion
 * @param tagSettings - Tag parsing and prefix detection settings
 */
export async function convertNoteToInlineTags(
  note: { id: string; body: string; markup_language: number },
  conversionSettings: ConversionSettings,
  tagSettings?: TagSettings
): Promise<void> {

  const includeTag = await conversionFilter(conversionSettings);
  if (!includeTag) return;
  let noteTags = await joplin.data.get(['notes', note.id, 'tags'], { fields: ['id', 'title'] });
  let currentJoplinTags: string[] = noteTags.items.map((tag: any) => tag.title);
  clearApiResponse(noteTags); // Clear API response immediately

  // Get tag settings if not provided
  if (!tagSettings) {
    tagSettings = await getTagSettings();
  }
  const inlineSettings: InlineTagSettings = {
    tagRegex: tagSettings.tagRegex,
    tagPrefix: conversionSettings.tagPrefix,
    spaceReplace: conversionSettings.spaceReplace,
  };
  const managedTag = (tag: string) => includeTag(formatInlineTag(tag, inlineSettings));
  currentJoplinTags = currentJoplinTags.filter(managedTag);

  /** Reads list payloads at a tag boundary even if List prefix has no trailing space. */
  const inlineTagsInBody = (body: string): string[] => {
    const listPrefix = conversionSettings.listPrefix;
    const separatedBody = body.split('\n')
      .map(line => separateTagListPrefix(line, listPrefix, inlineSettings)).join('\n');
    return extractInlineTags(separatedBody, tagSettings, { includeTag }).map(tag => formatInlineTag(tag, inlineSettings));
  };

  let updatedBody = note.body;

  // Check if tag tracking is enabled
  if (conversionSettings.enableTagTracking) {
    // Get previous conversion data
    const previousData = await getTagConversionData(note.id);
    const hasTagLines = hasExistingTagLines(note.body, conversionSettings.listPrefix, inlineSettings);

    // Only remove previously tracked tags that are no longer Joplin tags
    // But only if tag lines exist (if no tag lines, there's nothing to remove from)
    // Distinct Joplin names (e.g. alice and #alice) can share one inline form.
    const desiredInlineTags = currentJoplinTags.map(tag => formatInlineTag(tag, inlineSettings));
    const tagsToRemove = (hasTagLines && previousData)
      ? previousData.inlineTags.filter(tag => managedTag(tag) && !desiredInlineTags.includes(formatInlineTag(tag, inlineSettings)))
      : [];

    // Remove old inline tags that are no longer in Joplin tags
    if (tagsToRemove.length > 0) {
      updatedBody = removeInlineTags(
        updatedBody,
        tagsToRemove,
        conversionSettings.listPrefix,
        inlineSettings
      );
    }

    // Removing a child can also remove the only inferred occurrence of its parent.
    const remainingInlineTags = inlineTagsInBody(updatedBody);
    const tagsToAdd = currentJoplinTags.filter(tag => !remainingInlineTags.includes(formatInlineTag(tag, inlineSettings)));

    // Add new inline tags
    if (tagsToAdd.length > 0) {
      updatedBody = addInlineTags(
        updatedBody,
        tagsToAdd,
        conversionSettings.listPrefix,
        inlineSettings,
        conversionSettings.location as 'top' | 'bottom',
        tagSettings.valueDelim
      );
    }

    // Only update the note if the body changed
    if (updatedBody !== note.body) {
      await joplin.data.put(['notes', note.id], null, { body: updatedBody });
    }

    // Save conversion data only if tags have actually changed
    const existingData = await getTagConversionData(note.id);
    // Check both fields: legacy data (pre-fix) may have stale joplinTags that
    // need migrating even when inlineTags hasn't changed.
    if (!existingData
        || !setsEqual(currentJoplinTags, existingData.inlineTags)
        || !setsEqual(currentJoplinTags, existingData.joplinTags)) {
      await saveTagConversionData(note.id, {
        // Track Joplin state too so INLINE→Joplin can detect inline-side
        // deletions on the next call (was previously left stale).
        joplinTags: currentJoplinTags,
        inlineTags: currentJoplinTags,
        lastUpdated: Date.now()
      });
    }

  } else {
    // Simple mode: rebuild the tag-list line(s) to reflect current Joplin tags.
    // When listPrefix length > 2, the existing tag-list line is wiped and rebuilt.
    // For the "tags already inline" filter we therefore have to ignore tags that
    // exist *only* on tag-list lines — otherwise they'd be excluded from the
    // rebuild and disappear from the note entirely.
    const lines = note.body.split('\n');
    const wipeTagListLines = conversionSettings.listPrefix.length > 2;
    const plainInlineTags = inlineTagsInBody((wipeTagListLines
      ? lines.filter(line => !isTagListLine(line, conversionSettings.listPrefix, inlineSettings)) : lines).join('\n'));
    const simpleTagsToAdd = currentJoplinTags.filter(tag => !plainInlineTags.includes(formatInlineTag(tag, inlineSettings)));
    updatedBody = wipeTagListLines
      ? filterTagListLines(note.body, conversionSettings.listPrefix, inlineSettings, tag => !includeTag(tag))
      : note.body;
    const tagList = formatTagList(simpleTagsToAdd, conversionSettings.listPrefix, inlineSettings, tagSettings.valueDelim);
    const matchingLine = lines.indexOf(tagList);
    // Keep an already matching list in place only if every other list is unchanged by filtering.
    if (matchingLine >= 0 && updatedBody === lines.filter((_, index) => index !== matchingLine).join('\n')) {
      return;
    }
    if (simpleTagsToAdd.length > 0) {
      updatedBody = addInlineTags(updatedBody, simpleTagsToAdd, conversionSettings.listPrefix,
        inlineSettings, conversionSettings.location as 'top' | 'bottom', tagSettings.valueDelim);
    }

    if (updatedBody !== note.body) {
      await joplin.data.put(['notes', note.id], null, { body: updatedBody });
    }

    // Clear arrays
    lines.length = 0;
  }

  noteTags = clearObjectReferences(noteTags);
}

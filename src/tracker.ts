import joplin from 'api';
import { ModelType } from '../api/types';
import { clearApiResponse } from './memory';
import { sortTags, escapeRegex, formatInlineTag, InlineTagSettings } from './utils';
import { matchInlineTags } from './parser';

/**
 * Interface for tracking tag conversions per note
 */
export interface TagConversionData {
  /** Tags that were converted from inline to Joplin tags in the last conversion */
  joplinTags: string[];
  /** Tags that were converted from Joplin to inline tags in the last conversion */
  inlineTags: string[];
  /** Timestamp of the last conversion */
  lastUpdated: number;
}

const USER_DATA_KEY = 'tagConversions';

/**
 * Stores tag conversion data for a note using Joplin's user data API
 * @param noteId - The ID of the note
 * @param data - The tag conversion data to store
 */
export async function saveTagConversionData(
  noteId: string, 
  data: TagConversionData
): Promise<void> {
  try {
    await joplin.data.userDataSet(ModelType.Note, noteId, USER_DATA_KEY, data);
  } catch (error) {
    console.error(`Failed to save tag conversion data for note ${noteId}:`, error);
  }
}

/**
 * Retrieves tag conversion data for a note
 * @param noteId - The ID of the note
 * @returns The tag conversion data, or null if none exists
 */
export async function getTagConversionData(noteId: string): Promise<TagConversionData | null> {
  try {
    let data = await joplin.data.userDataGet<TagConversionData>(ModelType.Note, noteId, USER_DATA_KEY);
    // Create a copy to avoid holding reference to original userData object
    const result = data ? { ...data } : null;
    // Clear the original userData object if it exists
    if (data && typeof data === 'object') {
      try {
        for (const key of Object.keys(data)) {
          delete (data as any)[key];
        }
      } catch {
        // Ignore errors
      }
    }
    return result;
  } catch (error) {
    console.debug(`No tag conversion data found for note ${noteId}:`, error);
    return null;
  }
}

/**
 * Deletes tag conversion data for a note
 * @param noteId - The ID of the note
 */
export async function deleteTagConversionData(noteId: string): Promise<void> {
  try {
    await joplin.data.userDataDelete(ModelType.Note, noteId, USER_DATA_KEY);
  } catch (error) {
    console.debug(`Failed to delete tag conversion data for note ${noteId}:`, error);
  }
}

/**
 * Computes the differences between current tags and previously tracked tags
 * @param currentTags - Current tags in the note
 * @param previousTags - Previously tracked tags
 * @returns Object with tags to add and remove
 */
export function computeTagDiff(currentTags: string[], previousTags: string[]): {
  toAdd: string[];
  toRemove: string[];
} {
  const currentSet = new Set(currentTags);
  const previousSet = new Set(previousTags);
  
  const result = {
    toAdd: currentTags.filter(tag => !previousSet.has(tag)),
    toRemove: previousTags.filter(tag => !currentSet.has(tag))
  };
  
  // Clear Sets
  currentSet.clear();
  previousSet.clear();
  
  return result;
}

/**
 * Checks whether two string arrays contain the same elements (order-independent)
 * @param a - First array
 * @param b - Second array
 * @returns true if both arrays contain exactly the same elements
 */
export function setsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  const result = b.every(item => setA.has(item));
  setA.clear();
  return result;
}

/**
 * Removes specified Joplin tags from a note
 * @param noteId - The ID of the note
 * @param tagsToRemove - Array of tag names to remove
 */
export async function removeJoplinTags(noteId: string, tagsToRemove: string[]): Promise<void> {
  if (tagsToRemove.length === 0) return;
  
  try {
    // Get all tags to find their IDs
    const allTags = await getAllTags();
    const tagMap = new Map(allTags.map((tag: any) => [tag.title, tag.id]));
    
    // Remove each tag from the note
    for (const tagName of tagsToRemove) {
      const tagId = tagMap.get(tagName);
      if (tagId) {
        try {
          await joplin.data.delete(['tags', tagId as string, 'notes', noteId]);
        } catch (error) {
          console.debug(`Tag ${tagName} was not associated with note ${noteId}, skipping removal`);
        }
      }
    }
    
    // Clear the Map
    tagMap.clear();
  } catch (error) {
    console.error(`Failed to remove Joplin tags from note ${noteId}:`, error);
  }
}

/**
 * Gets all tags from Joplin with proper pagination handling
 * @returns An array of all tags
 */
export async function getAllTags(): Promise<{ id: string; title: string }[]> {
  let hasMore = true;
  let page = 0;
  const allTags = [];
  while (hasMore) {
    const tags = await joplin.data.get(['tags'], { 
      fields: ['id', 'title'],
      limit: 100,
      page: page++
    });
    allTags.push(...tags.items);
    hasMore = tags.has_more;
    clearApiResponse(tags); // Clear API response
  }
  return allTags;
}

/**
 * Clears tag conversion data for all notes
 * This is useful when users want to start fresh with tag tracking
 */
export async function clearAllTagConversionData(): Promise<void> {
  try {
    // Get all notes
    let hasMore = true;
    let page = 0;
    while (hasMore) {
      const notes = await joplin.data.get(['notes'], {
        fields: ['id'],
        limit: 100,
        page: page++,
      });
      hasMore = notes.has_more;

      // Clear conversion data only for notes that actually have it. The
      // unconditional delete used to bump every note's user_data column (and
      // thus updated_time), forcing a full-vault re-sync on the next sync.
      // Reading first is cheaper because most notes have no entry to clear.
      for (const note of notes.items as { id: string }[]) {
        try {
          const existing = await getTagConversionData(note.id);
          if (existing) {
            await deleteTagConversionData(note.id);
          }
        } catch (error) {
          // Continue with other notes even if one fails
          console.debug(`Failed to clear tag conversion data for note ${note.id}:`, error);
        }
      }
      clearApiResponse(notes); // Clear API response
    }
  } catch (error) {
    console.error('Failed to clear tag conversion data:', error);
    throw error;
  }
}

/**
 * Returns true if the line is a plugin-managed tag-list line (i.e. starts with
 * listPrefix and the remainder is empty or begins with a recognised inline tag).
 * This excludes YAML frontmatter lines like `tags: [a, b]` that share the
 * listPrefix but aren't tag-list lines.
 */
export function isTagListLine(line: string, listPrefix: string, settings: InlineTagSettings): boolean {
  if (!line.startsWith(listPrefix)) return false;
  const rest = line.slice(listPrefix.length).trimLeft();
  if (rest.length === 0 || rest.startsWith(settings.tagPrefix)) return true;
  settings.tagRegex.lastIndex = 0;
  const match = settings.tagRegex.exec(rest);
  // A tag later in a YAML value does not make the line a managed tag list.
  return match !== null && match.index === 0 && match[0].trim().length > 0;
}

/** Gives managed list payloads a parsing boundary when List prefix has no trailing space. */
export function separateTagListPrefix(line: string, listPrefix: string, settings: InlineTagSettings): string {
  return !/\s$/.test(listPrefix) && isTagListLine(line, listPrefix, settings)
    ? listPrefix + ' ' + line.slice(listPrefix.length)
    : line;
}

/** Keeps excluded parser occurrences in managed lists, preserving their raw spelling. */
export function filterTagListLines(
  noteBody: string, listPrefix: string, settings: InlineTagSettings, keepTag: (tag: string) => boolean
): string {
  return noteBody.split('\n').flatMap(line => {
    if (!isTagListLine(line, listPrefix, settings)) return [line];
    const separatedLine = separateTagListPrefix(line, listPrefix, settings);
    const payloadStart = listPrefix.length + separatedLine.length - line.length;
    const payload = line.slice(listPrefix.length);
    const ranges = matchInlineTags(separatedLine, settings.tagRegex)
      .filter(match => match.tag && match.from >= payloadStart && keepTag(match.tag))
      .map(match => ({ from: match.from - payloadStart, to: match.to - payloadStart }));
    if (!ranges.length) return [];
    const retainedTags = ranges.map(range => payload.slice(range.from, range.to));
    let remainder = payload;
    // Parser matches do not overlap; work backwards to retain original source offsets.
    for (const range of ranges.reverse()) {
      remainder = remainder.slice(0, range.from) + remainder.slice(range.to);
    }
    // Avoid rewriting lists that contain only excluded tags, including their whitespace.
    return remainder.trim() ? [listPrefix + retainedTags.join(' ')] : [line];
  }).join('\n');
}

/**
 * Returns the index of the first line that is not part of leading YAML
 * frontmatter. Frontmatter is detected as a `---` opener on the first
 * non-empty line followed by a `---` closer further down. If no valid
 * frontmatter is present, returns 0. Use this to insert a top-of-note
 * tag-list line *after* the frontmatter rather than displacing it.
 */
export function frontMatterEndIndex(lines: string[]): number {
  let openerIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/^﻿/, '').trim();
    if (trimmed.length === 0) continue;
    if (trimmed === '---') {
      openerIndex = i;
    }
    break;
  }
  if (openerIndex === -1) return 0;
  for (let i = openerIndex + 1; i < lines.length; i++) {
    if (lines[i].replace(/^﻿/, '').trim() === '---') {
      return i + 1;
    }
  }
  // Unterminated frontmatter — treat as no frontmatter to avoid surprises.
  return 0;
}

/**
 * Removes specified inline tags from the note body
 * @param noteBody - The note body content
 * @param tagsToRemove - Array of tag names to remove
 * @param listPrefix - The prefix used for tag lists (e.g., "tags: ")
 * @param settings - Prefix detection and formatting settings
 * @returns The updated note body
 */
export function removeInlineTags(
  noteBody: string,
  tagsToRemove: string[],
  listPrefix: string,
  settings: InlineTagSettings
): string {
  if (tagsToRemove.length === 0) return noteBody;

  const lines = noteBody.split('\n');
  const updatedLines = [];

  for (const line of lines) {
    if (isTagListLine(line, listPrefix, settings)) {
      // This is a tag line, remove specified tags
      let tagList = line.slice(listPrefix.length);
      
      for (const tagToRemove of tagsToRemove) {
        const tagWithPrefix = formatInlineTag(tagToRemove, settings);
        // Match complete tags, including when listPrefix has no trailing space.
        tagList = tagList.replace(new RegExp(`(^|\\s)${escapeRegex(tagWithPrefix)}(?=\\s|$)`, 'g'), '$1');
      }
      
      // Clean up the line - remove extra spaces and ensure proper formatting
      tagList = tagList.replace(/\s+/g, ' ').trim();
      
      // Only keep the line if it still has content after the prefix
      if (tagList.length > 0) {
        updatedLines.push((listPrefix + tagList).trim());
      }
    } else {
      updatedLines.push(line);
    }
  }
  
  const result = updatedLines.join('\n');
  
  // Clear arrays to prevent memory leaks
  lines.length = 0;
  updatedLines.length = 0;
  
  return result;
}

/** Formats a managed tag-list line consistently for writing and no-change checks. */
export function formatTagList(tags: string[], listPrefix: string, settings: InlineTagSettings, valueDelim: string): string {
  return listPrefix + [...new Set(sortTags(tags, valueDelim)
    .map(tag => formatInlineTag(tag, settings)))].join(' ');
}

/**
 * Adds inline tags to the note body
 * @param noteBody - The note body content
 * @param tagsToAdd - Array of tag names to add
 * @param listPrefix - The prefix used for tag lists (e.g., "tags: ")
 * @param settings - Prefix detection and formatting settings
 * @param location - Where to add the tags ('top' or 'bottom')
 * @param valueDelim - Delimiter for sorting tags
 * @returns The updated note body
 */
export function addInlineTags(
  noteBody: string,
  tagsToAdd: string[],
  listPrefix: string,
  settings: InlineTagSettings,
  location: 'top' | 'bottom',
  valueDelim: string
): string {
  if (tagsToAdd.length === 0) return noteBody;
  
  const lines = noteBody.split('\n');
  let existingTagLineIndex = -1;
  
  // Find existing tag line (skip YAML frontmatter lines that share the prefix)
  for (let i = 0; i < lines.length; i++) {
    if (isTagListLine(lines[i], listPrefix, settings)) {
      existingTagLineIndex = i;
      break;
    }
  }
  
  const tagList = formatTagList(tagsToAdd, listPrefix, settings, valueDelim);
  const newTagsString = tagList.slice(listPrefix.length);
  
  if (existingTagLineIndex !== -1) {
    // Add to existing tag line
    const existingLine = lines[existingTagLineIndex];
    lines[existingTagLineIndex] = existingLine + ' ' + newTagsString;
  } else {
    // Create new tag line
    const newTagLine = tagList;
    if (location === 'top') {
      // Insert after any leading YAML frontmatter so we don't displace it
      // from the start of the note (which would invalidate it).
      lines.splice(frontMatterEndIndex(lines), 0, newTagLine);
    } else {
      lines.push(newTagLine);
    }
  }
  
  const result = lines.join('\n');
  
  // Clear arrays to prevent memory leaks
  lines.length = 0;
  
  return result;
}

/**
 * Checks if the note body contains any existing tag lines
 * @param noteBody - The note body content
 * @param listPrefix - The prefix used for tag lists (e.g., "tags: ")
 * @param settings - Prefix detection and formatting settings
 * @returns true if tag lines exist, false otherwise
 */
export function hasExistingTagLines(noteBody: string, listPrefix: string, settings: InlineTagSettings): boolean {
  const lines = noteBody.split('\n');
  const result = lines.some(line => isTagListLine(line, listPrefix, settings));

  // Clear array to prevent memory leaks
  lines.length = 0;

  return result;
}

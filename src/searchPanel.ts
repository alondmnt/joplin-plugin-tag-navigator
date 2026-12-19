import joplin from 'api';
import * as MarkdownIt from 'markdown-it';
import * as markdownItMark from 'markdown-it-mark';
import * as markdownItTaskLists from 'markdown-it-task-lists';
import * as prism from './prism.js';
import { TagSettings, getTagSettings, queryEnd, queryStart, getResultSettings, getStandardGroupingKeys, DEFAULT_QUERY_MODE } from './settings';
import {
  CHECKBOX_STATES, checkboxClasses, checkboxLineRegex, defaultTagCss, escapeHtml, escapeRegex, tagClasses,
} from './utils';
import { GroupedResult, Query, QueryRecord, runSearch, sortResults } from './search';
import { NoteDatabase, processNote } from './db';
import { validatePanelMessage, ValidationError, VALIDATION_LIMITS, validateQuery as validatePanelQuery } from './validation';
import { clearObjectReferences, clearApiResponse, createManagedTimeout } from './memory';

// Cached markdown-it instance
const md = new MarkdownIt({ 
  html: true,
  breaks: true,
  highlight(code: string, lang?: string): string {
    // ---- core of the integration ----
    if (lang && prism.languages[lang]) {
      const html = prism.highlight(code, prism.languages[lang], lang);
      return `<pre class="language-${lang}"><code>${html}</code></pre>`;
    }
    // fallback – no language or unsupported
    const escaped = md.utils.escapeHtml(code);
    return `<pre class="language-text"><code>${escaped}</code></pre>`;
  },
}).use(markdownItMark).use(markdownItTaskLists, { enabled: true })

/** Cached regex patterns */
export const REGEX = {
  findQuery: new RegExp(`[\n]*${queryStart}([\\s\\S]*?)${queryEnd}`),
  wikiLink: /\[\[([^\]]+)\]\]/g,
  codeBlock: /(```[^`]*```)/g,
  backtickContent: /(`[^`]*`)/,
  heading: /^(#{1,6})\s+(.*)$/,
  checkboxPrefix: /^\s*- \[[x\s@\?!~]\]\s*/,
  checkboxState: /^(\s*- \[)[x\s@\?!~](\])/g,
  contextMarker: /\u200B\u2060/g,
  coreMarker: /\u200B\u2061/g,
};

/**
 * The class name the panel has always given each task state, kept alongside the
 * shared ones. The panel's own script reads these to decide what a click means,
 * and users style them from `Search: Panel style`.
 */
const LEGACY_CHECKBOX_CLASS: Record<string, string> = {
  'open': 'xitOpen',
  'ongoing': 'xitOngoing',
  'in-question': 'xitInQuestion',
  'blocked': 'xitBlocked',
  'done': 'xitDone',
  'obsolete': 'xitObsolete',
};

// QueryRecord is defined in search.ts and re-exported here for backward compatibility
export { QueryRecord } from './search';

/**
 * Interface for messages received from the search panel UI
 */
interface PanelMessage {
  name: string;
  query?: string;
  filter?: string;
  tag?: string;
  line?: number;
  externalId?: string;
  text?: string;
  field?: string;
  value?: any;
  oldTag?: string;
  newTag?: string;
  source?: string;
  target?: string;
  noteState?: string;
  currentSortBy?: string;
  currentSortOrder?: string;
  resetGrouping?: boolean;
}

/**
 * Interface for note update messages
 */
interface NoteUpdateMessage {
  externalId: string;
  line: number;
}

/**
 * Interface for panel settings
 */
interface PanelSettings {
  resultSort: string;
  resultOrder: string;
  resultToggle: boolean;
  resultMarker: boolean;
  showQuery: boolean;
  expandedTagList: boolean;
  showTagRange: boolean;
  showNotes: boolean;
  showResultFilter: boolean;
  selectMultiTags: boolean;
  searchWithRegex: boolean;
  spaceReplace: string;
  resultColorProperty: string;
  resultGrouping: string;
  resultNoteLocation: string;
  tagPrefix: string;
  valueDelim: string;
  platform: string;
}

// Get the version of Joplin
let versionInfo = {
  toggleEditorSupport: null,
  platform: 'desktop' as string,
};

// Dialog handle for the sort configuration dialog
let sortDialogHandle: string | null = null;

async function initializeVersionInfo() {
  const version = await joplin.versionInfo();
  versionInfo.platform = version.platform || 'desktop';
  versionInfo.toggleEditorSupport =
    version.platform === 'mobile' &&
    parseInt(version.version.split('.')[0]) >= 3 &&
    parseInt(version.version.split('.')[1]) >= 2;
}

/**
 * Registers and initializes the search panel view
 * @param panel - Panel ID to register
 */
export async function registerSearchPanel(panel: string): Promise<void> {
  await joplin.views.panels.setHtml(panel, `
    <style>${defaultTagCss('itags-search-renderedTag', { block: true, hover: true })}</style>
    <style>${await joplin.settings.value('itags.tagStyle')}</style>
    <style>${await joplin.settings.value('itags.searchPanelStyle')}</style>
    <div id="itags-search-inputTagArea" class="hidden">
      <input type="text" id="itags-search-tagFilter" class="hidden" placeholder="Filter tags..." />
      <button id="itags-search-tagClear" class="hidden" title="Clear query and results">Clear</button>
      <button id="itags-search-saveQuery" class="hidden" title="Save query to current note">Save</button>
      <button id="itags-search-tagSearch" class="hidden" title="Search for text blocks">Search</button>
    </div>
    <div id="itags-search-tagList" class="hidden"></div>
    <div id="itags-search-tagRangeArea" class="hidden">
      <input type="text" id="itags-search-tagRangeMin" class="hidden" placeholder="Range min" />
      <input type="text" id="itags-search-tagRangeMax" class="hidden" placeholder="Range max" />
      <button id="itags-search-tagRangeAdd" class="hidden" title="Add tag range to query">Add</button>
    </div>
    <div id="itags-search-inputNoteArea" class="hidden">
      <input type="text" id="itags-search-noteFilter" class="hidden" placeholder="Filter notes..." />
      <select id="itags-search-noteList" class="hidden" title="Note mentions"></select>
    </div>
    <div id="itags-search-queryContainer" class="hidden">
      <div id="itags-search-queryArea" class="hidden"></div>
      <select id="itags-search-savedQueries" class="hidden" title="Load saved query">
        <option value="">☰</option>
      </select>
    </div>
    <div id="itags-search-inputResultArea" class="hidden">
      <input type="text" id="itags-search-resultFilter" class="hidden" placeholder="Filter results..." />
      <select id="itags-search-resultSort" class="hidden" title="Sort by">
        <option value="modified">Modified</option>
        <option value="created">Created</option>
        <option value="title">Title</option>
        <option value="text">Text</option>
        <option value="notebook">Notebook</option>
        <option value="custom">Custom</option>
      </select>
      <button id="itags-search-resultOrder" class="hidden" title="Ascend / descend"><b>↑</b></button>
      <button id="itags-search-resultToggle" class="hidden" title="Collapse / expand">v</button>
    </div>
    <div id='itags-search-resultsArea' class="extended8X"></div>
  `);
  await joplin.views.panels.addScript(panel, 'searchPanelStyle.css');
  await joplin.views.panels.addScript(panel, 'dompurify.min.js');
  await joplin.views.panels.addScript(panel, 'searchPanelScript.js');
  await joplin.views.panels.addScript(panel, 'prism.js');
  await joplin.views.panels.addScript(panel, 'prism.css');

  // Create the sort configuration dialog once and reuse the handle across panel reloads
  if (!sortDialogHandle) {
    sortDialogHandle = await joplin.views.dialogs.create('sortConfigDialog');
  }
}

/**
 * Processes messages received from the search panel UI with comprehensive input validation
 * @param message - Message from the search panel
 * @param searchPanel - Panel ID
 * @param db - Note database
 * @param searchParams - Current search parameters  
 * @param tagSettings - Tag settings
 * @param savedNoteState - Saved note state
 * @param lastSearchResults - Last search results
 * @returns Updated search results
 */
export async function processMessage(
  message: PanelMessage,
  searchPanel: string,
  db: NoteDatabase,
  searchParams: QueryRecord,
  tagSettings: TagSettings,
  savedNoteState: { [key: string]: boolean },
  lastSearchResults: GroupedResult[]
): Promise<GroupedResult[]> {
  
  try {
    // SECURITY FIX: Validate all user input before processing
    const validatedMessage = validatePanelMessage(message);
    
    // Use validated message for all subsequent operations
    return await processValidatedMessage(
      validatedMessage,
      searchPanel,
      db,
      searchParams,
      tagSettings,
      savedNoteState,
      lastSearchResults
    );
    
  } catch (error) {
    if (error instanceof ValidationError) {
      console.error(`Tag Navigator: Input validation failed:`, error.message, { 
        field: error.field, 
        value: error.value 
      });
      // Don't process the message if validation fails
      return lastSearchResults;
    } else {
      // Re-throw other errors
      throw error;
    }
  }
}

/** Resolve a panel link to a specific Joplin command before it crosses the host boundary. */
export function resolveResultLink(raw: string, db: NoteDatabase, currentId?: string):
  { command: 'openItem' | 'openNote', target: string, noteId?: string } | null {
  if (!raw) return null;
  const href = raw.trim();
  const item = /^:\/([a-f0-9]{32})(#[^\s]*)?$/i.exec(href);
  if (item) return { command: 'openItem', target: href, noteId: item[1] };
  if (href.startsWith('#') && currentId && /^[a-f0-9]{32}$/i.test(currentId)) {
    return { command: 'openItem', target: ':/' + currentId + href, noteId: currentId };
  }
  if (/^(https?:\/\/|mailto:)/i.test(href)) {
    try {
      return { command: 'openItem', target: new URL(href).href };
    } catch {
      return null;
    }
  }
  // Wiki titles resolve locally. An unresolved title never reaches openItem.
  let title: string;
  try {
    title = decodeURIComponent(href);
  } catch {
    title = href;
  }
  const id = db.getNoteId(title);
  return id ? { command: 'openNote', target: id, noteId: id } : null;
}

/**
 * Processes a validated panel message
 * @param message - Validated message from the search panel
 * @param searchPanel - Panel ID
 * @param db - Note database
 * @param searchParams - Current search parameters  
 * @param tagSettings - Tag settings
 * @param savedNoteState - Saved note state
 * @param lastSearchResults - Last search results
 * @returns Updated search results
 */
async function processValidatedMessage(
  message: any, // Already validated by validatePanelMessage
  searchPanel: string,
  db: NoteDatabase,
  searchParams: QueryRecord,
  tagSettings: TagSettings,
  savedNoteState: { [key: string]: boolean },
  lastSearchResults: GroupedResult[]
): Promise<GroupedResult[]> {
  if (versionInfo.toggleEditorSupport === null) {
    await initializeVersionInfo();
  }

  if (message.name === 'initPanel') {
    await updatePanelTagData(searchPanel, db);
    await updatePanelNoteData(searchPanel, db);
    await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
    await updatePanelSettings(searchPanel, searchParams);

    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Cache the results
    await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
    await updatePanelNoteState(searchPanel, savedNoteState);

  } else if (message.name === 'searchQuery') {
    try {
      searchParams.query = message.query; // Already validated and parsed
    } catch (e) {
      console.error('Failed to parse query:', message.query, e);
      searchParams.query = [[]];
    }
    if (message.mode && ['dnf', 'cnf'].includes(message.mode)) {
      searchParams.mode = message.mode;
    }

    // Run the search and update results
    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Update cached results
    await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);

  } else if (message.name === 'showSortDialog') {
    // Show a dialog to configure custom sort options
    // Use the current custom sort values from searchParams if available, otherwise use message values
    const currentSortBy = searchParams.options?.sortBy || message.currentSortBy || '';
    const currentSortOrder = searchParams.options?.sortOrder || message.currentSortOrder || '';
    
    await showCustomSortDialog(
      currentSortBy,
      currentSortOrder,
      searchPanel, searchParams, tagSettings, lastSearchResults);

  } else if (message.name === 'insertTag') {
    try {
      await joplin.commands.execute('dismissPluginPanels');
    } catch {
      // Ignore errors (not on mobile, or old version)
    }
    try {
      await joplin.commands.execute('insertText', message.tag);
      await joplin.commands.execute('editor.focus');
    } catch (error) {
      console.debug('itags.insertTag: error', error);
    }

  } else if (message.name === 'focusEditor') {
    try { 
      await joplin.commands.execute('editor.focus');
    } catch (error) {
      console.debug('itags.focusEditor: error', error);
    }

  } else if (message.name === 'saveQuery') {
    // Save the query into the current note
    let currentNote = await joplin.workspace.selectedNote();
    if (!currentNote) { return; }
    const noteId = currentNote.id;
    clearObjectReferences(currentNote);

    await saveQuery({
      query: message.query,
      filter: message.filter,
      displayInNote: searchParams.displayInNote,
      mode: message.mode || searchParams.mode || 'dnf',
      options: searchParams.options
    });
    // Saving a query can refresh a private view, but only an explicit refresh may prompt to publish.
    await joplin.commands.execute('itags.refreshNoteView', false);

    // Re-process the note to update savedQuery status and refresh dropdown
    let updatedNote = await joplin.data.get(['notes', noteId], {
      fields: ['id', 'title', 'body', 'markup_language', 'is_conflict', 'updated_time', 'parent_id'],
    });
    await processNote(db, updatedNote, tagSettings);
    updatedNote = clearObjectReferences(updatedNote);
    await updatePanelNoteData(searchPanel, db);

  } else if (message.name === 'openNote') {
    const currentNote = await joplin.workspace.selectedNote();
    const link = resolveResultLink(message.externalId, db, currentNote?.id);
    if (!link) return lastSearchResults;
    try {
      await joplin.commands.execute('dismissPluginPanels');
    } catch {
      // Ignore errors (not on mobile, or old version)
    }
    if (!currentNote || link.noteId !== currentNote.id || link.target.includes('#')) {
      try {
        await joplin.commands.execute(link.command, link.target);
      } catch (error) {
        console.debug('itags.openNote: error', error);
      }
      if (versionInfo.toggleEditorSupport) {
        // Wait for the note to be opened for 100 ms
        await new Promise(resolve => setTimeout(resolve, 100));
        const toggleEditor = await joplin.settings.value('itags.toggleEditor');
        if (toggleEditor) {
          try {
            await joplin.commands.execute('toggleVisiblePanes');
          } catch (error) {
            console.debug('itags.openNote: error', error);
          }
        }
      }

      // Wait for the note to be opened for 1 second
      const waitForNote = await joplin.settings.value('itags.waitForNote');
      await new Promise(resolve => setTimeout(resolve, waitForNote));
    }

    // Do not scroll if the line is negative
    if (message.line < 0) {
      return;
    }

    try {
      await joplin.commands.execute('editor.execCommand', {
        name: 'scrollToTagLine',
        args: [message.line]
      });
    } catch (error) {
      console.debug('itags.openNote: error', error);
    }

  } else if (message.name === 'setCheckBox') {
    await setCheckboxState(message, db, tagSettings);

    // update the search panel
    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Cache the results
    
    // Apply sorting to maintain current sort order
    const resultSettings = await getResultSettings();
    const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
    await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

  } else if (message.name === 'removeTag') {
    const tagRegex = new RegExp(`\\s*${escapeRegex(message.tag)}`, 'ig');  // Case insensitive
    await replaceTagInText(
      message.externalId, [message.line], [message.text],
      tagRegex, '',
      db, tagSettings);

    // update the search panel
    await updatePanelTagData(searchPanel, db);
    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Cache the results
    
    // Apply sorting to maintain current sort order
    const resultSettings = await getResultSettings();
    const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
    await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

  } else if (message.name === 'removeAll') {
    lastSearchResults = await removeTagAll(message, db, tagSettings, searchPanel, searchParams);

  } else if (message.name === 'replaceTag') {
    const tagRegex = new RegExp(`${escapeRegex(message.oldTag)}`, 'ig');  // Case insensitive
    await replaceTagInText(
      message.externalId, [message.line], [message.text],
      tagRegex, message.newTag,
      db, tagSettings);

    // update the search panel
    await updatePanelTagData(searchPanel, db);
    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Cache the results
    
    // Apply sorting to maintain current sort order
    const resultSettings = await getResultSettings();
    const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
    await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

  } else if (message.name === 'replaceAll') {
    lastSearchResults = await replaceTagAll(message, db, tagSettings, searchPanel, searchParams);

  } else if (message.name === 'addTag') {
    await addTagToText(message, db, tagSettings);

    // update the search panel
    const results = await runSearch(db, searchParams);
    lastSearchResults = results; // Cache the results
    
    // Apply sorting to maintain current sort order
    const resultSettings = await getResultSettings();
    const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
    await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

  } else if (message.name === 'updateSetting') {

    if (message.field.startsWith('result')) {
      // Store overrides in per-query options; values matching the global default are cleared
      if (message.field === 'resultSort') {
        const validSortBy = ensureSortByString(message.value);
        const globalDefault = ensureSortByString(await joplin.settings.value('itags.resultSort'));
        setQueryOption(searchParams, 'sortBy', validSortBy, globalDefault);

        // Sort and update results if available
        if (lastSearchResults && lastSearchResults.length > 0) {
          const resultSettings = await getResultSettings();
          const sortedResults = sortResults(lastSearchResults, searchParams.options, tagSettings, resultSettings);
          await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);
        }

      } else if (message.field === 'resultOrder') {
        const validSortOrder = ensureSortOrderString(message.value);
        const globalDefault = ensureSortOrderString(await joplin.settings.value('itags.resultOrder'));
        setQueryOption(searchParams, 'sortOrder', validSortOrder, globalDefault);

        // Sort and update results if available
        if (lastSearchResults && lastSearchResults.length > 0) {
          const resultSettings = await getResultSettings();
          const sortedResults = sortResults(lastSearchResults, searchParams.options, tagSettings, resultSettings);
          await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);
        }

      } else if (message.field === 'resultGrouping') {
        const validGroupingModes = getStandardGroupingKeys();
        if (typeof message.value === 'string' && validGroupingModes.includes(message.value)) {
          const globalDefault = await joplin.settings.value('itags.resultGrouping') as string || 'heading';
          setQueryOption(searchParams, 'resultGrouping', message.value, globalDefault);

          // Re-run search with new grouping
          if (lastSearchResults && lastSearchResults.length > 0 && searchParams.query && searchParams.query.length > 0) {
            const results = await runSearch(db, searchParams);
            lastSearchResults = results; // Update cached results
            await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
          }
        } else {
          console.error(`Error in updateSetting: Invalid resultGrouping value: ${message.value}`);
        }
      } else if (message.field === 'resultToggle') {
        const value = !!message.value;
        const globalDefault = !!await joplin.settings.value('itags.resultToggle');
        setQueryOption(searchParams, 'resultToggle', value, globalDefault);
      }

    } else if (message.field.startsWith('show')) {
      await joplin.settings.setValue(`itags.${message.field}`, message.value);
    } else if (message.field === 'expandedTagList') {
      await joplin.settings.setValue(`itags.${message.field}`, message.value);
    } else if (message.field === 'filter') {
      searchParams.filter = message.value;
    } else {
      console.error(`Error in updateSetting: Invalid setting field: ${message.field}`);
    }

  } else if (message.name === 'updateNoteState') {
    // Update the note state from the panel
    try {
      const incomingState = message.noteState; // Already parsed by validation

      // Clear the current state (preserving the reference)
      Object.keys(savedNoteState).forEach(key => {
        delete savedNoteState[key];
      });

      // Copy all properties from incoming state to savedNoteState
      Object.keys(incomingState).forEach(key => {
        savedNoteState[key] = incomingState[key];
      });

    } catch (e) {
      console.error('Failed to parse note state:', message.noteState, e);
    }

  } else if (message.name === 'resetToGlobalSettings') {
    // Reset all query options to global settings
    searchParams.options = undefined;
    
    // Reset displayInNote to default value
    searchParams.displayInNote = 'false';
    
    // Update panel to reflect global settings
    await updatePanelSettings(searchPanel, searchParams);

  } else if (message.name === 'clearQuery') {
    // Clear the query and filter in the main process
    searchParams.query = [[]];
    searchParams.filter = '';
    searchParams.mode = DEFAULT_QUERY_MODE;
    // Clear the cached search results
    lastSearchResults = [];
    // Note: Don't reset options here, that's handled by resetToGlobalSettings

  } else if (message.name === 'loadSavedQuery') {
    // Load a saved query from a specific note
    const noteId = message.externalId;
    if (noteId) {
      let note = await joplin.data.get(['notes', noteId], { fields: ['id', 'title', 'body'] });
      if (note) {
        const savedQuery = loadQuery(note);
        if (savedQuery.query && savedQuery.query.length > 0 && savedQuery.query[0].length > 0) {
          // Update searchParams with loaded query
          searchParams.query = savedQuery.query;
          searchParams.filter = savedQuery.filter;
          searchParams.displayInNote = savedQuery.displayInNote;
          searchParams.mode = savedQuery.mode;
          searchParams.options = savedQuery.options;

          // Update panel UI with the loaded query
          await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
          await updatePanelSettings(searchPanel, searchParams);

          // Run search with the loaded query
          const results = await runSearch(db, searchParams);
          lastSearchResults = results;
          await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
        }
        note = clearObjectReferences(note);
      }
    }

  } else if (message.name === 'showWarning') {
    await joplin.views.dialogs.showMessageBox(message.message);
  }
  return lastSearchResults;
}

/**
 * Focuses the search panel if it's visible
 * @param panel - Panel ID to focus
 */
export async function focusSearchPanel(panel: string): Promise<void> {
  const visible = await joplin.views.panels.visible(panel);
  if (!visible) { return; }
  await joplin.views.panels.postMessage(panel, {
    name: 'focusTagFilter',
  });
}

/**
 * Updates the tag data displayed in the search panel
 * @param panel - Panel ID to update
 * @param db - Note database instance
 */
export async function updatePanelTagData(panel: string, db: NoteDatabase): Promise<void> {
  if (!await joplin.views.panels.visible(panel)) { return; }

  const panelSettings = await joplin.settings.values([
    'itags.tagSort',
    'itags.valueDelim',
  ]);

  // Get and sort tags in one pass
  const allTags = db.getTags(panelSettings['itags.valueDelim'] as string);
  if (panelSettings['itags.tagSort'] as string === 'count') {
    const tagCounts = new Map(allTags.map(tag => [tag, db.getTagCount(tag)]));
    allTags.sort((a, b) => tagCounts.get(b) - tagCounts.get(a));
  }

  await joplin.views.panels.postMessage(panel, {
    name: 'updateTagData',
    tags: JSON.stringify(allTags),
  });
}

/**
 * Updates the note data displayed in the search panel
 * @param panel - Panel ID to update
 * @param db - Note database instance
 */
export async function updatePanelNoteData(panel: string, db: NoteDatabase): Promise<void> {
  if (!await joplin.views.panels.visible(panel)) { return; }

  await joplin.views.panels.postMessage(panel, {
    name: 'updateNoteData',
    notes: JSON.stringify(db.getNotes()),
    savedQueries: JSON.stringify(db.getQueryNotesWithTitles()),
  });
}

/**
 * Updates the search results displayed in the panel
 * @param panel - Panel ID to update
 * @param results - Search results to display
 * @param query - Current search query
 * @param options - Sorting options
 */
export async function updatePanelResults(
  panel: string,
  results: GroupedResult[],
  query: Query[][],
  options?: {
    sortBy?: string;
    sortOrder?: string;
    limit?: number;
  }
): Promise<void> {
  const panelSettings = await joplin.settings.values([
    'itags.resultMarker',
    'itags.colorTodos',
    'itags.resultSort',
    'itags.resultOrder',
    'itags.contextExpansionStep',
  ]);
  const tagSettings = await getTagSettings();

  // Ensure we always have valid sort parameters with proper type checking and fallbacks
  let sortBy = options?.sortBy;
  let sortOrder = options?.sortOrder;

  // If no sort options provided, get defaults from settings with fallbacks
  if (!sortBy) {
    sortBy = ensureSortByString(panelSettings['itags.resultSort']) || 'modified';
  }
  if (!sortOrder) {
    sortOrder = ensureSortOrderString(panelSettings['itags.resultOrder']) || 'desc';
  }

  // Apply result limit before rendering
  const limitedResults = (options?.limit > 0)
    ? results.slice(0, options.limit) : results;

  // Just render the HTML and pass along the sorting options that were used
  // Note: results are intentionally NOT cleared here - they're cached in lastSearchResults
  // for re-sorting without re-fetching. The cache is replaced on new searches.
  createManagedTimeout(
    async () => {
      if (await joplin.views.panels.visible(panel)) {
        await joplin.views.panels.postMessage(panel, {
          name: 'updateResults',
          results: JSON.stringify(renderHTML(
            limitedResults, tagSettings.tagRegex,
            panelSettings['itags.resultMarker'] as boolean,
            panelSettings['itags.colorTodos'] as boolean,
            panelSettings['itags.contextExpansionStep'] as number ?? 2)),
          query: JSON.stringify(query),
          sortBy: sortBy,
          sortOrder: sortOrder,
        });
      } else {
        console.debug('Panel not visible, skipping updateResults message');
      }
    },
    100,
    'Panel results update'
  );
}

/**
 * Updates the panel settings display
 * @param panel - Panel ID to update
 * @param searchParams - Optional current search parameters to override settings
 */
export async function updatePanelSettings(panel: string, searchParams?: QueryRecord): Promise<void> {
  const joplinSettings = await joplin.settings.values([
    'itags.resultSort',
    'itags.resultOrder',
    'itags.resultToggle',
    'itags.resultMarker',
    'itags.showQuery',
    'itags.expandedTagList',
    'itags.showTagRange',
    'itags.showNotes',
    'itags.showResultFilter',
    'itags.selectMultiTags',
    'itags.searchWithRegex',
    'itags.spaceReplace',
    'itags.resultColorProperty',
    'itags.resultGrouping',
    'itags.resultNoteLocation',
    'itags.tagPrefix',
    'itags.valueDelim',
  ]);
  
  // Use query-specific settings if available, otherwise use global settings
  const resultGrouping = searchParams?.options?.resultGrouping || 
                         joplinSettings['itags.resultGrouping'] as string || 
                         'heading';
  
  const resultSort = searchParams?.options?.sortBy || 
                     ensureSortByString(joplinSettings['itags.resultSort']);
                     
  const resultOrder = searchParams?.options?.sortOrder || 
                      ensureSortOrderString(joplinSettings['itags.resultOrder']);
  
  const settings: PanelSettings = {
    resultSort: resultSort,
    resultOrder: resultOrder,
    resultToggle: searchParams?.options?.resultToggle ?? joplinSettings['itags.resultToggle'] as boolean,
    resultMarker: joplinSettings['itags.resultMarker'] as boolean,
    showQuery: joplinSettings['itags.showQuery'] as boolean,
    expandedTagList: joplinSettings['itags.expandedTagList'] as boolean,
    showTagRange: joplinSettings['itags.showTagRange'] as boolean,
    showNotes: joplinSettings['itags.showNotes'] as boolean,
    showResultFilter: joplinSettings['itags.showResultFilter'] as boolean,
    selectMultiTags: joplinSettings['itags.selectMultiTags'] as boolean,
    searchWithRegex: joplinSettings['itags.searchWithRegex'] as boolean,
    spaceReplace: joplinSettings['itags.spaceReplace'] as string,
    resultColorProperty: joplinSettings['itags.resultColorProperty'] as string,
    resultGrouping: resultGrouping,
    resultNoteLocation: joplinSettings['itags.resultNoteLocation'] as string || 'heading',
    tagPrefix: joplinSettings['itags.tagPrefix'] as string || '#',
    valueDelim: joplinSettings['itags.valueDelim'] as string || '=',
    platform: versionInfo.platform,
  };
  createManagedTimeout(
    async () => {
      if (await joplin.views.panels.visible(panel)) {
        await joplin.views.panels.postMessage(panel, {
          name: 'updateSettings',
          settings: JSON.stringify(settings),
        });
      }
    },
    200,
    'Panel settings update'
  );
}

/**
 * Updates the note state displayed in the search panel
 * @param panel - Panel ID to update
 * @param savedNoteState - Note state to display (true = expanded/visible, false = collapsed/hidden)
 */
export async function updatePanelNoteState(panel: string, savedNoteState: { [key: string]: boolean }): Promise<void> {
  if (!await joplin.views.panels.visible(panel)) { return; }

  await joplin.views.panels.postMessage(panel, {
    name: 'updateNoteState',
    noteState: JSON.stringify(savedNoteState),
  });
}

/**
 * Each task state's pattern and the markup it becomes, built once.
 *
 * The square carries the shared classes, so one CSS rule reaches the panel and
 * the editor at once, and the state's long-standing class, which the panel's
 * own script reads on a click. The text after the marker keeps its own class,
 * since the panel dims and strikes through a whole line where the editor only
 * colours the marker.
 */
const CHECKBOX_MARKUP = CHECKBOX_STATES.map(state => {
  const legacy = LEGACY_CHECKBOX_CLASS[state.key];
  return {
    regex: checkboxLineRegex(state),
    replacement: `$1- <span class="${checkboxClasses(state, 'itags-search-checkbox')} ${legacy}" ` +
      `data-checked="${state.key === 'done'}"></span>` +
      `<span class="itags-search-${legacy}">$2</span>\n`,
  };
});

/**
 * Rewrites every task line into the panel's checkbox markup.
 *
 * @param text The result text, before Markdown rendering
 */
export function renderCheckboxes(text: string): string {
  for (const { regex, replacement } of CHECKBOX_MARKUP) {
    text = text.replace(regex, replacement);
  }
  return text;
}

/**
 * Renders markdown content to HTML with special handling for tags and checkboxes
 * @param groupedResults - Search results grouped by note
 * @param tagRegex - Regular expression for matching tags
 * @param resultMarker - Whether to highlight tags in results
 * @param colorTodos - Whether to apply colors to todo items
 * @param contextExpansionStep - Lines per expansion level (0 = disabled)
 * @returns Processed results with HTML content
 */
function renderHTML(groupedResults: GroupedResult[], tagRegex: RegExp, resultMarker: boolean, colorTodos: boolean, contextExpansionStep: number = 0): GroupedResult[] {
  // Helper function to process a single section of text into HTML
  const processSection = (section: string): string => {
    let processedSection = normalizeHeadingLevel(section);
    processedSection = formatFrontMatter(processedSection);

    if (resultMarker) {
      const blocks = splitCodeBlocks(processedSection);
      processedSection = blocks.map((block, index) => {
        if (index % 2 === 1) return block;
        const lines = block.split('\n');
        return lines.map((line, lineNumber) =>
          replaceOutsideBackticks(line, tagRegex, (match) => {
            const normalizedMatch = match.trim();
            return `<span class="${tagClasses(normalizedMatch || match, 'itags-search-renderedTag')}" data-line-number="${lineNumber}">${match}</span>`;
          })
        ).join('\n');
      }).join('\n');
      // Clear blocks array to prevent memory leaks
      blocks.length = 0;
    }

    processedSection = processedSection
      .replace(REGEX.wikiLink, (_, title) => '<a href="' + escapeHtml(title) + '">' + escapeHtml(title) + '</a>');
    if (colorTodos) {
      processedSection = renderCheckboxes(processedSection);
    }
    let html = md.render(processedSection);
    // Replace markers (Unicode) with HTML spans for CSS styling
    html = html.replace(REGEX.contextMarker, '<span class="itags-context-marker"></span>');
    html = html.replace(REGEX.coreMarker, '<span class="itags-core-marker"></span>');
    return html;
  };

  for (const group of groupedResults) {
    // Render core text
    group.html = group.text.map(processSection);

    // Render expanded levels if context expansion is enabled
    if (contextExpansionStep > 0 && group.textExpanded) {
      group.htmlExpanded = group.textExpanded.map((sectionLevels: string[]) =>
        sectionLevels.map(processSection)
      );
    }
  }
  return groupedResults;
}

/**
 * Splits text into code and non-code blocks
 * @param text - Text to split
 * @returns Array of text segments alternating between non-code and code blocks
 */
function splitCodeBlocks(text: string): string[] {
  // Split by triple backticks, preserving the delimiters
  return text.split(REGEX.codeBlock);
}

/**
 * Replaces or processes hashtags outside of backtick code blocks
 * @param text - Text to process
 * @param tagRegex - Regular expression for matching tags
 * @param replaceValue - Replacement string or function applied to matches
 * @returns Processed text with replacements
 */
function replaceOutsideBackticks(
  text: string,
  tagRegex: RegExp,
  replaceValue: string | ((substring: string, ...args: any[]) => string)
): string {
  // Split the input by capturing backticks and content within them
  const segments = text.split(REGEX.backtickContent);
  let processedString = '';

  segments.forEach((segment, index) => {
    // Even indices are outside backticks; odd indices are content within backticks
    if (index % 2 === 0) {
      // Replace or mark the matches in this segment
      let processedSegment: string;
      if (typeof replaceValue === 'function') {
        processedSegment = segment.replace(tagRegex, replaceValue);
      } else {
        processedSegment = segment.replace(tagRegex, replaceValue);
      }
      processedString += processedSegment;
    } else {
      // Directly concatenate segments within backticks without alteration
      processedString += segment;
    }
  });

  return processedString;
}

/**
 * Normalizes heading levels to be within specified bounds
 * @param text - Text containing markdown headings
 * @returns Text with normalized heading levels
 */
function normalizeHeadingLevel(text: string): string {
  const minHeadingLevel = 3;
  const maxHeadingLevel = 3;

  const lines = text.split('\n');
  const processedLines = lines.map(line => {
      const headingMatch = line.match(REGEX.heading);
      
      if (headingMatch) {
          const currentHeadingLevel = headingMatch[1].length;
          const newHeadingLevel = Math.max(currentHeadingLevel, minHeadingLevel);
          const adjustedHeadingLevel = Math.min(newHeadingLevel, maxHeadingLevel);

          // Reconstruct the heading with the new level
          return `${'#'.repeat(adjustedHeadingLevel)} ${headingMatch[2]}`;
      } else {
          // If it's not a heading, return the line unchanged
          return line;
      }
  });

  return processedLines.join('\n');
}

/**
 * Formats YAML frontmatter by converting delimiters to code blocks
 * @param text - Text containing frontmatter
 * @returns Text with formatted frontmatter
 */
export function formatFrontMatter(text: string): string {
  // Replace YAML frontmatter delimiters (--- or ...) with code block backticks
  const lines = text.split('\n');
  
  // Find frontmatter boundaries
  const firstLine = lines[0].trim();
  if (firstLine === '---' || firstLine === '...') {
    lines[0] = '```yaml';
    
    // Find the closing delimiter
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (line === '---' || line === '...') {
        lines[i] = '```';
        break;
      }
    }
  }

  return lines.join('\n');
}

/// Note editing functions ///

/**
 * Updates checkbox state in a markdown task list item
 * @param message - Message containing checkbox update details
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 */
export async function setCheckboxState(
  message: PanelMessage, 
  db: NoteDatabase, 
  tagSettings: TagSettings
): Promise<void> {
  // This function modifies the checkbox state in a markdown task list item
  // line: The markdown string containing the task list item, possibly indented
  // text: The text of the task list item, in order to ensure that the line matches
  // checked: A boolean indicating the desired state of the checkbox (true for checked, false for unchecked)
  let note = await joplin.data.get(['notes', message.externalId], { fields: ['body'] });
  if (!note?.body) { return; }
  const lines: string[] = note.body.split('\n');
  clearApiResponse(note); // Clear API response after extracting data
  const line = lines[message.line];

  // Remove the leading checkbox from the text
  const text = message.text.replace(REGEX.checkboxPrefix, '');
  // Check the line to see if it contains the text
  if (!line.includes(text)) {
    console.error('Error in setCheckboxState: The line does not contain the expected text.');
    lines[message.line] = line;
  }

  // Edit the line
  const current = new RegExp(`^(\\s*- \\[)${message.source}(\\])`, 'g');
  lines[message.line] = line.replace(current, `$1${message.target}$2`);

  const newBody = lines.join('\n');
  await updateNote({externalId: message.externalId, line: message.line}, newBody, db, tagSettings);

  // Clear arrays to prevent memory leaks
  lines.length = 0;
  note = clearObjectReferences(note);
}

/**
 * Replaces a tag with a new tag across all notes
 * @param message - Message containing tag replacement details
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 * @param searchPanel - Panel ID to update
 * @param searchParams - Current search parameters
 */
async function replaceTagAll(
  message: PanelMessage,
  db: NoteDatabase,
  tagSettings: TagSettings,
  searchPanel: string,
  searchParams: QueryRecord
): Promise<GroupedResult[]> {
    const cancel = await joplin.views.dialogs.showMessageBox(
      `Are you sure you want to replace the tag ${message.oldTag} with ${message.newTag} in ALL of your notes?`);
    if (cancel) { return; }
    // update all notes with the old tag
    const notes = db.searchBy('tag', message.oldTag, false);
    for (const externalId in notes) {
      const tagRegex = new RegExp(`${escapeRegex(message.oldTag)}`, 'ig');  // Case insensitive
      const lineNumbers = Array.from(notes[externalId]);
      const texts = lineNumbers.map(() => '');  // skip text validation
      await replaceTagInText(
        externalId, lineNumbers, texts,
        tagRegex, message.newTag,
        db, tagSettings);
    }
    // Clear ResultSet to prevent memory leaks
    clearObjectReferences(notes);
    
    // update the current query
    replaceTagInQuery(searchParams, message.oldTag, message.newTag);
    // update all saved queries
    const queryNotes = db.getQueryNotes();
    for (const externalId of queryNotes) {
      let note = await joplin.data.get(['notes', externalId], { fields: ['id', 'body'] });
      if (!note) { continue; }
      const savedQuery = loadQuery(note);
      if (replaceTagInQuery(savedQuery, message.oldTag, message.newTag)) {
        await saveQuery(savedQuery, externalId);
      };
      note = clearObjectReferences(note);
    }
    // update the search panel
    await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
    await updatePanelTagData(searchPanel, db);
    const results = await runSearch(db, searchParams);
    
    // Apply sorting to maintain current sort order
    const resultSettings = await getResultSettings();
    const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
    await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

    return sortedResults;
}

/**
 * Removes a tag from all notes
 * @param message - Message containing tag removal details
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 * @param searchPanel - Panel ID to update
 * @param searchParams - Current search parameters
 */
async function removeTagAll(
  message: PanelMessage,
  db: NoteDatabase,
  tagSettings: TagSettings,
  searchPanel: string,
  searchParams: QueryRecord
): Promise<GroupedResult[]> {
  const cancel = await joplin.views.dialogs.showMessageBox(
    `Are you sure you want to remove the tag ${message.tag} from ALL of your notes?`);
  if (cancel) { return; }
  // update all notes with the old tag
  const notes = db.searchBy('tag', message.tag, false);
  for (const externalId in notes) {
    const tagRegex = new RegExp(`\\s*${escapeRegex(message.tag)}`, 'ig');  // Case insensitive
    const lineNumbers = Array.from(notes[externalId]);
    const texts = lineNumbers.map(() => '');  // skip text validation
    await replaceTagInText(
      externalId, lineNumbers, texts,
      tagRegex, '',
      db, tagSettings);
  }
  // Clear ResultSet to prevent memory leaks
  clearObjectReferences(notes);
  
  // update the search panel
  await updatePanelTagData(searchPanel, db);
  const results = await runSearch(db, searchParams);
  
  // Apply sorting to maintain current sort order
  const resultSettings = await getResultSettings();
  const sortedResults = sortResults(results, searchParams.options, tagSettings, resultSettings);
  await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);

  return sortedResults;
}

/**
 * Replaces a tag in a query configuration
 * @param query - Query configuration to update
 * @param oldTag - Tag to replace
 * @param newTag - Replacement tag
 * @returns True if query was modified, false otherwise
 */
function replaceTagInQuery(
  query: QueryRecord, 
  oldTag: string, 
  newTag: string
): boolean {
  const oldTagLower = oldTag.toLowerCase();
  let changed = false;
  for (const group of query.query) {
    for (const condition of group) {
      if (condition.tag === oldTagLower) {
        condition.tag = newTag.toLowerCase();
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Replaces a tag in specified lines of text
 * @param externalId - Note ID
 * @param lineNumbers - Line numbers to modify
 * @param texts - Text content of lines
 * @param oldTag - Tag or regex to replace
 * @param newTag - Replacement tag
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 */
export async function replaceTagInText(
  externalId: string,
  lineNumbers: number[],
  texts: string[],
  oldTag: string | RegExp,
  newTag: string,
  db: NoteDatabase,
  tagSettings: TagSettings
): Promise<void> {
  // batch replace oldTag with newTag in the given line numbers
  if (lineNumbers.length !== texts.length) {
    console.error('Error in renameTagInText: The number of line numbers does not match the number of text strings.');
    return;
  }
  let note = await joplin.data.get(['notes', externalId], { fields: ['body'] });
  if (!note?.body) { return; }
  const lines: string[] = note.body.split('\n');
  clearApiResponse(note); // Clear API response after extracting data

  for (let i = 0; i < lineNumbers.length; i++) {
    const line = lines[lineNumbers[i]];
    // Check the line to see if it contains the text
    if (!line.includes(texts[i])) {
      console.error('Error in renameTagInText: The line does not contain the expected text.', '\nLine:', line, '\nText:', texts[i]);
    }

    // Replace the old tag with the new tag
    lines[lineNumbers[i]] = line.replace(oldTag, newTag);
  }

  const newBody = lines.join('\n');
  await updateNote({externalId: externalId, line: lineNumbers[0]}, newBody, db, tagSettings);
  
  // Clear arrays to prevent memory leaks
  lines.length = 0;
  note = clearObjectReferences(note);
}

/**
 * Adds a tag to specified text
 * @param message - Message containing tag addition details
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 */
export async function addTagToText(
  message: PanelMessage,
  db: NoteDatabase,
  tagSettings: TagSettings
): Promise<void> {
  let note = await joplin.data.get(['notes', message.externalId], { fields: ['body'] });
  if (!note?.body) { return; }
  const lines: string[] = note.body.split('\n');
  clearApiResponse(note); // Clear API response after extracting data
  const line = lines[message.line];

  // Check the line to see if it contains the text
  if (!line.includes(message.text)) {
    console.error('Error in addTagToText: The line does not contain the expected text.', '\nLine:', line, '\nText:', message.text);
    return;
  }

  // Add the tag to the line
  lines[message.line] = `${line} ${message.tag}`;
  const newBody = lines.join('\n');
  await updateNote({externalId: message.externalId, line: message.line}, newBody, db, tagSettings);
  
  // Clear arrays to prevent memory leaks
  lines.length = 0;
  note = clearObjectReferences(note);
}

/**
 * Updates a note's content and processes the changes
 * @param message - Message containing note update details
 * @param newBody - New content for the note
 * @param db - Note database instance
 * @param tagSettings - Tag configuration settings
 */
async function updateNote(
  message: NoteUpdateMessage,
  newBody: string,
  db: NoteDatabase,
  tagSettings: TagSettings
): Promise<void> {
  let selectedNote = await joplin.workspace.selectedNote();
  let targetNote = await joplin.data.get(['notes', message.externalId], { fields: ['id', 'title', 'body', 'markup_language', 'is_conflict', 'updated_time', 'parent_id'] });
  if (!targetNote) { return; }
  clearApiResponse(targetNote); // Clear API response after getting note

  if (newBody !== targetNote.body) {
    await joplin.data.put(['notes', message.externalId], null, { body: newBody });

    if ((selectedNote) && (selectedNote.id === message.externalId)) {
      // Update note editor if it's the currently selected note
      try {
        await joplin.commands.execute('editor.setText', newBody);
        await joplin.commands.execute('editor.execCommand', {
          name: 'scrollToTagLine',
          args: [message.line]
        });
      } catch (error) {
        console.debug('itags.updateNote: error', error);
      }
    }

    targetNote.body = newBody;
    await processNote(db, targetNote, tagSettings);
  }
  // Clear the reference to the note to avoid memory leaks
  targetNote = clearObjectReferences(targetNote);
  selectedNote = clearObjectReferences(selectedNote);
}

/**
 * Saves a query configuration to a note
 * @param query - Query configuration to save
 * @param noteId - Optional note ID to save to (uses current note if not specified)
 * @returns The updated note body content
 */
export async function saveQuery(
  query: QueryRecord,
  noteId: string | null = null
): Promise<string> {
  // Save the query into the current note, or to given noteId
  let note:any = null;
  if (noteId) {
    note = await joplin.data.get(['notes', noteId], { fields: ['title', 'body', 'id'] });
    clearApiResponse(note); // Clear API response after getting note
  } else {
    note = await joplin.workspace.selectedNote();
  }
  if (!note) {
    return;
  }

  let newBody = '';
  const decoration = [
    `${queryStart}<span style="display: none">`,
    `</span>\n${queryEnd}`
  ];
  const record = `

${decoration[0]}
\`\`\`json
${JSON.stringify(query, null, 2)}
\`\`\`
${decoration[1]}`;
  // Apply the reader's limits before writing an unreloadable saved record.
  if (query.query.length > 0) {
    validateSavedQuerySize(query);
    if (record.length > VALIDATION_LIMITS.MAX_SAVED_QUERY_LENGTH) {
      throw new Error('Saved query record exceeds the maximum length');
    }
  }
  if (REGEX.findQuery.test(note.body)) {
    if (query.query.length === 0) {
      newBody = note.body.replace(REGEX.findQuery, '');
    } else {
      newBody = note.body.replace(REGEX.findQuery, () => record);
    }
  } else {
    newBody = note.body.replace(/\s+$/, '') + record;
    // trimming trailing spaces in note body before insertion
  }

  await joplin.data.put(['notes', note.id], null, { body: newBody });
  let currentNote = await joplin.workspace.selectedNote();
  if ((currentNote) && (note.id === currentNote.id)) {
    try {
      await joplin.commands.execute('editor.setText', newBody);
    } catch (error) {
      console.debug('itags.saveQuery: error', error);
    }
  }

  note = clearObjectReferences(note);
  currentNote = clearObjectReferences(currentNote);
  return newBody;
}

/**
 * Loads a query configuration from a note.
 * Pure parse + structural validation — no DB lookups, no async I/O.
 * Stale note/tag references are handled downstream by runSearch.
 * @param note - Note containing query
 * @returns Loaded query configuration
 */
export function loadQuery(note: any): QueryRecord {
  const record = note.body.match(REGEX.findQuery);
  let loadedQuery: QueryRecord = { query: [[]], filter: '', displayInNote: 'false', mode: 'dnf' };
  if (record) {
    try {
      // Strip the code block delimiters, and remove decorations
      if (!record[1]) {
        throw new Error('Query record is empty');
      }

      if (record[1].length > VALIDATION_LIMITS.MAX_SAVED_QUERY_LENGTH) {
        throw new Error('Saved query exceeds the maximum length');
      }
      let jsonContent = record[1].trim();

      // Handle markdown code block format: ```json\n...content...\n```
      const jsonBlockMatch = jsonContent.match(/```json\s*\n([\s\S]*?)\n```/);
      if (jsonBlockMatch) {
        jsonContent = jsonBlockMatch[1].trim();
      } else {
        // Try alternative format without language specifier: ```\n...content...\n```
        const genericBlockMatch = jsonContent.match(/```\s*\n([\s\S]*?)\n```/);
        if (genericBlockMatch) {
          jsonContent = genericBlockMatch[1].trim();
        } else {
          // Backward compatibility: Handle raw JSON or mixed format
          // Remove any trailing ``` markers (legacy format support)
          jsonContent = jsonContent.split('```')[0].trim();
        }
      }

      if (!jsonContent) {
        throw new Error('No JSON content found in query');
      }

      const savedQuery = validateQuery(JSON.parse(jsonContent));
      if (savedQuery.query && (savedQuery.filter !== null) && (savedQuery.displayInNote !== null)) {
        loadedQuery = savedQuery;
      }
    } catch (error) {
      console.debug('Error loading query:', error.message);
    }
  }
  return loadedQuery;
}

/**
 * Validates the structure and options of a parsed query.
 * No DB lookups — conditions referencing deleted notes are kept as-is;
 * runSearch handles them gracefully at query time.
 * @param query - Raw parsed query configuration
 * @returns Structurally validated query configuration
 */
function validateSavedQuerySize(query: QueryRecord): void {
  if (!query || !Array.isArray(query.query)) throw new Error('Invalid saved query');
  if (JSON.stringify(query.query).length > VALIDATION_LIMITS.MAX_QUERY_LENGTH) {
    throw new Error('Saved query conditions exceed the maximum length');
  }
  if (typeof query.filter === 'string' && query.filter.length > VALIDATION_LIMITS.MAX_FILTER_LENGTH) {
    throw new Error('Saved query filter exceeds the maximum length');
  }
}

function validateQuery(query: QueryRecord): QueryRecord {
  validateSavedQuerySize(query);
  // Use the same condition limits and field validation as interactive queries.
  validatePanelQuery(query.query);
  if (typeof query.filter !== 'string') {
    query.filter = null;
  }
  if (typeof query.displayInNote !== 'string') {
    query.displayInNote = query.displayInNote ? 'list' : 'false';
  }

  // Validate condition format and filter out malformed entries
  let queryGroups = query.query;
  for (let [ig, group] of queryGroups.entries()) {
    for (let [ic, condition] of group.entries()) {
      const format = ((typeof condition.negated == 'boolean') &&
        ((typeof condition.tag == 'string') ||
         ((typeof condition.title == 'string') && (typeof condition.externalId == 'string')))) ||
         ((typeof condition.minValue == 'string') || (typeof condition.maxValue == 'string'));
      if (!format) {
        console.warn('validateQuery: skipping malformed condition:', JSON.stringify(condition));
        group[ic] = null;
      }
    }
    queryGroups[ig] = group.filter((condition: any) => (condition));
  }
  // Filter empty groups
  query.query = queryGroups.filter((group: any) => group.length > 0);

  // Postcondition: ensure query is never bare [] (must be [[]])
  if (query.query.length === 0) {
    console.debug('validateQuery: all conditions filtered out, resetting to [[]]');
    query.query = [[]];
  }

  // Validate and default mode
  if (!query.mode || !['dnf', 'cnf'].includes(query.mode)) {
    if (query.mode) {
      console.warn('validateQuery: invalid mode:', query.mode);
    }
    query.mode = 'dnf';
  }

  // Normalise sort order if present
  if (query.options?.sortOrder) {
    query.options.sortOrder = ensureSortOrderString(query.options.sortOrder);
    const normalizedSortOrder = normalizeSortOrder(query.options.sortOrder);
    if (normalizedSortOrder) {
      query.options.sortOrder = normalizedSortOrder.join(',');
    } else {
      query.options.sortOrder = 'desc';
    }
  }

  // Normalise sortBy if present
  if (query.options?.sortBy) {
    query.options.sortBy = ensureSortByString(query.options.sortBy);
  }

  // Validate resultGrouping — delete if invalid instead of falling back to settings
  if (query.options?.resultGrouping) {
    const validGroupingModes = getStandardGroupingKeys();
    if (!(typeof query.options.resultGrouping === 'string' &&
        validGroupingModes.includes(query.options.resultGrouping))) {
      console.warn('validateQuery: invalid resultGrouping:', query.options.resultGrouping);
      delete query.options.resultGrouping;
    }
  }

  // Validate limit — must be a positive integer
  if (query.options?.limit != null) {
    const limit = Number(query.options.limit);
    if (!Number.isInteger(limit) || limit <= 0) {
      console.warn('validateQuery: invalid limit:', query.options.limit);
      delete query.options.limit;
    } else {
      query.options.limit = limit;
    }
  }

  // Validate resultToggle — must be a boolean
  if (query.options?.resultToggle != null) {
    if (typeof query.options.resultToggle !== 'boolean') {
      console.warn('validateQuery: invalid resultToggle:', query.options.resultToggle);
      delete query.options.resultToggle;
    }
  }

  return query;
}

/**
 * Updates the query display in the search panel
 * @param panel - Panel ID to update
 * @param query - Query configuration
 * @param filter - Query filter string
 * @param mode - Query interpretation mode ('dnf' or 'cnf')
 */
export async function updatePanelQuery(
  panel: string,
  query: Query[][],
  filter: string,
  mode?: 'dnf' | 'cnf'
): Promise<void> {
  // Send the query to the search panel
  if (!query || query.length ===0 || query[0].length === 0) {
    return;
  }
  const visible = await joplin.views.panels.visible(panel);
  if (!visible) { return; }
  await joplin.views.panels.postMessage(panel, {
    name: 'updateQuery',
    query: JSON.stringify(query),
    filter: filter,
    mode: mode || 'dnf',
  });
}

/**
 * Shows the custom sort configuration dialog
 * @param currentSortBy Current sort by value
 * @param currentSortOrder Current sort order value
 * @param searchPanel Panel ID to update
 * @param searchParams Current search parameters
 * @param tagSettings Tag configuration settings
 * @param lastSearchResults Last search results for re-sorting
 */
async function showCustomSortDialog(
  currentSortBy: string,
  currentSortOrder: string,
  searchPanel: string,
  searchParams: QueryRecord,
  tagSettings: TagSettings,
  lastSearchResults: GroupedResult[]
): Promise<void> {
  try {
    if (!sortDialogHandle) {
      throw new Error('Sort dialog not initialized');
    }
    // If on mobile, dismiss plugin panels
    if (versionInfo.toggleEditorSupport) {
      try {
        await joplin.commands.execute('dismissPluginPanels');
      } catch {
        // Ignore errors (not on mobile, or old version)
      }
    }

    // Ensure we have valid strings for the dialog with proper fallbacks
    const validSortBy = currentSortBy || 'modified';
    const validSortOrder = currentSortOrder || 'desc';

    await joplin.views.dialogs.setHtml(sortDialogHandle, `
      <h2>Custom Sort</h2>
      <form class="sortConfigForm" name="sort-config-form">
        <div style="margin-bottom: 10px;">
          <label for="sortBy" style="display: block; margin-bottom: 3px; font-weight: bold;">Sort by:</label>
          <input type="text" id="sortBy" name="sortBy" value="${escapeHtml(validSortBy)}"
                 placeholder="tag1,tag2 or modified,title"
                 style="width: 95%; padding: 4px; border: 1px solid rgb(118, 118, 118); border-radius: 3px; color: var(--joplin-color); background-color: var(--joplin-background-color);" />
          <small style="opacity: 0.7; font-size: 10px;">
            Tags or fields (modified, created, title, notebook), comma-separated
          </small>
        </div>
        <div style="margin-bottom: 10px;">
          <label for="sortOrder" style="display: block; margin-bottom: 3px; font-weight: bold;">Order:</label>
          <input type="text" id="sortOrder" name="sortOrder" value="${escapeHtml(validSortOrder)}"
                 placeholder="asc,desc or desc"
                 style="width: 95%; padding: 4px; border: 1px solid rgb(118, 118, 118); border-radius: 3px; color: var(--joplin-color); background-color: var(--joplin-background-color);" />
          <small style="opacity: 0.7; font-size: 10px;">
            asc or desc for each field, comma-separated. Default: asc
          </small>
        </div>
      </form>
      <style onload="document.getElementById('sortBy').focus();" src="#"></style>
    `);

    // Add buttons to the dialog
    await joplin.views.dialogs.setButtons(sortDialogHandle, [
      { id: "ok", title: "OK" },
      { id: "cancel", title: "Cancel" }
    ]);

    // Make dialog size adapt to content
    await joplin.views.dialogs.setFitToContent(sortDialogHandle, true);

    const result = await joplin.views.dialogs.open(sortDialogHandle);
    
    if (result.id === 'ok') {
      // Get the form data with proper validation
      const rawSortBy = result.formData?.['sort-config-form']?.sortBy || '';
      const rawSortOrderInput = result.formData?.['sort-config-form']?.sortOrder || '';

      // Ensure we have valid strings
      const sortBy = ensureSortByString(rawSortBy.trim());
      const sortOrderInput = ensureSortOrderString(rawSortOrderInput.trim() || 'asc');

      if (sortBy && sortBy !== 'modified') { // Only proceed if we have a non-default sortBy
        // Normalize the sort order input
        const normalizedSortOrder = normalizeSortOrder(sortOrderInput);

        if (!normalizedSortOrder) {
          // Show error dialog for invalid sort order
          await joplin.views.dialogs.showMessageBox(
            `Invalid sort order: "${rawSortOrderInput}"\n\n` +
            'Please use "asc" or "desc" values, comma-separated.\n' +
            'Examples: "asc", "desc,asc", "ascending,descending"'
          );
          return;
        }

        // Update search parameters
        if (!searchParams.options) {
          searchParams.options = {};
        }
        searchParams.options.sortBy = sortBy;
        searchParams.options.sortOrder = normalizedSortOrder.join(',');

        // Add the custom sort option to the dropdown and apply it
        await joplin.views.panels.postMessage(searchPanel, {
          name: 'updateResults',
          results: JSON.stringify([]), // Empty results to trigger UI update
          query: JSON.stringify(searchParams.query),
          sortBy: sortBy,
          sortOrder: normalizedSortOrder.join(','),
        });

        // Apply sorting to existing results if available
        if (lastSearchResults && lastSearchResults.length > 0) {
          const resultSettings = await getResultSettings();
          const sortedResults = sortResults(lastSearchResults, searchParams.options, tagSettings, resultSettings);
          await updatePanelResults(searchPanel, sortedResults, searchParams.query, searchParams.options);
        }
      }
    }
  } catch (error) {
    console.error('Error in showCustomSortDialog:', error);
    await joplin.views.dialogs.showMessageBox('Failed to open sort configuration dialog: ' + error.message);
  }
}

/**
 * Sets or clears a per-query option based on whether it differs from the
 * global default. Stores only actual overrides so saved queries stay lean
 * and continue to inherit changed global defaults.
 * @param searchParams - Current query record (mutated in place)
 * @param key - Option key to set or clear
 * @param value - Normalised value from the panel
 * @param globalDefault - Current global setting value
 */
function setQueryOption(
  searchParams: QueryRecord,
  key: string,
  value: any,
  globalDefault: any,
): void {
  if (value === globalDefault) {
    // Matches global default — remove override
    if (searchParams.options) {
      delete searchParams.options[key];
      if (Object.keys(searchParams.options).length === 0) {
        searchParams.options = undefined;
      }
    }
  } else {
    // Differs from global — store as override
    if (!searchParams.options) { searchParams.options = {}; }
    searchParams.options[key] = value;
  }
}

/**
 * Ensures sortOrder is always a valid string with proper fallbacks
 * @param sortOrder - Raw sort order input (any type)
 * @returns Normalized sort order string
 */
function ensureSortOrderString(sortOrder: any): string {
  // Handle null, undefined, or non-string types
  if (!sortOrder || typeof sortOrder !== 'string') {
    return 'desc'; // Default fallback
  }

  // Handle empty string
  if (sortOrder.trim() === '') {
    return 'desc';
  }

  return sortOrder.toLowerCase().trim();
}

/**
 * Ensures sortBy is always a valid string with proper fallbacks
 * @param sortBy - Raw sort by input (any type)
 * @returns Normalized sort by string
 */
function ensureSortByString(sortBy: any): string {
  // Handle null, undefined, or non-string types
  if (!sortBy || typeof sortBy !== 'string') {
    return 'modified'; // Default fallback
  }

  // Handle empty string
  if (sortBy.trim() === '') {
    return 'modified';
  }

  return sortBy.toLowerCase().trim();
}

/**
 * Normalizes sort order input to a standardized array format
 * @param sortOrder - Validated sort order string (comma-separated)
 * @returns Normalized array of 'asc'/'desc' values, or null if invalid
 */
function normalizeSortOrder(sortOrder: string): string[] | null {
  try {
    // Handle comma-separated string input
    const orderArray = sortOrder.split(',').map(s => s.trim().toLowerCase());

    // Normalize each value to 'asc' or 'desc'
    const normalized = orderArray.map((order, index) => {
      if (order.startsWith('a')) return 'asc';
      if (order.startsWith('d')) return 'desc';
      if (order === '') return 'asc'; // Default to ascending for empty values
      throw new Error(`Invalid sort order: "${sortOrder}". Invalid value "${order}" at position ${index + 1}. Use "asc" or "desc".`);
    });

    return normalized;
  } catch (error) {
    console.error('Error normalizing sort order:', error);
    return null;
  }
}

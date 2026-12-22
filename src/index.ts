import joplin from 'api';
import { ContentScriptType, MenuItemLocation, ToolbarButtonLocation } from 'api/types';
import * as debounce from 'lodash.debounce';
import { getConversionSettings, getNoteViewSettings, getTagSettings, registerSettings, getResultSettings, excludeNotebook, includeNotebook, DEFAULT_QUERY_MODE, invalidateSettingsCache } from './settings';
import { convertAllNotesToInlineTags, convertAllNotesToJoplinTags, convertNoteToInlineTags, convertNoteToJoplinTags } from './converter';
import { getNavTagLines, TagCount, TagLine, updateNavPanel, setNavPanelScope } from './navPanel';
import { DatabaseManager, processAllNotes, processNote } from './db';
import { createTableEntryNote, displayInAllNotes, displayResultsInNote, removeResults, viewList, TagSeparatorType } from './noteView';
import { ViewScopeError } from './viewSharing';
import { runPanelSearch, GroupedResult } from './search';
import { QueryRecord, focusSearchPanel, registerSearchPanel, updatePanelResults, updatePanelSettings, saveQuery, loadQuery, updatePanelQuery, processMessage, updatePanelTagData, updatePanelNoteData } from './searchPanel';
import { RELEASE_NOTES } from './release';
import { parseDateTag } from './parser';
import type { LineReplacement } from './replaceText';
import { clearAllTagConversionData } from './tracker';
import { clearObjectReferences, clearApiResponse, createManagedInterval, getMemoryManager } from './memory';

let searchParams: QueryRecord = { query: [[]], filter: '', displayInNote: 'false', mode: DEFAULT_QUERY_MODE };
let currentTableColumns: string[] = [];
let currentTableDefaultValues: { [key: string]: string } = {};
let currentTableColumnSeparators: { [key: string]: TagSeparatorType } = {};
let lastSearchResults: GroupedResult[] = []; // Cache for search results

// Store for collapsed/expanded state of note cards in the search panel
let savedNoteState: { [key: string]: boolean } = {};

// Track panel visibility locally to avoid IPC roundtrips
let searchPanelVisible = true;
let navPanelVisible = true;

/**
 * Returns the tag at the cursor position in the given line, or null if none.
 */
function findTagAtCursor(lineInfo: { cursorPosition: number, lineStart: number, lineContent: string }, tagRegex: RegExp): string | null {
  tagRegex.lastIndex = 0;
  const posInLine = lineInfo.cursorPosition - lineInfo.lineStart;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(lineInfo.lineContent)) !== null) {
    if (match.index <= posInLine && posInLine <= match.index + match[0].length) {
      return match[0];
    }
  }
  return null;
}

/**
 * Ensures the search panel is visible and registered.  No-op if already
 * visible.  Returns true if the panel was newly shown.
 */
async function ensureSearchPanelVisible(searchPanel: string): Promise<boolean> {
  if (searchPanelVisible) { return false; }
  await joplin.views.panels.show(searchPanel);
  searchPanelVisible = true;
  await registerSearchPanel(searchPanel);
  await joplin.settings.setValue('itags.searchPanelVisible', true);
  return true;
}

/**
 * Updates the search panel with the given query, settings, and results.
 * Assumes the panel is already visible.
 */
async function refreshSearchPanel(
  searchPanel: string,
  params: QueryRecord,
): Promise<void> {
  await updatePanelQuery(searchPanel, params.query, params.filter, params.mode);
  await updatePanelSettings(searchPanel, params);
  const results = await runPanelSearch(DatabaseManager.getDatabase(), params);
  lastSearchResults = results;
  await updatePanelResults(searchPanel, results, params.query, params.options);
}

/**
 * Main plugin registration and initialization
 */
joplin.plugins.register({
  onStart: async function() {
    await registerSettings();

    let releaseNotes = await joplin.settings.value('itags.releaseNotes');

    /**
     * Processes tags for the currently selected note with debouncing
     * Updates the search panel with new tag data and search results
     */
    const processNoteTags = debounce(async () => {
      let note = await joplin.workspace.selectedNote();
      if (!note) { return; }
      const tagSettings = await getTagSettings();
      await processNote(DatabaseManager.getDatabase(), note, tagSettings);
      note = clearObjectReferences(note);

      // Update tags
      await updatePanelTagData(searchPanel, DatabaseManager.getDatabase());

      // Update search results
      const results = await runPanelSearch(DatabaseManager.getDatabase(), searchParams);
      lastSearchResults = results; // Cache the results
      await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
    }, 1000);

    // Periodic conversion of tags
    const periodicConversion: number = await joplin.settings.value('itags.periodicConversion');
    if (periodicConversion > 0) {
      createManagedInterval(async () => {
        await convertAllNotesToJoplinTags();
      }, periodicConversion * 60 * 1000, 'Periodic tag conversion');
    }

    await joplin.contentScripts.register(
      ContentScriptType.CodeMirrorPlugin,
      'cm5scroller',
      './cm5scroller.js',
    );
    await joplin.contentScripts.register(
      ContentScriptType.CodeMirrorPlugin,
      'cm6scroller',
      './cm6scroller.js',
    );
    await joplin.contentScripts.register(
      ContentScriptType.CodeMirrorPlugin,
      'replaceText',
      './replaceText.js',
    );
    if (await joplin.settings.value('itags.renderTags')) {
      await joplin.contentScripts.register(
        ContentScriptType.MarkdownItPlugin,
        'itagsTagRenderer',
        './tagMarkdownItPlugin.js',
      );
    }
    const highlightTags = await joplin.settings.value('itags.highlightTags');
    const highlightCheckboxes = await joplin.settings.value('itags.highlightCheckboxes');
    if (highlightTags || highlightCheckboxes) {
      // Handler before registration: an editor mounting between the two awaits
      // would post getTagStyleSettings into the void, and the content script
      // would silently fall back to the default regex and no user CSS.
      await joplin.contentScripts.onMessage('itagsTagStyle', async (message: any) => {
        if (message?.name !== 'getTagStyleSettings') { return null; }
        // Read on every request, so a changed regex or stylesheet reaches the
        // next editor to mount. Turning a highlighter on or off still needs a
        // restart: an extension cannot be taken off a live editor, and Joplin
        // keeps one across notes.
        const settings = await joplin.settings.values([
          'itags.tagRegex', 'itags.excludeRegex', 'itags.tagStyle',
          'itags.highlightTags', 'itags.highlightCheckboxes',
        ]);
        return {
          tagRegex: settings['itags.tagRegex'] as string,
          excludeRegex: settings['itags.excludeRegex'] as string,
          css: settings['itags.tagStyle'] as string,
          tags: settings['itags.highlightTags'] as boolean,
          checkboxes: settings['itags.highlightCheckboxes'] as boolean,
        };
      });
      await joplin.contentScripts.register(
        ContentScriptType.CodeMirrorPlugin,
        'itagsTagStyle',
        './cm6tagStyle.js',
      );
    }
    if (await joplin.settings.value('itags.renderFrontMatter')) {
      await joplin.contentScripts.register(
        ContentScriptType.MarkdownItPlugin,
        'fmMarkdownitPlugin',
        './fmMarkdownitPlugin.js',
      );
    };
    if (await joplin.settings.value('itags.highlightFrontMatter')) {
      await joplin.contentScripts.register(
        ContentScriptType.CodeMirrorPlugin,
        'cm6-yaml-frontmatter',
        './cm6frontmatter.js',
      );
    }

    // Search panel
    await processAllNotes();
    const searchPanel = await joplin.views.panels.create('itags.searchPanel');
    await joplin.views.panels.onMessage(searchPanel, async (message: any) => {
      try {
        const tagSettings = await getTagSettings();
        lastSearchResults = await processMessage(message, searchPanel, DatabaseManager.getDatabase(), searchParams, tagSettings, savedNoteState, lastSearchResults);
        clearObjectReferences(message);
      } catch (error) {
        console.error('Tag Navigator: search panel message handler error:', error);
      }
    });
    await registerSearchPanel(searchPanel);

    // Hide panels on startup if settings say so
    if (!await joplin.settings.value('itags.searchPanelVisible')) {
      await joplin.views.panels.hide(searchPanel);
      searchPanelVisible = false;
    }

    /**
     * Extends the current search query by forwarding the tag to the search
     * panel, which owns the live query state. The panel calls handleTagClick
     * (add to last group / toggle negation) then sendSearchMessage, which
     * flows the updated query back to the main process.
     * Shows the search panel if hidden.
     */
    const extendQuery = async (tag: string) => {
      if (!searchPanelVisible) {
        await joplin.views.panels.show(searchPanel);
        searchPanelVisible = true;
        await registerSearchPanel(searchPanel);
        // Sync current query state so the panel can extend it
        await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
        await updatePanelSettings(searchPanel, searchParams);
      }
      await joplin.views.panels.postMessage(searchPanel, {
        name: 'extendQuery',
        tag: tag,
      });
    };

    // Note navigation panel
    const navPanel = await joplin.views.panels.create('itags.navPanel');
    if (!await joplin.settings.value('itags.navPanelVisible')) {
      await joplin.views.panels.hide(navPanel);
      navPanelVisible = false;
    }
    let tagLines: TagLine[] = [];
    let tagCount: TagCount = {};

    /**
     * Updates the database and all UI components:
     * - Updates tag and note data in search panel
     * - Updates search results
     * - Updates note view if enabled
     * - Updates navigation panel if visible
     */
    const periodicDBUpdate: number = await joplin.settings.value('itags.periodicDBUpdate');
    const updateDB = async (clearFirst = false) => {
      if (clearFirst) { DatabaseManager.clearDatabase(); }
      await processAllNotes(); // update DB

      // Update tags & notes
      await updatePanelTagData(searchPanel, DatabaseManager.getDatabase());
      await updatePanelNoteData(searchPanel, DatabaseManager.getDatabase());

      try {
        const results = await runPanelSearch(DatabaseManager.getDatabase(), searchParams);
        lastSearchResults = results;
        await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
      } catch (error) {
        // A missing notebook in the panel query should not hold up independent saved views.
        if (!(error instanceof ViewScopeError)) throw error;
      }

      // Update note view
      if (await joplin.settings.value('itags.periodicNoteUpdate')) {
        const result = await displayInAllNotes(DatabaseManager.getDatabase());
        if (result) {
          currentTableColumns = result.tableColumns;
          currentTableDefaultValues = result.tableDefaultValues;
          currentTableColumnSeparators = result.tableColumnSeparators;
        }
      }

      // Update navigation panel
      if (navPanelVisible) {
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        if (note.body) {
          [tagLines, tagCount] = await getNavTagLines(note.body);
        }
        await updateNavPanel(navPanel, tagLines, tagCount);
        note = clearObjectReferences(note);
      }
    }
    if (periodicDBUpdate > 0) {
      createManagedInterval(updateDB, periodicDBUpdate * 60 * 1000, 'Periodic database update');
    }

    joplin.workspace.onNoteSelectionChange(async () => {
      if (releaseNotes !== RELEASE_NOTES.version) {
        releaseNotes = RELEASE_NOTES.version;
        await joplin.settings.setValue('itags.releaseNotes', RELEASE_NOTES.version);
        await joplin.views.dialogs.showMessageBox(RELEASE_NOTES.notes);
      }
      // Reset table columns and default values
      currentTableColumns = [];
      currentTableDefaultValues = {};
      currentTableColumnSeparators = {};
      // Search panel update
      let note = await joplin.workspace.selectedNote();
      if (!note) { return; }
      const savedQuery = loadQuery(note);
      const autoLoadQuery = await joplin.settings.value('itags.autoLoadQuery');
      if (autoLoadQuery && savedQuery.query && savedQuery.query.length > 0 && savedQuery.query[0].length > 0) {
        // Updating this variable will ensure it's sent to the panel on initPanel
        searchParams = savedQuery;
        await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
        // Update panel settings to reflect the loaded query's options
        await updatePanelSettings(searchPanel, searchParams);
      }

      // Update results in note
      const viewSettings = await getNoteViewSettings();
      if (viewSettings.updateViewOnOpen) {
        if (viewList.includes(savedQuery.displayInNote)) {
          const tagSettings = await getTagSettings();
          const resultSettings = await getResultSettings();
          const result = await displayResultsInNote(DatabaseManager.getDatabase(), note, tagSettings, viewSettings, resultSettings);
          if (result) {
            currentTableColumns = result.tableColumns;
            currentTableDefaultValues = result.tableDefaultValues;
            currentTableColumnSeparators = result.tableColumnSeparators;
          }
        } else {
          await removeResults(note);
        }
      }

      // Navigation panel update
      if (navPanelVisible) {
        [tagLines, tagCount] = await getNavTagLines(note.body);
        await updateNavPanel(navPanel, tagLines, tagCount);
      }

      note = clearObjectReferences(note);

      if (searchParams.query.flatMap(x => x).some(x => x.externalId == 'current')) {
        // Update search results
        const results = await runPanelSearch(DatabaseManager.getDatabase(), searchParams);
        lastSearchResults = results; // Cache the results
        await updatePanelResults(searchPanel, results, searchParams.query, searchParams.options);
      }
    });

    await joplin.commands.register({
      name: 'itags.refreshPanel',
      label: 'Navigation panel: Refresh',
      iconName: 'fas fa-sync',
      execute: async () => {
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        [tagLines, tagCount] = await getNavTagLines(note.body);
        await updateNavPanel(navPanel, tagLines, tagCount);
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.toggleNav',
      label: 'Navigation panel: Toggle',
      iconName: 'fas fa-tags',
      execute: async () => {
        if (navPanelVisible) {
          await joplin.views.panels.hide(navPanel);
          navPanelVisible = false;
          try { await joplin.commands.execute('editor.focus'); }
          catch (error) { console.debug('itags.toggleNav: editor.focus error', error); }
        } else {
          await joplin.views.panels.show(navPanel);
          navPanelVisible = true;
          await joplin.commands.execute('itags.refreshPanel');
        }
        await joplin.settings.setValue('itags.navPanelVisible', navPanelVisible);
      },
    });

    await joplin.commands.register({
      name: 'itags.toggleSearch',
      label: 'Search panel: Toggle',
      iconName: 'fas fa-tags',
      execute: async () => {
        if (searchPanelVisible) {
          await joplin.views.panels.hide(searchPanel);
          searchPanelVisible = false;
          await joplin.settings.setValue('itags.searchPanelVisible', false);
          try { await joplin.commands.execute('editor.focus'); }
          catch (error) { console.debug('itags.toggleSearch: editor.focus error', error); }
        } else {
          await ensureSearchPanelVisible(searchPanel);
          await focusSearchPanel(searchPanel);
          await refreshSearchPanel(searchPanel, searchParams);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.focusSearch',
      label: 'Search panel: Focus',
      iconName: 'fas fa-tags',
      execute: async () => {
        if (await ensureSearchPanelVisible(searchPanel)) {
          await refreshSearchPanel(searchPanel, searchParams);
        }
        await focusSearchPanel(searchPanel);
      },
    });

    await joplin.commands.register({
      name: 'itags.loadQuery',
      label: 'Search panel: Load query from note',
      iconName: 'fas fa-dharmachakra',
      execute: async () => {
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        const savedQuery = loadQuery(note);
        if (savedQuery.query && savedQuery.query.length > 0 && savedQuery.query[0].length > 0) {
          // Updating this variable will ensure it's sent to the panel on initPanel
          searchParams = savedQuery;
          await updatePanelQuery(searchPanel, searchParams.query, searchParams.filter, searchParams.mode);
          // Update panel settings to reflect the loaded query's options
          await updatePanelSettings(searchPanel, searchParams);
        }
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.searchTagAtCursor',
      label: 'Search tag at cursor',
      iconName: 'fas fa-search',
      execute: async () => {
        try {
          // Get current line content and cursor position from the editor
          const lineInfo = await joplin.commands.execute('editor.execCommand', {
            name: 'getCurrentLine'
          });
          if (!lineInfo) { return; }

          const tagSettings = await getTagSettings();
          const tagAtCursor = findTagAtCursor(lineInfo, tagSettings.tagRegex);
          if (!tagAtCursor) { return; }

          // Search for the tag (same pattern as navPanel searchTag)
          searchParams = {
            query: [[{ tag: tagAtCursor, negated: false }]],
            filter: '',
            displayInNote: 'false',
            mode: DEFAULT_QUERY_MODE,
          };
          await ensureSearchPanelVisible(searchPanel);
          await refreshSearchPanel(searchPanel, searchParams);
        } catch (error) {
          console.debug('itags.searchTagAtCursor: error', error);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.extendQueryAtCursor',
      label: 'Add tag to search',
      iconName: 'fas fa-search-plus',
      execute: async () => {
        try {
          const lineInfo = await joplin.commands.execute('editor.execCommand', {
            name: 'getCurrentLine'
          });
          if (!lineInfo) { return; }

          const tagSettings = await getTagSettings();
          const tagAtCursor = findTagAtCursor(lineInfo, tagSettings.tagRegex);
          if (!tagAtCursor) { return; }

          await extendQuery(tagAtCursor);
        } catch (error) {
          console.debug('itags.extendQueryAtCursor: error', error);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.toggleNoteView',
      label: 'Note view: Toggle',
      iconName: 'fas fa-dharmachakra',
      execute: async () => {
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        const query = loadQuery(note);
        // toggle display
        const extendedViewList = [...viewList, 'false'];
        const i = extendedViewList.findIndex(x => x === query.displayInNote);
        if (i === -1) {
          query.displayInNote = 'list';
        } else {
          query.displayInNote = extendedViewList[(i + 1) % extendedViewList.length];
        }

        note.body = await saveQuery(query);
        if (viewList.includes(query.displayInNote)) {
          const tagSettings = await getTagSettings();
          const viewSettings = await getNoteViewSettings();
          const resultSettings = await getResultSettings();
          const result = await displayResultsInNote(DatabaseManager.getDatabase(), note, tagSettings, viewSettings, resultSettings);
          if (result) {
            currentTableColumns = result.tableColumns;
            currentTableDefaultValues = result.tableDefaultValues;
            currentTableColumnSeparators = result.tableColumnSeparators;
          }
        } else {
          await removeResults(note);
          currentTableColumns = [];
          currentTableDefaultValues = {};
          currentTableColumnSeparators = {};
        }
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.refreshNoteView',
      label: 'Note view: Refresh',
      iconName: 'fas fa-sync',
      execute: async (manual = true) => {
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        const tagSettings = await getTagSettings();
        const viewSettings = await getNoteViewSettings();
        const resultSettings = await getResultSettings();
        const result = await displayResultsInNote(DatabaseManager.getDatabase(), note, tagSettings, viewSettings, resultSettings, manual);
        if (result) {
          currentTableColumns = result.tableColumns;
          currentTableDefaultValues = result.tableDefaultValues;
          currentTableColumnSeparators = result.tableColumnSeparators;
        }
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.updateDB',
      label: 'Inline-tags: Update database',
      iconName: 'fas fa-database',
      execute: () => updateDB(true),
    });

    await joplin.commands.register({
      name: 'itags.convertNoteToJoplinTags',
      label: "Convert note: INLINE-TAGS → joplin tags",
      iconName: 'fas fa-tags',
      execute: async () => {
        // Get the selected note
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }

        const tagSettings = await getTagSettings();
        const conversionSettings = await getConversionSettings();
        await convertNoteToJoplinTags(note, tagSettings, conversionSettings);
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.convertAllNotesToJoplinTags',
      label: "Convert all notes: INLINE-TAGS → joplin tags",
      iconName: 'fas fa-tags',
      execute: async () => {
        // Confirmation dialog
        const confirm = await joplin.views.dialogs.showMessageBox('Are you sure you want to convert all notes to Joplin tags?');
        if (confirm === 0) {
          await convertAllNotesToJoplinTags();
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.convertNoteToInlineTags',
      label: "Convert note: joplin tags → INLINE-TAGS",
      iconName: 'fas fa-tags',
      execute: async () => {
        // Get the selected note
        let note = await joplin.workspace.selectedNote();
        if (!note) { return; }

        const conversionSettings = await getConversionSettings();
        const tagSettings = await getTagSettings();
        await convertNoteToInlineTags(note, conversionSettings, tagSettings);
        note = clearObjectReferences(note);
        note = await joplin.workspace.selectedNote();
        if (!note) { return; }
        try {
          await joplin.commands.execute('editor.setText', note.body);
        } catch (error) {
          console.debug('itags.convertNoteToInlineTags: error', error);
        }
        note = clearObjectReferences(note);
      },
    });

    await joplin.commands.register({
      name: 'itags.convertAllNotesToInlineTags',
      label: "Convert all notes: joplin tags → INLINE-TAGS",
      iconName: 'fas fa-tags',
      execute: async () => {
        // Confirmation dialog
        const confirm = await joplin.views.dialogs.showMessageBox('Are you sure you want to convert all notes to inline tags?');
        if (confirm === 0) {
          const conversionSettings = await getConversionSettings();
          await convertAllNotesToInlineTags(conversionSettings);
          let note = await joplin.workspace.selectedNote();
          if (!note) { return; }
          try {
            await joplin.commands.execute('editor.setText', note.body);
          } catch (error) {
            console.debug('itags.convertAllNotesToInlineTags: error', error);
          }
          note = clearObjectReferences(note);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.replaceDateTags',
      label: 'Replace date tags in current lines',
      iconName: 'fas fa-clock',
      execute: async () => {
        try {
          // Get current line(s) content from the editor
          const lineInfo = await joplin.commands.execute('editor.execCommand', {
            name: 'getSelectedLines'
          });

          if (!lineInfo || !lineInfo.lines || lineInfo.lines.length === 0) {
            // Fallback to current line if no selection
            const currentLineInfo = await joplin.commands.execute('editor.execCommand', {
              name: 'getCurrentLine'
            });
            
            if (!currentLineInfo) {
              await joplin.views.dialogs.showMessageBox('Unable to get current line content from editor.');
              return;
            }
            
            lineInfo.lines = [currentLineInfo];
          }

          const tagSettings = await getTagSettings();

          // Keep original match offsets so each tag maps the cursor independently.
          const replacements: LineReplacement[][] = lineInfo.lines.map(line => {
            const changes: LineReplacement[] = [];
            const tagRegex = new RegExp(tagSettings.tagRegex.source, tagSettings.tagRegex.flags);
            for (const match of line.lineContent.matchAll(tagRegex)) {
              const processedTag = parseDateTag(match[0], tagSettings);
              if (processedTag !== match[0]) {
                changes.push({ from: match.index, to: match.index + match[0].length, insert: processedTag });
              }
            }
            return changes;
          });

          if (!replacements.some(changes => changes.length > 0)) {
            await joplin.views.dialogs.showMessageBox('No date tags found to replace in the current line(s).');
            return;
          }

          // Replace the content in the editor
          if (lineInfo.lines.length === 1) {
            // Single line replacement
            await joplin.commands.execute('editor.execCommand', {
              name: 'replaceCurrentLine',
              args: [replacements[0]]
            });
          } else {
            // Multiple lines replacement
            const processedLines = lineInfo.lines.map((line, index) => {
              let content = line.lineContent;
              // Work backwards so earlier replacements retain their original offsets.
              for (const change of replacements[index].slice().reverse()) {
                content = content.slice(0, change.from) + change.insert + content.slice(change.to);
              }
              return content;
            });
            await joplin.commands.execute('editor.execCommand', {
              name: 'replaceSelectedLines',
              args: [processedLines]
            });
          }

          // Update the database for the current note
          let note = await joplin.workspace.selectedNote();
          if (note) {
            // Get the updated note content
            const updatedNote = await joplin.workspace.selectedNote();
            await processNote(DatabaseManager.getDatabase(), updatedNote, tagSettings);
            note = clearObjectReferences(note);
          }

        } catch (error) {
          console.error('Error replacing date tags:', error);
          await joplin.views.dialogs.showMessageBox(`Error replacing date tags: ${error.message}`);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.createTableEntryNote',
      label: 'Note view: New table entry',
      iconName: 'fas fa-table',
      execute: async () => {
        await createTableEntryNote(currentTableColumns, currentTableDefaultValues, currentTableColumnSeparators);
      },
    });

    await joplin.commands.register({
      name: 'itags.clearTagTracking',
      label: 'Clear tag conversion history',
      iconName: 'fas fa-eraser',
      execute: async () => {
        // Check if tag tracking is enabled
        const enableTagTracking = await joplin.settings.value('itags.enableTagTracking') as boolean;
        if (!enableTagTracking) {
          await joplin.views.dialogs.showMessageBox(
            'Tag conversion tracking is currently disabled.\n\n' +
            'Enable "Tag conversion tracking" in Tag Navigator settings to use this feature.'
          );
          return;
        }

        // Confirmation dialog
        const confirm = await joplin.views.dialogs.showMessageBox(
          'Are you sure you want to clear all tag conversion history?\n\n' +
          'This will remove tracking data that helps maintain consistency between Joplin tags and inline tags during conversions. ' +
          'It cannot be undone.'
        );
        if (confirm === 0) {
          await clearAllTagConversionData();
          await joplin.views.dialogs.showMessageBox('Tag conversion history has been cleared.');
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.excludeNotebook',
      label: 'Inline-tags: Exclude notebook',
      execute: async () => {
        try {
          const selectedFolder = await joplin.workspace.selectedFolder();
          if (!selectedFolder || !selectedFolder.id) {
            await joplin.views.dialogs.showMessageBox('No notebook selected.');
            return;
          }



          const folderInfo = await joplin.data.get(['folders', selectedFolder.id], { fields: ['id', 'title'] });
          const folderTitle = folderInfo.title; // Extract title before clearing
          clearApiResponse(folderInfo); // Clear API response
          
          const confirm = await joplin.views.dialogs.showMessageBox(
            `Exclude "${folderTitle}" and all its sub-notebooks from Tag Navigator?`
          );
          
          if (confirm === 0) {
            await excludeNotebook(selectedFolder.id);
          }
        } catch (error) {
          await joplin.views.dialogs.showMessageBox(`Error excluding notebook: ${error.message}`);
        }
      },
    });

    await joplin.commands.register({
      name: 'itags.includeNotebook',
      label: 'Inline-tags: Un-exclude notebook',
      execute: async () => {
        try {
          const selectedFolder = await joplin.workspace.selectedFolder();
          if (!selectedFolder || !selectedFolder.id) {
            await joplin.views.dialogs.showMessageBox('No notebook selected.');
            return;
          }



          const folderInfo = await joplin.data.get(['folders', selectedFolder.id], { fields: ['id', 'title'] });
          const folderTitle = folderInfo.title; // Extract title before clearing
          clearApiResponse(folderInfo); // Clear API response
          
          const confirm = await joplin.views.dialogs.showMessageBox(
            `Un-exclude "${folderTitle}" and all its sub-notebooks in Tag Navigator?`
          );
          
          if (confirm === 0) {
            await includeNotebook(selectedFolder.id);
          }
        } catch (error) {
          await joplin.views.dialogs.showMessageBox(`Error un-excluding notebook: ${error.message}`);
        }
      },
    });

    await joplin.workspace.filterEditorContextMenu(async (object: any) => {
      // Check whether the cursor is on a tag
      let showSearchTag = false;
      try {
        const lineInfo = await joplin.commands.execute('editor.execCommand', {
          name: 'getCurrentLine'
        });
        if (lineInfo) {
          const ts = await getTagSettings();
          showSearchTag = findTagAtCursor(lineInfo, ts.tagRegex) !== null;
        }
      } catch (error) {
        // Editor not available — leave hidden
      }

      if (showSearchTag || currentTableColumns.length > 0) {
        object.items.push({ type: 'separator' });
      }
      if (showSearchTag) {
        object.items.push({
          label: 'Search tag at cursor',
          commandName: 'itags.searchTagAtCursor',
        });
        object.items.push({
          label: 'Add tag to search',
          commandName: 'itags.extendQueryAtCursor',
        });
      }
      if (currentTableColumns.length > 0) {
        object.items.push({
          label: 'New table entry note',
          commandName: 'itags.createTableEntryNote',
        });
      }
      return object;
    });

    await joplin.views.menus.create('itags.menu', 'Tag Navigator', [
      {
        commandName: 'itags.toggleNav',
        accelerator: 'Ctrl+Alt+N',
      },
      {
        commandName: 'itags.refreshPanel',
      },
      {
        commandName: 'itags.toggleSearch',
        accelerator: 'Ctrl+Shift+T',
      },
      {
        commandName: 'itags.focusSearch',
        accelerator: 'Ctrl+Shift+I',
      },
      {
        commandName: 'itags.loadQuery',
        accelerator: 'Ctrl+Shift+L',
      },
      {
        commandName: 'itags.searchTagAtCursor',
        accelerator: 'Ctrl+Alt+T',
      },
      {
        commandName: 'itags.toggleNoteView',
      },
      {
        commandName: 'itags.refreshNoteView',
        accelerator: 'Ctrl+Shift+R',
      },
      {
        commandName: 'itags.createTableEntryNote',
      },
      {
        commandName: 'itags.replaceDateTags',
        accelerator: 'Ctrl+Alt+D',
      },
      {
        commandName: 'itags.updateDB',
        accelerator: 'Ctrl+Shift+D',
      }
    ], MenuItemLocation.Tools);

    await joplin.views.menus.create('itags.menuConvertNote', 'Convert current note', [
      {
        commandName: 'itags.convertNoteToInlineTags',
      },
      {
        commandName: 'itags.convertNoteToJoplinTags',
      },
      {
        commandName: 'itags.replaceDateTags',
        accelerator: 'Ctrl+Alt+D',
      }
    ], MenuItemLocation.Note);

    await joplin.views.menus.create('itags.menuConvertAllNotes', 'Convert all notes', [
      {
        commandName: 'itags.convertAllNotesToInlineTags',
      },
      {
        commandName: 'itags.convertAllNotesToJoplinTags',
      },
      {
        commandName: 'itags.clearTagTracking',
      }
    ], MenuItemLocation.Note);

    // Add individual menu items to the folder context menu
    await joplin.views.menuItems.create('itags.excludeNotebook', 'itags.excludeNotebook', MenuItemLocation.FolderContextMenu);
    await joplin.views.menuItems.create('itags.includeNotebook', 'itags.includeNotebook', MenuItemLocation.FolderContextMenu);

    // Conditionally register toolbar buttons based on settings
    if (await joplin.settings.value('itags.toolbarToggleNoteView')) {
      await joplin.views.toolbarButtons.create('itags.toggleNoteView', 'itags.toggleNoteView', ToolbarButtonLocation.EditorToolbar);
    }
    if (await joplin.settings.value('itags.toolbarRefreshNoteView')) {
      await joplin.views.toolbarButtons.create('itags.refreshNoteView', 'itags.refreshNoteView', ToolbarButtonLocation.EditorToolbar);
    }
    if (await joplin.settings.value('itags.toolbarNewTableEntry')) {
      await joplin.views.toolbarButtons.create('itags.createTableEntryNote', 'itags.createTableEntryNote', ToolbarButtonLocation.EditorToolbar);
    }
    if (await joplin.settings.value('itags.toolbarReplaceDateTags')) {
      await joplin.views.toolbarButtons.create('itags.replaceDateTags', 'itags.replaceDateTags', ToolbarButtonLocation.EditorToolbar);
    }
    
    // Always create this one as it's in the note toolbar (not configurable yet)
    await joplin.views.toolbarButtons.create('itags.loadQuery', 'itags.loadQuery', ToolbarButtonLocation.NoteToolbar);

    await joplin.settings.onChange(async (event) => {
      invalidateSettingsCache();
      if (event.keys.includes('itags.resultSort') ||
          event.keys.includes('itags.resultOrder') || 
          event.keys.includes('itags.resultToggle') || 
          event.keys.includes('itags.resultMarker') ||
          event.keys.includes('itags.showQuery') ||
          event.keys.includes('itags.expandedTagList') ||
          event.keys.includes('itags.showTagRange') ||
          event.keys.includes('itags.showNotes') ||
          event.keys.includes('itags.showResultFilter') ||
          event.keys.includes('itags.searchWithRegex') ||
          event.keys.includes('itags.selectMultiTags') ||
          event.keys.includes('itags.resultColorProperty') ||
          event.keys.includes('itags.resultGrouping') ||
          event.keys.includes('itags.resultNoteLocation')) {
        await updatePanelSettings(searchPanel, searchParams);
      }
      // Changes that require a database clear
      if (event.keys.includes('itags.tagRegex') ||
          event.keys.includes('itags.excludeRegex') ||
          event.keys.includes('itags.todayTag') ||
          event.keys.includes('itags.monthTag') ||
          event.keys.includes('itags.weekTag') ||
          event.keys.includes('itags.dateFormat') ||
          event.keys.includes('itags.monthFormat') ||
          event.keys.includes('itags.weekFormat') ||
          event.keys.includes('itags.weekStartDay') ||
          event.keys.includes('itags.minCount') ||
          event.keys.includes('itags.valueDelim') ||
          event.keys.includes('itags.tagPrefix') ||
          event.keys.includes('itags.spaceReplace') ||
          event.keys.includes('itags.ignoreHtmlNotes') ||
          event.keys.includes('itags.ignoreCodeBlocks') ||
          event.keys.includes('itags.ignoreFrontMatter') ||
          event.keys.includes('itags.middleMatter') ||
          event.keys.includes('itags.inheritTags') ||
          event.keys.includes('itags.nestedTags') ||
          event.keys.includes('itags.includeNotebooks') ||
          event.keys.includes('itags.excludeNotebooks')) {
        DatabaseManager.clearDatabase();
        await updateDB();
      }
      if (event.keys.includes('itags.navPanelScope') ||
          event.keys.includes('itags.navPanelStyle') ||
          event.keys.includes('itags.navPanelSort')) {
        if (navPanelVisible) {
          await updateNavPanel(navPanel, tagLines, tagCount);
        }
      }
      // Panel visibility settings (two-way sync with toggle commands)
      if (event.keys.includes('itags.navPanelVisible')) {
        const wantVisible = await joplin.settings.value('itags.navPanelVisible');
        if (wantVisible && !navPanelVisible) {
          await joplin.views.panels.show(navPanel);
          navPanelVisible = true;
          await joplin.commands.execute('itags.refreshPanel');
        } else if (!wantVisible && navPanelVisible) {
          await joplin.views.panels.hide(navPanel);
          navPanelVisible = false;
        }
      }
      if (event.keys.includes('itags.searchPanelVisible')) {
        const wantVisible = await joplin.settings.value('itags.searchPanelVisible');
        if (wantVisible) {
          if (await ensureSearchPanelVisible(searchPanel)) {
            await focusSearchPanel(searchPanel);
            await refreshSearchPanel(searchPanel, searchParams);
          }
        } else if (searchPanelVisible) {
          await joplin.views.panels.hide(searchPanel);
          searchPanelVisible = false;
        }
      }
    });

    await joplin.workspace.onNoteChange(async () => {
      await processNoteTags();
    });

    await joplin.workspace.onSyncComplete(async () => {
      if (!await joplin.settings.value('itags.updateAfterSync')) { return; }
      await updateDB();
    });

    await joplin.views.panels.onMessage(navPanel, async (message: any) => {
      try {
        if (message.name === 'jumpToLine') {
          // Increment the index of the tag
          for (const tag of tagLines) {
            if (tag.tag === message.tag) {
              tag.index = (tag.index + 1) % tag.count;
            }
          }
          // Navigate to the line
          const lineIndex = parseInt(message.line);
          if (lineIndex >= 0) {
            try {
              await joplin.commands.execute('dismissPluginPanels');
            } catch {
              // Ignore errors (not on mobile, or old version)
            }
            try {
              await joplin.commands.execute('editor.execCommand', {
                name: 'scrollToTagLine',
                args: [lineIndex]
              });
            } catch (error) {
              // If the editor is not available, this will fail
            }
          }
          // Update the panel
          await updateNavPanel(navPanel, tagLines, tagCount);
        }
        if (message.name === 'setNavPanelScope') {
          await setNavPanelScope(message.value);
        }
        if (message.name === 'searchTag') {
          // Reset to global settings for new searches (don't preserve existing options)
          searchParams = {
            query: [[{ tag: message.tag, negated: false }]],
            filter: '',
            displayInNote: 'false',
            mode: DEFAULT_QUERY_MODE,
            // Don't preserve existing options - let it use global settings
          };
          await ensureSearchPanelVisible(searchPanel);
          await refreshSearchPanel(searchPanel, searchParams);
        }
        if (message.name === 'extendQuery') {
          await extendQuery(message.tag);
        }
        if (message.name === 'insertTag') {
          try {
            await joplin.commands.execute('dismissPluginPanels');
          } catch {
            // Ignore errors (not on mobile, or old version)
          }
          try {
            await joplin.commands.execute('insertText', message.tag);
            await joplin.commands.execute('editor.focus');
          } catch (error) {
            console.debug('itags.insertTag (navPanel): error', error);
          }
        }
        clearObjectReferences(message);
      } catch (error) {
        console.error('Tag Navigator: nav panel message handler error:', error);
      }
    });

    // Register cleanup function for when plugin is stopped/reloaded
    getMemoryManager().addCleanupFunction(() => {
      console.log('Tag Navigator: Performing final cleanup...');
      // Clear any remaining database references
      DatabaseManager.clearDatabase();
      
      // Clear search params
      clearObjectReferences(searchParams);
      searchParams = { query: [[]], filter: '', displayInNote: 'false', mode: DEFAULT_QUERY_MODE };
      
      // Clear table columns and default values
      currentTableColumns.length = 0;
      clearObjectReferences(currentTableDefaultValues);
      currentTableDefaultValues = {};
      clearObjectReferences(currentTableColumnSeparators);
      currentTableColumnSeparators = {};

      // Clear the search results cache
      clearObjectReferences(lastSearchResults);
      lastSearchResults = [];
      
      // Clear the saved note state
      clearObjectReferences(savedNoteState);
      savedNoteState = {};
    });

    // Log initial memory statistics
    const initialStats = getMemoryManager().getMemoryStats();
    console.log('Tag Navigator: Plugin initialized with memory stats:', initialStats);
  },
});

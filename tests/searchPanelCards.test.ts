/**
 * Tests for the search panel's result cards.
 *
 * `searchPanelScript.js` is a webview script rather than a module, so it is loaded the
 * way Joplin loads it: inject the source into a DOM that carries the panel skeleton from
 * searchPanel.ts, then call initPanel(). Everything below drives the real script.
 *
 * What is worth testing here is the note row - the heading, the footer, or neither - and
 * the controls each location leaves on the card. Those controls are easy to strand: the
 * collapse click and the grouping menu live on whichever element carries the note, so a
 * location that renders no such element has to answer for both.
 */
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

/** The panel skeleton, matching the markup searchPanel.ts adds to the webview. */
const PANEL_HTML = `<!doctype html><html><body>
<div id="itags-search-inputTagArea"><input type="text" id="itags-search-tagFilter"/><button id="itags-search-tagClear"></button><button id="itags-search-saveQuery"></button><button id="itags-search-tagSearch"></button></div>
<div id="itags-search-tagList"></div>
<div id="itags-search-tagRangeArea"><input type="text" id="itags-search-tagRangeMin"/><input type="text" id="itags-search-tagRangeMax"/><button id="itags-search-tagRangeAdd"></button></div>
<div id="itags-search-inputNoteArea"><input type="text" id="itags-search-noteFilter"/><select id="itags-search-noteList"></select></div>
<div id="itags-search-queryContainer"><div id="itags-search-queryArea"></div><select id="itags-search-savedQueries"><option value="">x</option></select></div>
<div id="itags-search-inputResultArea"><input type="text" id="itags-search-resultFilter"/>
<select id="itags-search-resultSort"><option value="modified">M</option><option value="created">C</option><option value="title">T</option><option value="text">X</option><option value="notebook">N</option><option value="custom">U</option></select>
<button id="itags-search-resultOrder"></button><button id="itags-search-resultToggle">v</button></div>
<div id='itags-search-resultsArea'></div>
</body></html>`;

/** A result with a markdown heading in its content, as grouping by heading produces. */
function makeResult(overrides: Record<string, any> = {}) {
  return {
    externalId: 'a'.repeat(32),
    title: 'Weekly review',
    notebook: '/Projects/2026/',
    color: '',
    lineNumbers: [[12]],
    text: ['### A section heading\nsome text'],
    html: ['<h3>A section heading</h3>\n<p>some text</p>'],
    ...overrides,
  };
}

/** A loaded panel, with helpers for rendering results and reading back the DOM. */
type Panel = {
  window: any;
  render: (noteLocation: string, results: any[]) => any;
  card: () => any;
  rightClick: (target: any) => number;
};

/** Boot the panel with the browser build copied into the plugin archive. */
async function loadPanel(withSanitiser = true): Promise<Panel> {
  const source = fs.readFileSync(
    path.join(__dirname, '..', 'src', 'searchPanelScript.js'), 'utf8');
  const dom = new JSDOM(PANEL_HTML, { runScripts: 'dangerously', pretendToBeVisual: true });
  const window = dom.window;
  window.webviewApi = { postMessage: () => Promise.resolve(), onMessage: () => {} };
  if (withSanitiser) window.eval(fs.readFileSync(require.resolve('dompurify/purify.min.js'), 'utf8'));

  await new Promise<void>(resolve => {
    if (window.document.readyState === 'complete') { return resolve(); }
    window.addEventListener('load', () => resolve());
  });
  const el = window.document.createElement('script');
  el.textContent = source;
  window.document.body.appendChild(el);
  window.eval('initPanel(true);');

  return {
    window,
    render(noteLocation: string, results: any[]) {
      window.eval(`resultNoteLocation = ${JSON.stringify(noteLocation)};`);
      window.eval(`results = ${JSON.stringify(results)};`);
      window.eval('updateResultsArea();');
      return window.document.getElementById('itags-search-resultsArea');
    },
    card() {
      return window.document.querySelector('.itags-search-resultNote');
    },
    rightClick(target: any) {
      window.document.querySelectorAll('.itags-search-contextMenu')
        .forEach((m: any) => m.remove());
      target.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true }));
      return window.document.querySelectorAll('.itags-search-contextMenu').length;
    },
  };
}

describe('result cards: note location', () => {
  test('heading puts the title above the content, with the open arrow first', async () => {
    const panel = await loadPanel();
    panel.render('heading', [makeResult()]);
    const card = panel.card();

    const heading = card.querySelector(':scope > h3');
    expect(heading).not.toBeNull();
    expect(heading.textContent).toBe('←Weekly review');
    expect(card.querySelector('.itags-search-resultNotebook')).toBeNull();
    // The title precedes the content, and the arrow precedes the title text
    expect([...card.children].map((e: any) => e.tagName))
      .toEqual(['H3', 'DIV']);
  });

  test('footer puts notebook and title below the content, outside the collapsing container',
    async () => {
      const panel = await loadPanel();
      panel.render('footer', [makeResult()]);
      const card = panel.card();

      expect(card.querySelector(':scope > h3')).toBeNull();
      const footer = card.querySelector('.itags-search-resultNotebook');
      expect(footer.textContent).toBe('←/Projects/2026/Weekly review');
      expect(footer.getAttribute('title')).toBe('/Projects/2026/Weekly review');

      // A sibling of the content, not a child: collapsing hides the content container
      expect([...card.children].map((e: any) => e.className))
        .toEqual(['itags-search-resultContent', 'itags-search-resultNotebook']);
    });

  test('footer omits the notebook cleanly when a result carries none', async () => {
    const panel = await loadPanel();
    panel.render('footer', [makeResult({ notebook: undefined, title: 'Orphan' })]);

    const footer = panel.card().querySelector('.itags-search-resultNotebook');
    expect(footer.textContent).toBe('←Orphan');
    expect(footer.textContent).not.toContain('undefined');
  });

  test('none renders no note row at all', async () => {
    const panel = await loadPanel();
    panel.render('none', [makeResult()]);
    const card = panel.card();

    expect(card.querySelector(':scope > h3')).toBeNull();
    expect(card.querySelector('.itags-search-resultNotebook')).toBeNull();
    expect([...card.children].map((e: any) => e.className))
      .toEqual(['itags-search-resultContent']);
  });
});

describe('result cards: collapsing', () => {
  test('the heading collapses and reopens the card', async () => {
    const panel = await loadPanel();
    panel.render('heading', [makeResult()]);
    const card = panel.card();
    const content = card.querySelector('.itags-search-resultContent');
    const heading = card.querySelector(':scope > h3');

    expect(content.style.display).toBe('block');
    heading.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }));
    expect(content.style.display).toBe('none');
    heading.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }));
    expect(content.style.display).toBe('block');
  });

  test('the footer does not collapse, since its halves filter instead', async () => {
    const panel = await loadPanel();
    panel.render('footer', [makeResult()]);
    const card = panel.card();
    const content = card.querySelector('.itags-search-resultContent');
    const footer = card.querySelector('.itags-search-resultNotebook');

    footer.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }));
    expect(content.style.display).toBe('block');
  });

  test('cards with no note row stay expanded and hide the global toggle', async () => {
    const panel = await loadPanel();
    // Collapsed state left behind by the global toggle, or by another note location
    panel.window.eval('noteState = {};');
    panel.render('none', [makeResult()]);
    const key = Object.keys(JSON.parse(panel.window.eval('JSON.stringify(noteState)')));
    expect(key).toHaveLength(0);  // no per-card state is recorded without a toggle

    panel.window.eval('collapseResults();');
    panel.render('none', [makeResult()]);
    const content = panel.card().querySelector('.itags-search-resultContent');
    expect(content.style.display).toBe('block');

    // The toggle itself is hidden, so the unreachable state cannot be entered
    panel.window.eval(`hideElements({ showQuery: true, expandedTagList: true, showNotes: true,
      showResultFilter: true, showTagRange: true });`);
    const toggle = panel.window.document.getElementById('itags-search-resultToggle');
    expect(toggle.classList.contains('hidden')).toBe(true);
  });

  test('an unrecognised note location is treated as having no note row', async () => {
    // Both read paths fall back to 'heading' only on a falsy value, so a truthy unknown
    // reaches the render. It must fail safe rather than produce a card nothing can reopen.
    const panel = await loadPanel();
    panel.window.eval('noteState = {};');
    panel.render('footer', [makeResult()]);
    panel.window.eval('collapseResults();');

    panel.render('bogus', [makeResult()]);
    const card = panel.card();
    expect(card.querySelector('.itags-search-resultNotebook')).toBeNull();
    expect(card.querySelector(':scope > h3')).toBeNull();
    expect(card.querySelector('.itags-search-resultContent').style.display).toBe('block');
  });

  test('the global toggle comes back when the note row does', async () => {
    const panel = await loadPanel();
    const sections = `{ showQuery: true, expandedTagList: true, showNotes: true,
      showResultFilter: true, showTagRange: true }`;
    const toggle = panel.window.document.getElementById('itags-search-resultToggle');

    panel.render('footer', [makeResult()]);
    panel.window.eval(`hideElements(${sections});`);
    expect(toggle.classList.contains('hidden')).toBe(false);

    // Hiding it must not be one-way: the same panel switching locations has to recover
    panel.render('none', [makeResult()]);
    panel.window.eval(`hideElements(${sections});`);
    expect(toggle.classList.contains('hidden')).toBe(true);

    panel.render('heading', [makeResult()]);
    panel.window.eval(`hideElements(${sections});`);
    expect(toggle.classList.contains('hidden')).toBe(false);
  });
});

describe('result cards: filtering from the footer', () => {
  /** The result filter, and the results still on screen after the click. */
  function filterAfterClicking(panel: Panel, selector: string) {
    const target = panel.card().querySelector(selector);
    target.dispatchEvent(new panel.window.MouseEvent('click', { bubbles: true }));
    const filter = panel.window.document.getElementById('itags-search-resultFilter');
    return {
      value: filter.value,
      shown: panel.window.document
        .querySelectorAll('.itags-search-resultNote').length,
    };
  }

  test('clicking the path filters to that notebook', async () => {
    const panel = await loadPanel();
    panel.render('footer', [
      makeResult(),
      makeResult({ externalId: 'b'.repeat(32), title: 'Elsewhere', notebook: '/Other/' }),
    ]);

    const { value, shown } = filterAfterClicking(panel, '.itags-search-resultNotebookPath');
    expect(value).toBe('"/Projects/2026/"');
    expect(shown).toBe(1);
  });

  test('clicking the title filters to that note', async () => {
    const panel = await loadPanel();
    panel.render('footer', [
      makeResult(),
      makeResult({ externalId: 'b'.repeat(32), title: 'Elsewhere', notebook: '/Projects/2026/' }),
    ]);

    // Quoted, or "Weekly review" would filter as two independent words
    const { value, shown } = filterAfterClicking(panel, '.itags-search-resultNotebookTitle');
    expect(value).toBe('"Weekly review"');
    expect(shown).toBe(1);
  });

  test('a title containing a quote still matches the note it came from', async () => {
    const panel = await loadPanel();
    panel.render('footer', [makeResult({ title: 'Ann\'s "big" review' })]);

    // Not wrapped: there is no escape syntax for a quote inside a phrase, and
    // stripping it would leave a filter that no longer matches the title
    const { value, shown } = filterAfterClicking(panel, '.itags-search-resultNotebookTitle');
    expect(value).toBe('Ann\'s "big" review');
    expect(shown).toBe(1);
  });

  test('a result with no notebook has no path to click', async () => {
    const panel = await loadPanel();
    panel.render('footer', [makeResult({ notebook: undefined })]);

    const path = panel.card().querySelector('.itags-search-resultNotebookPath');
    expect(path.textContent).toBe('');
    expect(path.style.cursor).toBe('');
  });
});

describe('result cards: grouping menu', () => {
  /**
   * The renderer normalizes every heading inside result content to an h3, the same
   * tag as the card title. The document-level fallback must tell them apart, or the most
   * prominent line of a card becomes dead to right-clicks once the title moves or goes.
   */
  test('a markdown heading inside a result opens the menu in every note location',
    async () => {
      for (const location of ['heading', 'footer', 'none']) {
        const panel = await loadPanel();
        panel.render(location, [makeResult()]);
        const contentHeading = panel.card().querySelector('.itags-search-resultSection h3');
        expect(contentHeading.textContent).toBe('A section heading');
        expect(panel.rightClick(contentHeading)).toBe(1);
      }
    });

  test('plain content opens the menu in every note location', async () => {
    for (const location of ['heading', 'footer', 'none']) {
      const panel = await loadPanel();
      panel.render(location, [makeResult()]);
      const paragraph = panel.card().querySelector('.itags-search-resultSection p');
      expect(panel.rightClick(paragraph)).toBe(1);
    }
  });

  test('the card title keeps its own menu', async () => {
    const panel = await loadPanel();
    panel.render('heading', [makeResult()]);

    const title = panel.card().querySelector(':scope > h3');
    expect(panel.rightClick(title)).toBe(1);
  });
});

test('a click on formatted link text uses only its href', async () => {
  const panel = await loadPanel();
  const post = jest.fn();
  panel.window.webviewApi.postMessage = post;
  panel.render('heading', [makeResult({ html: ['<a><b>label</b></a><a href="#section"><i>section</i></a>'] })]);
  panel.card().querySelector('a b').click();
  expect(post).not.toHaveBeenCalledWith(expect.objectContaining({ name: 'openNote' }));
  panel.card().querySelector('a i').click();
  expect(post).toHaveBeenCalledWith({ name: 'openNote', externalId: ':/' + 'a'.repeat(32) + '#section', line: -1 });
  panel.window.close();
});

test('the original Markdown is displayed as plain text when the sanitiser is unavailable', async () => {
  const panel = await loadPanel(false);
  panel.render('heading', [makeResult({ html: ['<b>rendered</b>'], text: ['<b>literal</b>'] })]);
  const section = panel.card().querySelector('.itags-search-resultSection');
  expect(section.textContent).toBe('<b>literal</b>');
  expect(section.querySelector('b')).toBeNull();
  panel.window.close();
});

test('plain-text clicks use the source line, including in expanded context', async () => {
  const panel = await loadPanel(false);
  const post = jest.fn();
  panel.window.webviewApi.postMessage = post;
  panel.render('heading', [makeResult({
    text: ['repeat\nrepeat'], lineNumbers: [[12, 18]],
    textExpanded: [['context\nrepeat\nrepeat']], lineNumbersExpanded: [[[11, 12, 18]]],
    htmlExpanded: [['<p>context</p><p>repeat</p><p>repeat</p>']], expandLevels: [1],
  })]);
  const section = () => panel.card().querySelector('.itags-search-resultSection');
  /** Click the element displaying the last occurrence, regardless of how the card groups text nodes. */
  function clickLastRepeat() {
    const walker = panel.window.document.createTreeWalker(section(), panel.window.NodeFilter.SHOW_TEXT);
    let target;
    while (walker.nextNode()) {
      if (walker.currentNode.textContent.includes('repeat')) target = walker.currentNode.parentElement;
    }
    target.click();
  }
  const expected = { name: 'openNote', externalId: ':/' + 'a'.repeat(32), line: 18 };
  clickLastRepeat();
  expect(post).toHaveBeenCalledWith(expected);
  post.mockClear();
  section().querySelector('.itags-search-expandContext').click();
  clickLastRepeat();
  expect(post).toHaveBeenCalledWith(expected);
  panel.window.close();
});

test('malformed raw checkbox cannot abort result rendering', async () => {
  const panel = await loadPanel();
  try {
    const area = panel.render('heading', [makeResult({
      text: ['plain text'], html: ['<input type="checkbox" class="task-list-item-checkbox">'],
    }), makeResult({title: 'Still visible', externalId: 'b'.repeat(32)})]);
    expect(area.textContent).toContain('Still visible');
    expect(area.querySelector('input.task-list-item-checkbox').hasAttribute('data-line-number')).toBe(false);
  } finally { panel.window.close(); }
});

test('note content cannot supply inline styles to the result webview', async () => {
  const panel = await loadPanel();
  try {
    const area = panel.render('heading', [makeResult({
      text: ['styled'], html: ['<span class="note-content" style="background-image:url(https://example.invalid/a)">styled</span>'],
    })]);
    expect(area.querySelector('.note-content').hasAttribute('style')).toBe(false);
  } finally { panel.window.close(); }
});

test.each(['**Bold task**', '[Linked task](https://example.com)', '`code task`', '==Highlighted task=='])('formatted plain checkbox still maps and toggles %s', async (label) => {
  const panel = await loadPanel();
  try {
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-mark')).use(require('markdown-it-task-lists'), {enabled:true});
    const text = '- [ ] ' + label;
    const area = panel.render('heading', [makeResult({text:[text],html:[md.render(text)],lineNumbers:[[12]]})]);
    const checkbox = area.querySelector('input.task-list-item-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text,source:' ',target:'x'});
  } finally {panel.window.close();}
});

test('unmapped coloured raw control does not produce a throwing context command', async () => {
  const panel = await loadPanel();
  try {
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-mark')).use(require('markdown-it-task-lists'), {enabled:true});
    const text = '<span class="itags-search-checkbox xitOpen"></span>&#65;';
    const area = panel.render('heading', [makeResult({text:[text],html:[md.render(text)],lineNumbers:[[12]]})]);
    const errors: any[] = [];
    panel.window.addEventListener('error', (event:any) => { errors.push(event.error);event.preventDefault(); });
    const checkbox = area.querySelector('.itags-search-checkbox');
    panel.rightClick(checkbox);
    const command = panel.window.document.querySelector('.itags-search-contextCommand');
    expect(command).toBeNull();
    expect(errors).toHaveLength(0);
  } finally {panel.window.close();}
});

test('highlighted coloured checkbox maps and toggles the task', async () => {
  const panel = await loadPanel();
  try {
    const { renderCheckboxes } = require('../src/searchPanel');
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-mark'));
    const text = '- [ ] ==Highlighted task==';
    const area = panel.render('heading', [makeResult({text:[text],html:[md.render(renderCheckboxes(text))],lineNumbers:[[12]]})]);
    const checkbox = area.querySelector('.itags-search-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text,source:' ',target:'x'});
  } finally { panel.window.close(); }
});

test.each([
  '<input type="checkbox" class="task-list-item-checkbox">task',
  '<input type="checkbox" class="task-list-item-&#99;heckbox">task',
  '```html\n<textarea>\n```\n\n<input type="checkbox" class="task-list-item-checkbox">task',
  '<span class="task-list-item-checkbox" data-line-number="2">fake</span>',
  '<span class="itags-search-checkbox xitOpen" data-line-number="2"></span>task',
])('raw task controls cannot claim genuine task mappings: %s', async (raw) => {
  const panel = await loadPanel();
  try {
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-task-lists'), {enabled:true});
    const text = raw + '\n\n- [ ] task';
    const area = panel.render('heading', [makeResult({text:[text],html:[md.render(text)],lineNumbers:[text.split('\n').map((_, i) => i + 10)]})]);
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    for (const control of area.querySelectorAll('.task-list-item-checkbox, .itags-search-checkbox')) {
      expect(control.hasAttribute('data-line-number')).toBe(false);
      control.click();
      panel.rightClick(control);
    }
    expect(post.mock.calls.filter(([message]) => message.name === 'setCheckBox')).toHaveLength(0);
    const commands = [...panel.window.document.querySelectorAll('.itags-search-contextCommand')].map((el: any) => el.textContent);
    expect(commands.some(text => /^(?:✓ )?(?:Open|In question|Ongoing|Blocked|Obsolete|Done)$/.test(text))).toBe(false);
  } finally { panel.window.close(); }
});

test('blank coloured task remains editable', async () => {
  const panel = await loadPanel();
  try {
    const { renderCheckboxes } = require('../src/searchPanel');
    const md = require('markdown-it')({html:true, breaks:true});
    const text = '- [ ] ';
    const area = panel.render('heading', [makeResult({text:[text],html:[md.render(renderCheckboxes(text))],lineNumbers:[[12]]})]);
    const checkbox = area.querySelector('.itags-search-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text:text.trim(),source:' ',target:'x'});
  } finally { panel.window.close(); }
});

test('large unsorted result group supports card keys and opening the note', async () => {
  const panel = await loadPanel();
  try {
    panel.window.eval("resultGrouping = 'none'");
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    const lines = Array.from({ length: 150000 }, (_, i) => 150005 - i);
    panel.render('heading', [makeResult({ lineNumbers: [lines] })]);
    expect(panel.card().querySelector('[data-card-key]').getAttribute('data-card-key')).toBe('a'.repeat(32) + '|default|6');
    panel.card().querySelector(':scope > h3 span').click();
    expect(post).toHaveBeenCalledWith({ name: 'openNote', externalId: ':/' + 'a'.repeat(32), line: 6 });
  } finally { panel.window.close(); }
});

test.each(['\u200B\u2060', '\u200B\u2061'])('blank coloured task in expanded context maps without markers (%s)', async marker => {
  const panel = await loadPanel();
  try {
    const { renderCheckboxes } = require('../src/searchPanel');
    const md = require('markdown-it')({html:true, breaks:true});
    const expanded = '- [ ] ' + marker;
    panel.render('heading', [makeResult({
      text: ['match'], html: ['<p>match</p>'], lineNumbers: [[13]],
      textExpanded: [[expanded]], htmlExpanded: [[md.render(renderCheckboxes(expanded)).replace(marker, '<span class="itags-context-marker"></span>')]],
      lineNumbersExpanded: [[[12]]], expandLevels: [1],
    })]);
    panel.card().querySelector('.itags-search-expandContext').click();
    const checkbox = panel.card().querySelector('.itags-search-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text:'- [ ]',source:' ',target:'x'});
  } finally { panel.window.close(); }
});

test.each(['\u200B\u2060', '\u200B\u2061'])('blank native task in expanded context maps to its source line (%s)', async marker => {
  const panel = await loadPanel();
  try {
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-task-lists'), {enabled:true});
    const expanded = '- [@] \n- [ ] ' + marker;
    panel.render('heading', [makeResult({
      text: ['match'], html: ['<p>match</p>'], lineNumbers: [[13]],
      textExpanded: [[expanded]], htmlExpanded: [[md.render(expanded).replace(marker, '<span class="itags-context-marker"></span>')]],
      lineNumbersExpanded: [[[11, 12]]], expandLevels: [1],
    })]);
    panel.card().querySelector('.itags-search-expandContext').click();
    const checkbox = panel.card().querySelector('input.task-list-item-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text:'- [ ]',source:' ',target:'x'});
  } finally { panel.window.close(); }
});

test.each(['- [ ] ', '+ [ ] ', '- [ ] <span></span>'])('blank tasks cannot claim an ambiguous task-shaped line inside code (%s)', async task => {
  const panel = await loadPanel();
  try {
    const md = require('markdown-it')({html:true, breaks:true}).use(require('markdown-it-task-lists'), {enabled:true});
    const marker = '\u200B\u2060';
    const expanded = '<pre>\n- [ ] ' + marker + '\n</pre>\n\n' + task + marker;
    panel.render('heading', [makeResult({
      text: ['match'], html: ['<p>match</p>'], lineNumbers: [[13]],
      textExpanded: [[expanded]], htmlExpanded: [[md.render(expanded).replace(marker, '<span class="itags-context-marker"></span>')]],
      lineNumbersExpanded: [[[8,9,10,11,12]]], expandLevels: [1],
    })]);
    panel.card().querySelector('.itags-search-expandContext').click();
    const checkbox = panel.card().querySelector('input.task-list-item-checkbox');
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    checkbox.click();
    expect(post).not.toHaveBeenCalledWith(expect.objectContaining({name:'setCheckBox'}));
  } finally { panel.window.close(); }
});

test.each([false, true])('tag edit preserves actual source marker characters (expanded=%s)', async expanded => {
  const panel = await loadPanel();
  try {
    const marker = '\u200B\u2060';
    const text = 'foo' + marker + '\u2028bar #work' + marker;
    const html = '<p>foo' + marker + 'bar <span class="itags-search-renderedTag" data-line-number="0">#work</span></p>';
    panel.render('heading', [makeResult({
      text: [text], html: [html], lineNumbers: [[12]],
      textExpanded: [[text + marker]], htmlExpanded: [[html]],
      lineNumbersExpanded: [[[12]]], expandLevels: [1],
    })]);
    if (expanded) panel.card().querySelector('.itags-search-expandContext').click();
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    panel.rightClick(panel.card().querySelector('.itags-search-renderedTag'));
    const command = Array.from(panel.window.document.querySelectorAll('.itags-search-contextCommand')).find((e: any) => e.textContent === 'Add tag') as any;
    command.click();
    const input = panel.window.document.activeElement;
    input.value = '#new';
    input.dispatchEvent(new panel.window.KeyboardEvent('keydown', {key:'Enter', bubbles:true}));
    expect(post).toHaveBeenCalledWith({name:'addTag',externalId:'a'.repeat(32),line:12,text,tag:'#new'});
  } finally { panel.window.close(); }
});

describe('filter parsing in the panel and note view', () => {
  const { parseFilter } = require('../src/noteView');
  let panel: Panel;
  beforeAll(async () => { panel = await loadPanel(); });
  afterAll(() => panel.window.close());

  test.each<[string, number, string[]]>([
    ['hello world', 1, ['hello', 'world']],
    ['"Hello world" test', 1, ['test', 'hello world']],
    ['"one two" "three four"', 1, ['one two', 'three four']],
    ['hello "" world', 1, ['hello', 'world']],
    ['hello "world', 1, ['hello', 'world']],
    ['a !Skip "x" "" "More words"', 2, ['!skip', 'x', 'more words']],
    ['a.*b "c.d"', 1, ['a.*b', 'c.d']],
  ])('parses %s', (filter, min, expected) => {
    expect(parseFilter(filter, min)).toEqual(expected);
    expect(panel.window.parseFilter(filter, min)).toEqual(expected);
  });

  test('the note view can escape literal filter terms', () => {
    expect(parseFilter('a.*b "c.d"', 1, true)).toEqual(['a\\.\\*b', 'c\\.d']);
  });
});

describe('result link sanitisation', () => {
  test.each<[string, boolean]>([
    ['http://example.org', true],
    ['https://example.org', true],
    ['HtTpS://example.org', true],
    ['MailTo:a@example.org', true],
    ['./notes', true],
    ['notes/42', true],
    ['#section', true],
    [':/' + 'a'.repeat(32), true],
    ['custom:note', false],
    ['custom-2:note', false],
    ['custom+v1:note', false],
  ])('preserves the label for %s (keep href: %s)', async (href, allowed) => {
    const panel = await loadPanel();
    try {
      panel.render('heading', [makeResult({ html: ['<a href="' + href + '">label</a>'] })]);
      const link = panel.card().querySelector('.itags-search-resultSection a');
      expect(link.getAttribute('href')).toBe(allowed ? href : null);
      expect(link.textContent).toBe('label');
    } finally {
      panel.window.close();
    }
  });
});

test('only the card title receives the card title hover style', async () => {
  const panel = await loadPanel();
  try {
    panel.render('heading', [makeResult()]);
    const dom = panel.window.document;
    const style = dom.createElement('style');
    style.textContent = fs.readFileSync(path.join(__dirname, '..', 'src', 'searchPanelStyle.css'), 'utf8');
    dom.head.appendChild(style);
    const title = panel.card().querySelector(':scope > h3');
    const heading = panel.card().querySelector('.itags-search-resultSection h3');
    const hoverRules = Array.from(style.sheet.cssRules as any[]).filter(rule => rule.selectorText?.includes(':hover') && rule.selectorText.includes('h3'));
    expect(hoverRules.some(rule => title.matches(rule.selectorText.replace(':hover', '')))).toBe(true);
    expect(hoverRules.some(rule => heading.matches(rule.selectorText.replace(':hover', '')))).toBe(false);
    expect(panel.window.getComputedStyle(heading).fontWeight).toBe('600');
  } finally { panel.window.close(); }
});

test.each([true, false])('actual renderer maps blank tasks with and without trailing whitespace (coloured=%s)', async colorTodos => {
  const panel = await loadPanel();
  try {
    const { renderHTML } = require('../src/searchPanel');
    const { defTagRegex } = require('../src/utils');
    const marker = '\u200B\u2060';
    const text = '- [ ] ordinary\n- [ ]\n- [ ] ';
    const result = makeResult({
      text: [text], lineNumbers: [[10, 11, 12]],
      textExpanded: [[text.split('\n').map(line => line + marker).join('\n')]],
      lineNumbersExpanded: [[[10, 11, 12]]], expandLevels: [1],
    });
    panel.render('heading', renderHTML([result], defTagRegex, true, colorTodos, 2));
    const selector = colorTodos ? '.itags-search-checkbox' : 'input.task-list-item-checkbox';
    const post = jest.fn();
    panel.window.webviewApi.postMessage = post;
    for (const expanded of [false, true]) {
      if (expanded) panel.card().querySelector('.itags-search-expandContext').click();
      const controls = panel.card().querySelectorAll(selector);
      expect(controls).toHaveLength(3);
      controls[1].click();
      controls[2].click();
      expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:11,text:'- [ ]',source:' ',target:'x'});
      expect(post).toHaveBeenCalledWith({name:'setCheckBox',externalId:'a'.repeat(32),line:12,text:'- [ ]',source:' ',target:'x'});
      post.mockClear();
    }
  } finally { panel.window.close(); }
});

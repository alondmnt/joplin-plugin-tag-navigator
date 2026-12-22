import * as MarkdownIt from 'markdown-it';
import * as markdownItMark from 'markdown-it-mark';
import * as markdownItTaskLists from 'markdown-it-task-lists';
import * as prism from './prism.js';
import { CHECKBOX_STATES, checkboxClasses, checkboxLineRegex, escapeHtml, tagClasses } from './utils';
import { getMatterRange } from './parser';
import type { TagSettings } from './settings';

// Classify before excerpts lose their original block indentation. Use the
// same CommonMark block parser as the panel, not a second indentation heuristic.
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
}).use(markdownItMark).use(markdownItTaskLists, { enabled: true });

function codeBlocks(tokens) {
  return tokens.filter(token => token.type === 'code_block' || token.type === 'fence');
}

type SourceCodeLine = { text: string; block: { start: number; end: number; fenced: boolean } };
interface MarkdownContext {
  code: Map<number, SourceCodeLine>;
  math: Set<number>;
}

function markdownContext(text: string, tagSettings: TagSettings): MarkdownContext {
  const code = new Map<number, SourceCodeLine>();
  if (!/^(?: {0,3}\t| {4})|`{3}|~{3}|\$\$/m.test(text)) return { code, math: new Set() };
  const rawLines = text.split('\n');
  const matter = getMatterRange(rawLines, tagSettings, { force: true });
  // YAML is a separate syntax, not an indented CommonMark block.
  const markdownLines = rawLines.map((line, i) =>
    matter && i >= matter.startLine && i <= matter.endLine ? '' : line);
  for (const token of codeBlocks(md.parse(markdownLines.join('\n'), {}))) {
    const [start, end] = token.map;
    const fenced = token.type === 'fence';
    const block = { start, end, fenced };
    const content = token.content.split('\n');
    for (let i = start; i < end; i++) {
      const text = fenced
        ? (i === start || i - start - 1 >= content.length - 1 ? rawLines[i] : content[i - start - 1])
        : content[i - start] ?? '';
      code.set(i, { text, block });
    }
  }
  return { code, math: mathBlockLines(markdownLines, new Set(code.keys())) };
}

// Complete source fences keep their normal Markdown rendering. An indented
// block or a clipped fence needs literal rendering even if the excerpt no
// longer has identifiable code syntax.
function excerptCodeLines(sourceLines: number[], context?: MarkdownContext): Map<number, string> {
  const literal = new Map<number, string>();
  if (!context?.code.size) return literal;
  const complete = new Map<SourceCodeLine['block'], boolean>();
  for (let i = 0; i < sourceLines.length; i++) {
    const line = context.code.get(sourceLines[i]);
    if (!line) continue;
    const { block } = line;
    if (!complete.has(block)) {
      const offset = i - (sourceLines[i] - block.start);
      let whole = block.fenced && offset >= 0 && offset + block.end - block.start <= sourceLines.length;
      for (let j = block.start; whole && j < block.end; j++) {
        whole = sourceLines[offset + j - block.start] === j;
      }
      complete.set(block, whole);
    }
    if (!complete.get(block)) literal.set(i, line.text);
  }
  return literal;
}

// A math block uses paired $$ on the same line or across lines. Unclosed
// delimiters and ordinary currency are not math. Code is classified first.
function mathBlockLines(lines: string[], code: Set<number>): Set<number> {
  const math = new Set<number>();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (code.has(i)) {
      start = -1;
      continue;
    }
    const line = lines[i].trim().replace(/^(?:>\s*)+/, '');
    if (start < 0) {
      if (!line.startsWith('$$')) continue;
      start = i;
      if (line.length === 2 || !line.endsWith('$$')) continue;
    } else if (!line.endsWith('$$')) {
      continue;
    }
    for (let j = start; j <= i; j++) math.add(j);
    start = -1;
  }
  return math;
}

// Protect matched inline code and math delimiters before inserting HTML.
// Pair runs of the same length (including multi-backtick code spans). Dollar
// runs must have non-whitespace interiors, and a closing single dollar before
// a digit is currency rather than math, as in Joplin's Markdown renderer.
function replaceOutsideLiteralSpans(text: string, replace: (value: string, offset: number) => string): string {
  const delimiters = [...text.matchAll(/`+|\$+/g)].map(match => {
    let start = match.index;
    while (start > 0 && text[start - 1] === '\\') start--;
    return { value: match[0], index: match.index, escaped: (match.index - start) % 2 === 1 };
  });
  const next = new Map<string, number>();
  const closing = delimiters.map(() => -1);
  for (let i = delimiters.length - 1; i >= 0; i--) {
    const { value: delim, escaped } = delimiters[i];
    closing[i] = next.get(delim) ?? -1;
    if (delim[0] === '`' || !escaped) next.set(delim, i);
  }
  let output = '';
  let offset = 0;
  for (let i = 0; i < delimiters.length; i++) {
    const open = delimiters[i];
    const j = closing[i];
    if (j < 0 || open.escaped) continue;
    const end = delimiters[j];
    const startPos = open.index + open.value.length;
    const endPos = end.index;
    if (open.value[0] === '$' &&
        (open.value.length > 2 || startPos === endPos ||
        /\s/.test(text[startPos]) || /\s/.test(text[endPos - 1]) ||
        (open.value === '$' && /[0-9]/.test(text[endPos + 1] ?? '')))) continue;
    output += replace(text.slice(offset, open.index), offset) + text.slice(open.index, endPos + end.value.length);
    offset = endPos + end.value.length;
    i = j;
  }
  return output + replace(text.slice(offset), offset);
}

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
      const line = lines[i].trim().replace(/^(?:>\s*)+/, '');
      if (line === '---' || line === '...') {
        lines[i] = '```';
        break;
      }
    }
  }

  return lines.join('\n');
}


// The search result owns this metadata by identity. It is derived only for
// panel searches and never serialized or exposed as a mutable public map.
const contexts = new WeakMap<object, MarkdownContext>();

export function rememberMarkdownContext(result: object, body: string, settings: TagSettings): void {
  const context = markdownContext(body, settings);
  if (context.code.size || context.math.size) contexts.set(result, context);
  else contexts.delete(result);
}

export function inheritMarkdownContext(result: object, original: object): void {
  const context = contexts.get(original);
  if (context) contexts.set(result, context);
}

type RenderOptions = { tagRegex: RegExp; resultMarker: boolean; colorTodos: boolean };
const markerPattern = /\u200B[\u2060\u2061]$/;

// Protect source code before painting tags. The parser supplies real block
// and paragraph boundaries; the small inline span scanner only handles the
// literal delimiters while retaining exact excerpt line addresses.
export function renderResultMarkdown(
  result: object, section: string, sourceLines: number[], options: RenderOptions, expanded = false
): string {
  const context = contexts.get(result);
  const markers: string[] = [];
  const clean = section.split('\n').map((line, i) => {
    markers[i] = expanded ? line.match(markerPattern)?.[0] ?? '' : '';
    return markers[i] ? line.slice(0, -markers[i].length) : line;
  });
  const lines = formatFrontMatter(clean.join('\n')).split('\n');
  const literalLines = excerptCodeLines(sourceLines, context);
  const tokens = md.parse(lines.map((line, i) => literalLines.has(i) ? '' : line).join('\n'), {});
  const code = new Set<number>(literalLines.keys());
  for (const block of codeBlocks(tokens)) {
    for (let i = block.map[0]; i < block.map[1]; i++) code.add(i);
  }
  const math = mathBlockLines(lines, code);
  const protectedLine = (i: number) => code.has(i) || math.has(i) || context?.math.has(sourceLines[i]);

  // A multi-line inline token is one paragraph, not independent physical
  // lines. This prevents a code span crossing a newline from being painted.
  const paragraphEnds = new Map<number, number>();
  for (const token of tokens) {
    if (token.type === 'inline' && token.map && token.map[1] > token.map[0] + 1) {
      paragraphEnds.set(token.map[0], token.map[1]);
    }
  }
  const output: string[] = [];
  for (let i = 0; i < lines.length;) {
    if (literalLines.has(i)) {
      const literal: string[] = [];
      while (literalLines.has(i)) literal.push(escapeHtml(literalLines.get(i++)));
      // Explicit literal rendering is necessary when excerpting has removed
      // the source indentation or clipped a fenced block.
      output.push('', '<pre><code>' + literal.join('\n') + '</code></pre>', '');
      continue;
    }
    if (protectedLine(i)) {
      // Do not restore display markers inside code or math syntax: a marker
      // on a fence closing line changes the actual Markdown grammar.
      output.push(lines[i++]);
      continue;
    }
    let end = i + 1;
    const paragraphEnd = paragraphEnds.get(i) ?? end;
    while (end < paragraphEnd && !protectedLine(end)) end++;
    const prose = lines.slice(i, end).map(line => line.replace(/^(#{1,6})\s+(.*)$/, '### $2')).join('\n');
    let previousOffset = 0;
    let sourceLine = i;
    const painted = replaceOutsideLiteralSpans(prose, (value, offset) => {
      // Offsets advance monotonically, so calculating physical line numbers
      // is linear even with many inline delimiters.
      for (let j = previousOffset; j < offset; j++) if (prose[j] === '\n') sourceLine++;
      previousOffset = offset;
      return value.split('\n').map((part, index) => {
        let line = part;
        if (options.resultMarker) {
          line = line.replace(options.tagRegex, match => {
            const tag = match.trim() || match;
            return `<span class="${tagClasses(tag, 'itags-search-renderedTag')}" data-line-number="${sourceLine + index}">${match}</span>`;
          });
        }
        return line.replace(/\[\[([^\]]+)\]\]/g, (_, title) => '<a href="' + escapeHtml(title) + '">' + escapeHtml(title) + '</a>');
      }).join('\n');
    });
    painted.split('\n').forEach((line, index) => {
      line += markers[i + index];
      output.push(options.colorTodos ? renderCheckboxes(line).replace(/\n$/, '') : line);
    });
    i = end;
  }
  const html = md.render(output.join('\n'));
  return expanded ? html
    .replace(/\u200B\u2060/g, '<span class="itags-context-marker"></span>')
    .replace(/\u200B\u2061/g, '<span class="itags-core-marker"></span>') : html;
}

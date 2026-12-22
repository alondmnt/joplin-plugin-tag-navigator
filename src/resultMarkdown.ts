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

type Range = { start: number; end: number };
type SourceCodeLine = { text: string; block: { start: number; end: number; fenced: boolean; token: any } };
interface MarkdownContext {
  code: Map<number, SourceCodeLine>;
  math: Set<number>;
  inline: Map<number, { length: number; ranges: Range[] }>;
}

function markdownContext(text: string, tagSettings: TagSettings): MarkdownContext {
  const code = new Map<number, SourceCodeLine>();
  if (!/^(?: {0,3}\t| {4})|`|~{3}|\$|---/m.test(text)) return { code, math: new Set(), inline: new Map() };
  const rawLines = text.split('\n').map(line => line.replace(/\r$/, ''));
  const matter = getMatterRange(rawLines, tagSettings, { force: true });
  // YAML is a separate syntax, not an indented CommonMark block.
  const markdownLines = rawLines.map((line, i) =>
    matter && i >= matter.startLine && i <= matter.endLine ? '' : line);
  const tokens = md.parse(markdownLines.join('\n'), {});
  for (const token of codeBlocks(tokens)) {
    const [start, end] = token.map;
    const fenced = token.type === 'fence';
    const block = { start, end, fenced, token };
    const content = token.content.split('\n');
    for (let i = start; i < end; i++) {
      const text = fenced
        ? (i === start || i - start - 1 >= content.length - 1 ? rawLines[i] : content[i - start - 1])
        : content[i - start] ?? '';
      code.set(i, { text, block });
    }
  }
  if (matter) {
    const token = md.parse('```yaml\n```', {})[0];
    token.content = rawLines.slice(matter.startLine + 1, matter.endLine).join('\n') + '\n';
    const block = { start: matter.startLine, end: matter.endLine + 1, fenced: true, token };
    for (let i = block.start; i < block.end; i++) code.set(i, { text: rawLines[i], block });
  }
  const math = mathBlockLines(markdownLines, new Set(code.keys()));
  const inline = new Map<number, { length: number; ranges: Range[] }>();
  for (const [line, ranges] of inlineRanges(markdownLines, tokens)) {
    if (!code.has(line) && !math.has(line)) inline.set(line, { length: rawLines[line].length, ranges });
  }
  return { code, math, inline };
}

// Complete source fences keep their normal Markdown rendering. An indented
// block or a clipped fence needs literal rendering even if the excerpt no
// longer has identifiable code syntax.
function excerptCodeLines(sourceLines: number[], context?: MarkdownContext) {
  const literal = new Map<number, string>();
  const fences = new Map<number, { end: number; html: string }>();
  if (!context?.code.size) return { literal, fences };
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
      if (whole) fences.set(offset, {
        end: offset + block.end - block.start,
        html: md.renderer.render([block.token], md.options, {}),
      });
    }
    literal.set(i, line.text);
  }
  return { literal, fences };
}

// A math block uses paired $$ on the same line or across lines. Unclosed
// delimiters and ordinary currency are not math. Code is classified first.
function mathBlockLines(lines: string[], code: Set<number>, sourceLines?: number[]): Set<number> {
  const math = new Set<number>();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (sourceLines && i > 0 && sourceLines[i] !== sourceLines[i - 1] + 1) start = -1;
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
function literalSpans(text: string): Array<Range & { math: boolean }> {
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
  const spans: Array<Range & { math: boolean }> = [];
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
    spans.push({ start: open.index, end: endPos + end.value.length, math: open.value[0] === '$' });
    i = j;
  }
  return spans;
}

// Reuse parser paragraph boundaries; preserve positions in the physical lines,
// not the normalized inline token text. Source gaps cannot form math spans.
function inlineRanges(lines: string[], tokens, sourceLines?: number[]): Map<number, Range[]> {
  const ends = new Map<number, number>();
  for (const token of tokens) {
    if (token.type === 'inline' && token.map) ends.set(token.map[0], token.map[1]);
  }
  const ranges = new Map<number, Range[]>();
  for (let i = 0; i < lines.length;) {
    const end = Math.max(i + 1, Math.min(lines.length, ends.get(i) ?? i + 1));
    const chunk = lines.slice(i, end);
    const offsets = [0];
    const gaps = [0];
    for (let j = 0; j < chunk.length; j++) {
      offsets.push(offsets[j] + chunk[j].length + 1);
      gaps.push(gaps[j] + (sourceLines && j > 0 && sourceLines[i+j] !== sourceLines[i+j-1]+1 ? 1 : 0));
    }
    let first = 0;
    for (const span of literalSpans(chunk.join('\n'))) {
      while (offsets[first + 1] <= span.start) first++;
      let last = first;
      while (offsets[last + 1] < span.end) last++;
      if (gaps[last+1] !== gaps[first+1]) continue;
      for (let j = first; j <= last; j++) {
        const range = { start: Math.max(0, span.start - offsets[j]), end: Math.min(chunk[j].length, span.end - offsets[j]) };
        if (range.end <= range.start) continue;
        const row = ranges.get(i+j) ?? [];
        row.push(range);
        ranges.set(i+j, row);
      }
    }
    i = end;
  }
  return ranges;
}

// Match against the whole line, never a substring with a false start-of-line
// boundary. Merge the two sets of literal ranges and apply nonoverlapping edits.
function paintLine(line: string, ranges: Range[], lineNumber: number, options: RenderOptions): string {
  const sorted = ranges.sort((a, b) => a.start - b.start);
  const edits: Array<Range & { text: string }> = [];
  const collect = (pattern: RegExp, render: (match: RegExpMatchArray) => string) => {
    // Use matchAll on a cloned regex so lastIndex stays local to this line.
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : pattern.flags + 'g');
    let rangeIndex = 0;
    for (const match of line.matchAll(re)) {
      const start = match.index, end = start + match[0].length;
      while (rangeIndex < sorted.length && sorted[rangeIndex].end <= start) rangeIndex++;
      if (rangeIndex < sorted.length && sorted[rangeIndex].start < end) continue;
      if (!match[0].length) continue;
      edits.push({ start, end, text: render(match) });
      if (!pattern.global) break;
    }
  };
  if (options.resultMarker) collect(options.tagRegex, match => {
    const tag = match[0].trim() || match[0];
    return `<span class="${tagClasses(tag, 'itags-search-renderedTag')}" data-line-number="${lineNumber}">${match[0]}</span>`;
  });
  collect(/\[\[([^\]]+)\]\]/g, match => '<a href="' + escapeHtml(match[1]) + '">' + escapeHtml(match[1]) + '</a>');
  edits.sort((a, b) => a.start - b.start);
  let output = '', offset = 0;
  for (const edit of edits) {
    if (edit.start < offset) continue;
    output += line.slice(offset, edit.start) + edit.text;
    offset = edit.end;
  }
  return output + line.slice(offset);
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
  contexts.set(result, context);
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
    return (markers[i] ? line.slice(0, -markers[i].length) : line).replace(/\r$/, '');
  });
  const lines = context ? clean : formatFrontMatter(clean.join('\n')).split('\n');
  const { literal: literalLines, fences } = excerptCodeLines(sourceLines, context);
  const tokens = md.parse(lines.map((line, i) => literalLines.has(i) ? '' : line).join('\n'), {});
  const code = new Set<number>(literalLines.keys());
  for (const block of codeBlocks(tokens)) {
    for (let i = block.map[0]; i < block.map[1]; i++) code.add(i);
  }
  const math = context ? new Set<number>() : mathBlockLines(lines, code, sourceLines);
  const protectedLine = (i: number) => code.has(i) || math.has(i) || context?.math.has(sourceLines[i]);

  const literalRanges = context ? new Map<number, Range[]>() : inlineRanges(lines, tokens, sourceLines);
  const output: string[] = [];
  for (let i = 0; i < lines.length;) {
    const fence = fences.get(i);
    if (fence) {
      output.push('', fence.html, '');
      i = fence.end;
      continue;
    }
    if (literalLines.has(i)) {
      const literal: string[] = [];
      while (literalLines.has(i) && !fences.has(i)) literal.push(escapeHtml(literalLines.get(i++)));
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
    const ranges = literalRanges.get(i)?.slice() ?? [];
    const original = context?.inline.get(sourceLines[i]);
    // normalizeIndentation removes a leading prefix only; align the suffix
    // with the original physical line so clipped literals stay protected.
    if (original && original.length >= lines[i].length) {
      const removed = original.length - lines[i].length;
      for (const range of original.ranges) {
        if (range.end > removed) ranges.push({ start: Math.max(0, range.start - removed), end: range.end - removed });
      }
    }
    let line = paintLine(lines[i], ranges, i, options).replace(/^(#{1,6})\s+(.*)$/, '### $2');
    // Markdown-it drops the trailing space from an empty native task, so
    // its task-list plugin otherwise never emits a checkbox. Supply a
    // display-only blank label; the source text and line mapping stay exact.
    if (/^\s*- \[([ xX@?!~])\][ \t]*$/.test(line)) {
      if (options.colorTodos) line = line.trimEnd() + ' ';
      else if (/^\s*- \[[ xX]\][ \t]*$/.test(line)) line = line.trimEnd() + ' &nbsp;';
    }
    line += markers[i];
    if (options.colorTodos) line = renderCheckboxes(line).replace(/\n$/, '');
    output.push(line);
    i++;

  }
  const html = md.render(output.join('\n'));
  return expanded ? html
    .replace(/\u200B\u2060/g, '<span class="itags-context-marker"></span>')
    .replace(/\u200B\u2061/g, '<span class="itags-core-marker"></span>') : html;
}

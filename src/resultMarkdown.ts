import * as MarkdownIt from 'markdown-it';

// Classify before excerpts lose their original block indentation. Use the
// same CommonMark block parser as the panel, not a second indentation heuristic.
const markdown = new MarkdownIt({ html: true });

export function codeBlocks(text: string): Array<{ type: string; map: number[]; content: string }> {
  const tokens = [];
  markdown.block.parse(text, markdown, {}, tokens);
  return tokens.filter(token => token.type === 'code_block' || token.type === 'fence');
}

type SourceCodeLine = { text: string; block: { start: number; end: number; fenced: boolean } };
export interface MarkdownContext {
  code: Map<number, SourceCodeLine>;
  math: Set<number>;
}

export function markdownContext(text: string): MarkdownContext {
  const code = new Map<number, SourceCodeLine>();
  if (!/^(?: {0,3}\t| {4})|`{3}|~{3}|\$\$/m.test(text)) return { code, math: new Set() };
  const rawLines = text.split('\n');
  for (const token of codeBlocks(text)) {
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
  return { code, math: mathBlockLines(rawLines, new Set(code.keys())) };
}

// Complete source fences keep their normal Markdown rendering. An indented
// block or a clipped fence needs literal rendering even if the excerpt no
// longer has identifiable code syntax.
export function excerptCodeLines(sourceLines: number[], context?: MarkdownContext): Map<number, string> {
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
export function mathBlockLines(lines: string[], code: Set<number>): Set<number> {
  const math = new Set<number>();
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    if (code.has(i)) {
      start = -1;
      continue;
    }
    const line = lines[i].trim();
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
export function replaceOutsideLiteralSpans(text: string, replace: (value: string) => string): string {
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
    output += replace(text.slice(offset, open.index)) + text.slice(open.index, endPos + end.value.length);
    offset = endPos + end.value.length;
    i = j;
  }
  return output + replace(text.slice(offset));
}

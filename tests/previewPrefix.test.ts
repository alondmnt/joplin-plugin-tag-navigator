/**
 * Tests for how the Markdown preview splits a match into prefix, tag and
 * remainder (issue #42).
 *
 * A tag regex may or may not capture the whitespace around the tag. The
 * preview used to strip it by locating '#' in the match, which only worked for
 * '#' tags: with a capture-group regex an @mention kept its leading space
 * inside the span and its prefix class came out as --char-20 instead of --at.
 * The tag is now located by trimming, as the editor does, so both regex forms
 * behave the same.
 *
 * Whatever the trim removes still has to be rendered, because the cursor
 * advances past the whole match - hence the "loses no text" cases.
 */
const { JSDOM } = require('jsdom');
import * as MarkdownIt from 'markdown-it';
import tagPlugin from '../src/tagMarkdownItPlugin';
import { defTagRegex } from '../src/utils';

/** The multi-prefix example from the `Tag regex` setting description. */
const LOOKBEHIND_MULTI = "(?<=^|\\s)([#@+]|\\/\\/)([^\\s#@'\",.()\\[\\]:;\\?\\\\]+)";
/** The same intent written with a capture group, which includes the whitespace. */
const CAPTURE_MULTI = '(^|\\s)([#@+]|\\/\\/)(\\S+)';
/** A delimited form, whose match ends in whitespace. */
const CAPTURE_TRAILING = '(^|\\s)#(\\w+)(\\s)';

function render(src: string, tagRegex = '', excludeRegex = ''): string {
  const md = new (MarkdownIt as any)({ html: true });
  const mod = tagPlugin({} as any);
  mod.plugin(md, {
    settingValue: (key: string) =>
      key === 'itags.tagRegex' ? tagRegex : key === 'itags.excludeRegex' ? excludeRegex : '',
  });
  return md.render(src);
}

/** [prefix suffix of the class list, span text] for each tag in the output. */
function tags(html: string): [string, string][] {
  return [...html.matchAll(/<span class="[^"]*itags-tag--(\S+?) [^"]*">([^<]*)<\/span>/g)]
    .map(m => [m[1], m[2]] as [string, string]);
}

/** Extract preview text without injected styles or scripts. */
function textOf(html: string): string {
  const fragment = JSDOM.fragment(html);
  fragment.querySelectorAll('style, script').forEach(element => element.remove());
  return fragment.textContent ?? '';
}

test('preview text preserves nested content and decodes entities', () => {
  expect(textOf('before <span><b>#tag</b> &amp; &lt;text&gt;</span> after'))
    .toBe('before #tag & <text> after');
});

test('preview text excludes styles and scripts', () => {
  expect(textOf('a<style media="all">css</style>b<script>code</script>c')).toBe('abc');
});

describe('prefix splitting', () => {
  it.each([
    ['lookbehind', LOOKBEHIND_MULTI],
    ['capture group', CAPTURE_MULTI],
  ])('maps every prefix to its own class with a %s regex', (_name, regex) => {
    expect(tags(render('a #tag @mention +proj //due end', regex))).toEqual([
      ['hash', '#tag'],
      ['at', '@mention'],
      ['plus', '+proj'],
      ['slash', '//due'],
    ]);
  });

  it('does not put the captured whitespace inside the span', () => {
    for (const [, text] of tags(render('a @mention here', CAPTURE_MULTI))) {
      expect(text).toBe(text.trim());
    }
  });

  it.each([
    ['default', ''],
    ['lookbehind', LOOKBEHIND_MULTI],
    ['capture group', CAPTURE_MULTI],
    ['capture group with trailing delimiter', CAPTURE_TRAILING],
  ])('loses no text with a %s regex', (_name, regex) => {
    const src = 'a #tag and @mention plus +proj end';
    expect(textOf(render(src, regex)).trim()).toBe(src);
  });

  it('keeps the trailing delimiter outside the span', () => {
    const html = render('a #tag end', CAPTURE_TRAILING);
    expect(tags(html)).toEqual([['hash', '#tag']]);
    expect(textOf(html).trim()).toBe('a #tag end');
  });

  it('still excludes tags matched by the exclude regex', () => {
    const html = render('a #a1b2c3 and #keep', '', '#[a-fA-F0-9]{6}$');
    expect(tags(html)).toEqual([['hash', '#keep']]);
    expect(textOf(html).trim()).toBe('a #a1b2c3 and #keep');
  });

  it('shares the canonical default regex rather than a local copy', () => {
    // foo#bar must not match, which both the old local copy and the canonical
    // regex agree on - this pins that unifying them did not change matching.
    expect(tags(render('foo#bar and #real', ''))).toEqual([['hash', '#real']]);
    expect(defTagRegex.source).toContain('(?<=^|\\s)');
  });
});

describe('regex safety', () => {
  /** A pattern isRegexSafe rejects: the (a|a)* shape. */
  const REDOS = '(?<=^|\\s)#(\\w+|\\w+)*$';
  /** Matches the empty string, which the render loop must survive. */
  const EMPTY_MATCHER = '#?\\w*';

  let warn: jest.SpyInstance;
  beforeEach(() => { warn = jest.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  it('falls back to the default rather than running a backtracking tag regex', () => {
    // The default still applies, so #tag is styled and foo#bar is not.
    expect(tags(render('a #tag and foo#bar', REDOS))).toEqual([['hash', '#tag']]);
    expect(warn).toHaveBeenCalled();
  });

  it('ignores a backtracking exclude regex rather than running it', () => {
    // With the exclude ignored, both tags survive.
    expect(tags(render('a #one and #two', '', '(#\\w+)+'))).toEqual([
      ['hash', '#one'], ['hash', '#two'],
    ]);
    expect(warn).toHaveBeenCalled();
  });

  it('still renders an invalid regex as plain text via the default', () => {
    expect(tags(render('a #tag here', '#['))).toEqual([['hash', '#tag']]);
    expect(warn).toHaveBeenCalled();
  });

  it('terminates on a regex that can match the empty string', () => {
    // isRegexSafe accepts this one, so it really runs. The render loop advances
    // lastIndex itself, so it must finish and lose no text.
    const html = render('a #tag b', EMPTY_MATCHER);
    expect(textOf(html)).toContain('#tag');
    expect(textOf(html).replace(/\s+/g, ' ').trim()).toBe('a #tag b');
  });
});

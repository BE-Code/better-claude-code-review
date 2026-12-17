import { describe, expect, it } from 'vitest';
import { indentColumns, insetHtml, InsetHtmlOptions, MAX_TOOLBAR_INDENT, positionText } from '../src/proposed/insetHtml';

const base: InsetHtmlOptions = {
  removed: [],
  indent: 0,
  lineHeight: 21,
  tabSize: 4,
  pos: { index: 0, total: 3 },
  nonce: 'abc123',
  mac: true,
};

describe('indentColumns', () => {
  it('counts spaces and expands tabs to tab stops', () => {
    expect(indentColumns('    x', 4)).toBe(4);
    expect(indentColumns('\tx', 4)).toBe(4);
    expect(indentColumns('  \tx', 4)).toBe(4);
    expect(indentColumns('\t\tx', 2)).toBe(4);
    expect(indentColumns(' \t x', 8)).toBe(9);
  });

  it('is zero for an unindented or empty line', () => {
    expect(indentColumns('x', 4)).toBe(0);
    expect(indentColumns('', 4)).toBe(0);
    expect(indentColumns('\n', 4)).toBe(0);
  });
});

describe('insetHtml', () => {
  it('shows the position, all four buttons and no removed lines for an addition', () => {
    const html = insetHtml(base);
    expect(html).toContain('>1 of 3<');
    for (const a of ['keep', 'undo', 'prev', 'next']) expect(html).toContain(`data-a="${a}"`);
    expect(html).not.toContain('class="l"');
    expect(html).toContain('<body>');
  });

  it('draws each removed line without its terminator, escaped', () => {
    const html = insetHtml({ ...base, removed: ['if (a < b && c) {\r\n', '\n', '  "q"\n'] });
    expect(html).toContain('<div class="l">if (a &lt; b &amp;&amp; c) {</div>');
    // An empty line still takes up its row.
    expect(html).toContain('<div class="l"> </div>');
    expect(html).toContain('<div class="l">  &quot;q&quot;</div>');
  });

  it('hides navigation when the file has one change', () => {
    expect(insetHtml({ ...base, pos: { index: 0, total: 1 } })).toContain('<body class="single">');
  });

  it('indents the toolbar in columns, capped', () => {
    expect(insetHtml({ ...base, indent: 8 })).toContain('padding-left: 8ch');
    expect(insetHtml({ ...base, indent: 500 })).toContain(`padding-left: ${MAX_TOOLBAR_INDENT}ch`);
  });

  it('uses the nonce for the script and allows no other script', () => {
    const html = insetHtml(base);
    expect(html).toContain("script-src 'nonce-abc123'");
    expect(html).toContain('<script nonce="abc123">');
    expect(html.match(/<script/g)).toHaveLength(1);
  });

  it('names the keys for the platform', () => {
    expect(insetHtml(base)).toContain('Keep this change (⌥⌘Y)');
    expect(insetHtml({ ...base, mac: false })).toContain('Keep this change (Alt+Y)');
  });

  it('formats the position one-based', () => {
    expect(positionText({ index: 4, total: 21 })).toBe('5 of 21');
  });
});

import { describe, expect, it } from 'vitest';
import { insetHtml, InsetHtmlOptions, positionText, TOOLBAR_RIGHT_MARGIN } from '../src/proposed/insetHtml';

const base: InsetHtmlOptions = {
  removed: [],
  lineHeight: 21,
  tabSize: 4,
  pos: { index: 0, total: 3 },
  nonce: 'abc123',
  mac: true,
};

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

  it('puts the buttons at the right, Keep last', () => {
    const html = insetHtml(base);
    expect(html).toContain(`right: ${TOOLBAR_RIGHT_MARGIN}px;`);
    const order = ['prev', 'next', 'undo', 'keep'].map((a) => html.indexOf(`data-a="${a}"`));
    expect(order).toEqual([...order].sort((a, b) => a - b));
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

  it('sizes the position to the widest label for the total, hidden from screen readers', () => {
    const html = insetHtml({ ...base, pos: { index: 4, total: 21 } });
    expect(html).toContain('<span id="pos">5 of 21</span><span class="ghost" id="ghost" aria-hidden="true">21 of 21</span>');
    expect(html).not.toContain('min-width');
  });
});

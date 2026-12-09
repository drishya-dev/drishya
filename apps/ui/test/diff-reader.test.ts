import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { CodeView, DiffView } from '../src/components/common.tsx';

describe('paged diff', () => {
  it('keeps historical line numbers when rendering a later page', () => {
    const hunks = [{ oldStart: 1, newStart: 1, oldLines: 250, newLines: 250, lines: Array.from({ length: 250 }, (_, i) => ` line ${i + 1}`) }];
    const html = renderToStaticMarkup(createElement(DiffView, { hunks, skipLines: 120, maxLines: 120, path: 'example.ts' }));
    expect(html).toContain('class="ln-no">121</span>');
    expect(html).not.toContain('class="ln-no">120</span>');
    expect(html).not.toContain('class="ln-no">241</span>');
    expect(html).toContain('10 more lines');
  });
});

describe('line-number columns (#588)', () => {
  it('draws two columns for a diff of an existing file', () => {
    const hunks = [{ oldStart: 3, newStart: 3, oldLines: 2, newLines: 2, lines: [' keep', '-old', '+new'] }];
    const html = renderToStaticMarkup(createElement(DiffView, { hunks, path: 'a.ts' }));
    expect(html.match(/class="ln-no"/g)).toHaveLength(6);
  });
  it('draws one column for a newly created file', () => {
    const hunks = [{ oldStart: 0, newStart: 1, oldLines: 0, newLines: 2, lines: ['+one', '+two'] }];
    const html = renderToStaticMarkup(createElement(DiffView, { hunks, path: 'a.ts' }));
    expect(html.match(/class="ln-no"/g)).toHaveLength(2);
    expect(html).toContain('class="ln-no">1</span>');
    expect(html).toContain('class="ln-no">2</span>');
  });
});

describe('CodeView gutter', () => {
  it('numbers from startLine and shows only the file text', () => {
    const html = renderToStaticMarkup(createElement(CodeView, { text: 'hello\nworld', startLine: 2, path: 'a.txt' }));
    expect(html.match(/class="ln-no"/g)).toHaveLength(2);
    expect(html).toContain('class="ln-no">2</span>');
    expect(html).toContain('class="ln-no">3</span>');
    expect(html).not.toMatch(/2: hello/);
  });
});

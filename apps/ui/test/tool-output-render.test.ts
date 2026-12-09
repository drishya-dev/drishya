import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ToolOutput } from '../src/components/ToolOutput.tsx';

const render = (text: string, markdown?: boolean) => renderToStaticMarkup(createElement(ToolOutput, { text, inspect: false, markdown }));
const page = '## Results\n\n- **First** result with `code`\n- [Link](https://example.com/a)\n\n```json\n{"a":1}\n```';

describe('plain Markdown in tool and web output (#589)', () => {
  it('renders genuine Markdown when the caller says the text is a tool or web result', () => {
    const html = render(page, true);
    expect(html).toContain('class="tool-markdown"');
    expect(html).toContain('<h2');
    expect(html).toContain('<strong>First</strong>');
    expect(html).toContain('Original');
    expect(html).not.toContain('## Results');
  });
  it('never reads shell output as Markdown, whatever it looks like', () => {
    const html = render(page);
    expect(html).not.toContain('tool-markdown');
    expect(html).toContain('## Results');
    expect(render('# build step\n* src/*.ts\n- flag')).not.toContain('tool-markdown');
  });
  it('leaves JSON, diffs and unremarkable text as recorded', () => {
    expect(render('{"a":"**not markdown**"}', true)).not.toContain('tool-markdown');
    expect(render('plain text result\nsecond line', true)).not.toContain('structured-tool-output');
    expect(render('diff --git a/x b/x\n## Not a heading\n+x', true)).not.toContain('tool-markdown');
  });
  it('hides the runner Created At / Completed At lines, repeated or not, from the reading', () => {
    const wrapped = 'Created At: 2026-11-13T10:00:00Z\nCompleted At: 2026-11-13T10:00:02Z\n\nCreated At: 2026-11-13T10:00:00Z\nCompleted At: 2026-11-13T10:00:02Z\nPage text here';
    const html = render(wrapped, true);
    expect(html).not.toContain('Created At');
    expect(html).not.toContain('Completed At');
    expect(html).toContain('Page text here');
    expect(html).toContain('Original');
    // Shell output keeps whatever it printed.
    expect(render(wrapped)).toContain('Created At');
  });
});

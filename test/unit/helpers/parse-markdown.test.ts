import { describe, it, expect } from 'vitest';
import { parseMarkdown } from '../../../src/helpers/parse-markdown.js';

describe('parseMarkdown', () => {
  it('reuses the tree for repeated parses of the same content (#181)', () => {
    const content = '# Title\n\nSome *emphasis* and a [link](https://example.com).\n';
    expect(parseMarkdown(content)).toBe(parseMarkdown(content));
  });

  it('keys the cache on the vendor-fence option', () => {
    const content = '```js | title="a.js"\nconst a = 1;\n```\n';
    const normalized = parseMarkdown(content);
    const raw = parseMarkdown(content, { normalizeVendorFences: false });
    expect(raw).not.toBe(normalized);
    expect(parseMarkdown(content, { normalizeVendorFences: false })).toBe(raw);
  });

  it('parses again once an entry is evicted', () => {
    const first = parseMarkdown('# Evicted\n');
    for (let i = 0; i < 8; i++) parseMarkdown(`# Filler ${i}\n`);
    const again = parseMarkdown('# Evicted\n');
    expect(again).not.toBe(first);
    expect(again).toEqual(first);
  });
});

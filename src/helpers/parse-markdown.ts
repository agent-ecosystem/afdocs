import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmTableFromMarkdown } from 'mdast-util-gfm-table';
import { gfmTable } from 'micromark-extension-gfm-table';
import type { Nodes, Root } from 'mdast';

// Several checks parse the same page body (link scanning runs twice, then
// pagination detection), and micromark's cost grows faster than linearly on
// some inputs, so recent trees are reused. Callers treat trees as read-only.
const CACHE_SIZE = 8;
const cache = new Map<string, Root>();

export function parseMarkdown(
  content: string,
  { normalizeVendorFences = true }: { normalizeVendorFences?: boolean } = {},
): Root {
  const key = (normalizeVendorFences ? '1' : '0') + content;
  const cached = cache.get(key);
  if (cached) {
    // Refresh recency so the Map's insertion order stays least-recent first.
    cache.delete(key);
    cache.set(key, cached);
    return cached;
  }
  const tree = parseUncached(content, normalizeVendorFences);
  cache.set(key, tree);
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return tree;
}

function parseUncached(content: string, normalizeVendorFences: boolean): Root {
  let source = content;
  while (true) {
    const tree = fromMarkdown(source, {
      extensions: [gfmTable()],
      mdastExtensions: [gfmTableFromMarkdown()],
    });
    if (!normalizeVendorFences) return tree;
    const vendorFences: Array<{ offset: number; length: number }> = [];
    const visit = (node: Nodes): void => {
      const offset = node.position?.start.offset;
      if (node.type === 'code' && offset !== undefined) {
        const opener = /^(`{3,}|~{3,})[^\r\n]*\|/.exec(source.slice(offset));
        if (opener) vendorFences.push({ offset, length: opener[1].length });
      }
      if ('children' in node) node.children.forEach(visit);
    };
    visit(tree);
    if (vendorFences.length === 0) return tree;
    const characters = source.split('');
    for (const { offset, length } of vendorFences) {
      characters.fill(' ', offset, offset + length);
    }
    source = characters.join('');
  }
}

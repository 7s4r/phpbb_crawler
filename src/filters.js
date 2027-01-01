// Filters are applied on read (export, images), never on storage,
// so changing a filter does not require crawling again.

export const isMasked = (text) => typeof text === 'string' && /^[*\s]*\*[*\s]*$/.test(text);

const fold = (text) => String(text ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();
/** Line with nothing readable left once the AKA: / Born: labels are removed. */
const isMaskedLine = (line) => /^[*\s]*$/.test(line.replace(/(?:aka|born)\s*:/gi, ''));
const NUMERIC = /^\d[\d\s.,-]*$/;

/** Returns the post, with masked values cleared if requested, or null if it is excluded. */
export function applyFilters(post, filters) {
  let out = post;
  if (filters.ignoreMasked) {
    const unmask = (value) => (isMasked(value) ? null : value);
    out = { ...post, aka: unmask(post.aka), born: unmask(post.born), firstLine: unmask(post.firstLine) };
    if (isMasked(post.firstLine)) {
      out.firstLine = post.text?.split('\n').find((line) => !isMaskedLine(line)) ?? null;
      if (!out.firstLine && !out.aka && !out.born) return null;
    }
  }
  if (filters.excludeAuthors.some((name) => fold(name) === fold(out.author))) return null;
  if (filters.onlyNumeric && !NUMERIC.test(out.firstLine ?? '')) return null;

  const haystack = fold([out.firstLine, out.aka, out.born, out.text].filter(Boolean).join('\n'));
  const has = (word) => haystack.includes(fold(word));
  if (filters.includeKeywords.length && !filters.includeKeywords.some(has)) return null;
  if (filters.excludeKeywords.some(has)) return null;
  return out;
}

/** Filtered posts; `dedupeBy: "content"` also merges identical firstLine + born across topics. */
export function selectPosts(posts, { filters, dedupeBy }) {
  const kept = [];
  const seen = new Map();
  for (const raw of posts) {
    const post = applyFilters(raw, filters);
    if (!post) continue;
    if (dedupeBy === 'content' && post.firstLine && post.born) {
      const key = `${fold(post.firstLine)}\n${fold(post.born)}`;
      const first = seen.get(key);
      if (first) {
        first.images = [...new Set([...first.images, ...post.images])];
        continue;
      }
      const copy = { ...post };
      seen.set(key, copy);
      kept.push(copy);
    } else {
      kept.push(post);
    }
  }
  return kept;
}

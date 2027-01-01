import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { selectPosts } from './filters.js';

export const FORMATS = ['json', 'ndjson', 'images'];
const FILES = { json: 'posts.json', ndjson: 'posts.ndjson', images: 'images.txt' };

const publicPost = (post, withText) => ({
  forumId: post.forumId, topicId: post.topicId, start: post.start, url: post.url,
  postId: post.postId, author: post.author, postIndex: post.postIndex,
  firstLine: post.firstLine, aka: post.aka, born: post.born, images: post.images,
  ...(withText ? { text: post.text } : {}),
});

/** @returns {{ content: string, count: number }} */
export function render(posts, format, { withText = false } = {}) {
  if (format === 'images') {
    const urls = [...new Set(posts.flatMap((post) => post.images))];
    return { content: urls.map((url) => `${url}\n`).join(''), count: urls.length };
  }
  const rows = posts.map((post) => publicPost(post, withText));
  const content = format === 'json' ? `${JSON.stringify(rows, null, 2)}\n` : rows.map((row) => `${JSON.stringify(row)}\n`).join('');
  return { content, count: rows.length };
}

/** Writes the requested formats; `out` = file (single format) or `-` for stdout. */
export async function exportPosts({ cfg, store, formats, out, withText }) {
  const all = store.posts();
  const posts = selectPosts(all, cfg);
  const written = [];
  for (const format of formats) {
    const { content, count } = render(posts, format, { withText });
    if (out === '-') {
      await new Promise((resolve, reject) => process.stdout.write(content, (err) => (err ? reject(err) : resolve())));
      continue;
    }
    const file = out ? path.resolve(out) : path.join(cfg.storageDir, 'exports', FILES[format]);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, content);
    await rename(`${file}.tmp`, file);
    written.push({ file, format, count });
  }
  return { written, kept: posts.length, filtered: all.length - posts.length };
}

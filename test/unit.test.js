import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigError, resolveConfig } from '../src/config.js';
import { applyFilters, selectPosts } from '../src/filters.js';
import { importRecords, parseRecords } from '../src/importer.js';
import { PageError, extractFields, isChallengeHtml, parseForumPage, parseTopicPage } from '../src/parser.js';
import { openStore } from '../src/store.js';
import { identifyPage } from '../src/transport.js';
import { normalizeImageUrl, normalizeUrl, parsePageUrl } from '../src/urls.js';

const B = 'https://forum.example.com/';
const fixture = (name) => readFileSync(new URL(`./fixtures/html/${name}`, import.meta.url), 'utf8');
const config = (extra = {}) => resolveConfig({ baseUrl: B, ...extra });
const tempStore = () => openStore(mkdtempSync(path.join(tmpdir(), 'phpbb-')));

test('URL normalization', () => {
  assert.equal(normalizeUrl(`${B}viewtopic.php?t=5&sid=abc&__cf_chl_tk=zz&hilit=x&start=0#p9`), `${B}viewtopic.php?t=5`);
  assert.equal(normalizeUrl('./viewforum.php?f=2&start=25', B), `${B}viewforum.php?f=2&start=25`);
  assert.equal(normalizeUrl('javascript:void(0)', B), null);
  assert.equal(normalizeImageUrl('./download/file.php?id=5&t=1&sid=a', B), `${B}download/file.php?id=5`);
  assert.equal(parsePageUrl('https://x.org/forum/viewtopic.php?f=1&t=2').board, 'https://x.org/forum/');
  assert.equal(parsePageUrl(`${B}viewtopic.php?p=9`).topicId, null);
});

test('viewforum: deduplicated topics and pagination', () => {
  const first = parseForumPage(fixture('viewforum_f-7.html'), { url: `${B}viewforum.php?f=7`, start: 0 });
  assert.deepEqual(first, { topics: [{ topicId: 101 }, { topicId: 102 }], nextStart: 25 });
  const last = parseForumPage(fixture('viewforum_f-7_start-25.html'), { url: `${B}viewforum.php?f=7&start=25`, start: 25 });
  assert.equal(last.nextStart, null);
  assert.throws(() => parseForumPage('<div id="message"><p>Not authorised</p></div>', { url: B }), new PageError('Not authorised'));
});

test('viewtopic: fields, text and images', () => {
  const { forumId, posts, nextStart } = parseTopicPage(fixture('viewtopic_t-101.html'), { url: `${B}viewtopic.php?t=101` });
  assert.equal(forumId, 7);
  assert.equal(nextStart, 25);
  assert.equal(posts.length, 1);
  assert.deepEqual(posts[0], {
    postId: 1001, author: 'Alice', postIndex: 0,
    firstLine: 'Sample Model', aka: 'First Alias, Second Alias', born: '1 January 1990',
    images: [
      'https://img.example.net/a.jpg',
      `${B}uploads/b-full.png`, `${B}uploads/b.png`,
      'https://img.example.net/full.webp', 'https://cdn.example.net/thumb.webp',
      `${B}download/file.php?id=5`,
    ],
    text: 'Sample Model\nAKA: First Alias, Second Alias\nBorn: 1 January 1990\n\nSome description on two source lines.',
  });
});

test('viewtopic: blockquote kept and all posts', () => {
  const { posts } = parseTopicPage(fixture('viewtopic_t-101.html'), { url: B, start: 25, onlyFirstPost: false, removeBlockquotes: false });
  assert.deepEqual(posts.map((p) => [p.postId, p.postIndex]), [[1001, 25], [1002, 26]]);
  assert.match(posts[0].text, /quoted/);
  assert.ok(posts[0].images.includes('https://img.example.net/quoted.jpg'));
});

test('AKA / Born: order, same line, empty values, false positives', () => {
  const pick = (text) => { const { aka, born } = extractFields(text); return [aka, born]; };
  assert.deepEqual(pick('X AKA: A, B Born: 1990'), ['A, B', '1990']);
  assert.deepEqual(pick('Born: 1990 aka : A'), ['A', '1990']);
  assert.deepEqual(pick('AKA:\nBorn:\nmore'), [null, null]);
  assert.deepEqual(pick('AKA: Born: 1990'), [null, '1990']);
  assert.deepEqual(pick('Osaka: city\nStubborn: yes'), [null, null]);
});

test('challenge detection without false positives', () => {
  assert.ok(isChallengeHtml('<p>Enable JavaScript and cookies to continue</p>'));
  assert.ok(isChallengeHtml('<script>window._cf_chl_opt={}</script>'));
  assert.ok(isChallengeHtml('<div class="cf-turnstile"></div>'));
  assert.ok(!isChallengeHtml(fixture('viewtopic_t-101.html')), 'the Cloudflare script injected into a real page does not count');
});

test('local file identification', () => {
  const id = (html, name, base = B) => { const p = identifyPage(html, name, base); return p && [p.kind, p.topicId ?? p.forumId, p.start]; };
  assert.deepEqual(id('<!-- saved from url=(0050)https://forum.example.com/viewtopic.php?t=9&start=25 -->', 'x.html', null), ['topic', 9, 25]);
  assert.deepEqual(id('', 'viewtopic.php?f=2&t=12&start=50.html'), ['topic', 12, 50]);
  assert.deepEqual(id('', 'topic-12.html'), ['topic', 12, 0]);
  assert.deepEqual(id('', 'forum_3_start_50.html'), ['forum', 3, 50]);
  assert.equal(id('', 'notes.html'), null);
});

test('configuration: validation', () => {
  assert.throws(() => config({ forum: [] }), ConfigError);
  assert.throws(() => config({ rateLimit: { concurrency: 50 } }), ConfigError);
  assert.throws(() => config({ rateLimit: { minDelayMs: 10, maxDelayMs: 1 } }), ConfigError);
  assert.throws(() => resolveConfig({ forums: [3] }), /baseUrl/);
  const cfg = config({ forums: [3, '4', 'http://www.forum.example.com/viewforum.php?f=5&start=50&sid=x', { id: 6, maxPages: 2 }] });
  assert.deepEqual(cfg.forums.map((f) => [f.board, f.forumId, f.start, f.maxPages]), [[B, 3, 0, null], [B, 4, 0, null], [B, 5, 50, null], [B, 6, 0, 2]]);
  resolveConfig(JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')));
});

test('filters', () => {
  const filters = (extra) => config({ filters: extra }).filters;
  const post = { author: 'Éva', firstLine: '*****', aka: '***', born: '1990', text: '*****\nRéal name', images: [] };
  assert.deepEqual(applyFilters(post, filters()), { ...post, firstLine: 'Réal name', aka: null });
  assert.equal(applyFilters({ ...post, born: '**', text: '***\nAKA: ***' }, filters()), null);
  assert.equal(applyFilters(post, filters({ ignoreMasked: false })).firstLine, '*****');
  assert.equal(applyFilters(post, filters({ excludeAuthors: ['eva'] })), null);
  assert.ok(applyFilters(post, filters({ includeKeywords: ['REAL'] })));
  assert.equal(applyFilters(post, filters({ includeKeywords: ['missing'] })), null);
  assert.equal(applyFilters(post, filters({ excludeKeywords: ['réal'] })), null);
  assert.equal(applyFilters(post, filters({ onlyNumeric: true })), null);
  assert.ok(applyFilters({ ...post, firstLine: '12 345' }, filters({ onlyNumeric: true })));
  const twins = [{ firstLine: 'A', born: '1', images: ['x'] }, { firstLine: 'a', born: '1', images: ['y'] }];
  assert.equal(selectPosts(twins, config()).length, 2);
  assert.deepEqual(selectPosts(twins, config({ dedupeBy: 'content' })).map((p) => p.images), [['x', 'y']]);
});

test('import: formats, merging and masked values', async () => {
  assert.equal(parseRecords('{"a":1}\n{"a":2}\n').length, 2);
  assert.equal(parseRecords('{"results":[{},{}]}').length, 2);
  assert.throws(() => parseRecords('nope'), /line 1/);

  const store = await tempStore();
  const cfg = config();
  const record = { url: `${B}viewtopic.php?f=7&t=5&sid=z&__cf_chl_tk=k`, firstLine: 'Name', born: '1990', images: ['./a.jpg', { src: 'data:image/svg+xml,x' }] };
  assert.deepEqual(importRecords([record, 42, {}], { cfg, store }), { added: 1, merged: 0, skipped: 2 });
  // The same post, with its postId and masked, completes the existing one without overwriting it.
  const again = { topicId: 5, postId: 'p77', author: 'Bob', firstLine: '*****', text: '*****\nBorn: ***', images: [`${B}b.jpg`] };
  assert.deepEqual(importRecords([again], { cfg, store }), { added: 0, merged: 1, skipped: 0 });
  assert.deepEqual(importRecords([again], { cfg, store }), { added: 0, merged: 1, skipped: 0 });
  const [post] = store.posts();
  assert.deepEqual([post.postId, post.author, post.firstLine, post.born, post.url], [77, 'Bob', 'Name', '1990', `${B}viewtopic.php?t=5`]);
  assert.deepEqual(post.images, [`${B}a.jpg`, `${B}b.jpg`]);
  assert.equal(store.counts('topic').done, 1);

  const raw = { url: `${B}viewtopic.php?t=101`, html: fixture('viewtopic_t-101.html') };
  assert.equal(importRecords([raw, { ...raw, html: '<script>_cf_chl_opt</script>' }], { cfg, store }).added, 1);
  assert.equal(store.posts().length, 2);
  // No topic: firstLine + born key.
  assert.deepEqual(importRecords([{ firstLine: 'Solo', born: '1' }, { firstLine: 'Solo', born: '1' }], { cfg, store }), { added: 1, merged: 1, skipped: 0 });
  store.close();
});

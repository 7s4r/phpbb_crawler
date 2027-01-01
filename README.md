# phpbb_crawler

Local collector for phpBB topics (prosilver theme) to JSON / NDJSON, with automatic resume. Node.js ≥ 20.18.1, ESM.

This tool **does not bypass any protection**: on a Cloudflare / Turnstile challenge, a 403 or a 429, it marks the URL as `challenged`, stops and keeps its state. Check that the board's terms allow collection, especially when posts are about people.

## Getting started

```bash
npm install
```

Try it offline with the sample pages:

```bash
node src/index.js crawl -c test/fixtures/config.json
```

```bash
node src/index.js export -c test/fixtures/config.json
```

For your own board, copy `config.example.json` to `config.json` (ignored by git, since it may contain cookies), then:

```bash
node src/index.js discover
```

```bash
node src/index.js crawl
```

```bash
node src/index.js export
```

## Commands

| Command | Purpose | Options |
|---|---|---|
| `discover` | walks the `viewforum.php` pages and queues topics | `--list` (URLs to stdout), `--refresh` |
| `crawl` | processes pending topics | `--limit N`, `--retry-failed`, `--retry-challenged`, `--refresh` |
| `import-json [paths]` | merges browser exports (files or folders) | |
| `export` | writes `posts.json`, `posts.ndjson`, `images.txt` to `<storageDir>/exports` | `--format json\|ndjson\|images`, `--out FILE\|-`, `--with-text` |
| `download-images` | downloads the images of the posts kept by the filters | `--retry-failed`, `--retry-challenged` |
| `status` | counters and latest problems | |

All of them accept `-c file`. Exit codes: `0` ok, `1` error, `2` stopped by a challenge, `130` interrupted.

`Ctrl+C` stops cleanly: the current page stays pending. Run the same command again to resume. A second `Ctrl+C` forces the exit.

## Configuration

`config.json`, or `config.js` with an `export default`. Paths are relative to the file. Unknown keys are rejected.

| Key | Default | Details |
|---|---|---|
| `baseUrl` | first forum | board root; required if forums are given by ID |
| `forums` | `[]` | `12`, a `viewforum.php?f=12` URL, or `{ id \| url, start, maxPages }` |
| `onlyFirstPost` | `true` | `false`: all posts, following topic pagination |
| `storageDir` | `./data` | `state.sqlite` database, exports, images |
| `downloadImages` | `false` | `true`: downloads images at the end of `crawl` (uses the network even in `html-dir` mode) |
| `dedupeBy` | `post` | `content`: also merges posts with the same `firstLine` + `born` on export |
| `transport.mode` | `html-dir` | `html-dir`, `fetch` or `browser-import` |
| `transport.cookies`, `headers` | empty | only sent to the `baseUrl` origin |
| `rateLimit.minDelayMs`, `maxDelayMs` | 3000, 8000 | random delay between two requests, **across all workers** |
| `rateLimit.concurrency` | `1` | 4 at most |
| `rateLimit.maxRetries`, `backoff` | 3 | network errors and 5xx only; never after a 403 / 429 |
| `parser.removeBlockquotes`, `removeSignatures` | `true` | |

### Filters

Filters apply to exports and images, not to storage: change them and run `export` again, without crawling again.

- `excludeAuthors`: exact name, ignoring case and accents.
- `includeKeywords` (at least one) and `excludeKeywords` (none): searched in the whole text.
- `ignoreMasked`: `*****` is treated as empty. `firstLine` becomes the first readable line; a fully masked post is dropped.
- `onlyNumeric`: only keeps posts whose `firstLine` is a number (`12 345`, `12.5`).

## Transport modes

**`html-dir`** reads the `.html` files in `transport.htmlDir`, including subfolders. The URL is recovered from the browser comment, the canonical link, the title, or the file name (`viewtopic_t-12.html`, `topic-12.html`, `forum_3_start_50.html`). `crawl` processes the topics in the folder directly, so `discover` is optional. Save pages as "HTML only": "complete page" replaces image URLs with local paths.

**`fetch`** makes plain HTTP requests.

**`browser-import`** downloads nothing: `import-json` reads `transport.importDir`. That command also works in the other modes, and imported topics are no longer requested by `crawl`.

### Import format

A JSON array, a `{ "posts": [...] }` object (or `topics`, `results`, `items`, `records`, `data`) or NDJSON. Each item is either:

- a post: `{ url | topicId, postId, author, firstLine, aka, born, images, text }`, where everything is optional except what identifies it (topic, or `firstLine`);
- or a raw page: `{ url, html }`, parsed like a crawled page.

To export the open page from the browser console:

```js
const blob = new Blob([JSON.stringify({ url: location.href, html: document.documentElement.outerHTML })]);
Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `topic-${Date.now()}.json` }).click();
```

## Exported data

```json
{
  "forumId": 7, "topicId": 101, "start": 0,
  "url": "https://forum.example.com/viewtopic.php?t=101",
  "postId": 1001, "author": "Alice", "postIndex": 0,
  "firstLine": "Sample Model", "aka": "First Alias", "born": "1 January 1990",
  "images": ["https://img.example.net/a.jpg"]
}
```

A post is identified by board + `topicId` + `postId`, otherwise by its position in the topic, otherwise by `firstLine` + `born`. Duplicates complete each other's fields, and a masked value never overwrites a readable one.

## After a challenge stop

1. Wait, or open the page in your browser and export it, then run `import-json`.
2. Run `crawl` again to continue without the blocked URL, or `crawl --retry-challenged` to retry it.

phpBB also answers 403 for a restricted topic: it is then marked `challenged` and stops the crawl, but the next `crawl` moves on to the following topic.

## Code

```
src/index.js      CLI, signals, exit codes
src/config.js     configuration loading and validation
src/crawler.js    queues, rate limiting, retries, images
src/transport.js  html-dir and fetch, error classification
src/parser.js     prosilver extraction, challenge detection
src/store.js      SQLite (node:sqlite, otherwise better-sqlite3)
src/importer.js   browser export merging
src/exporter.js   JSON, NDJSON, image list
src/filters.js    filters and content deduplication
src/urls.js       URL normalization
```

Tests (offline, against a local fake board):

```bash
npm test
```

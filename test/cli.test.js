import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/index.js', import.meta.url));
const HTML = fileURLToPath(new URL('./fixtures/html', import.meta.url));
const fixture = (name) => readFileSync(path.join(HTML, name), 'utf8');

function project(config) {
  const dir = mkdtempSync(path.join(tmpdir(), 'phpbb-cli-'));
  const file = path.join(dir, 'config.json');
  const write = (value) => writeFileSync(file, JSON.stringify(value));
  write(config);
  const start = (...args) => {
    const child = spawn(process.execPath, [CLI, args[0], '-c', file, ...args.slice(1)]);
    const result = { child, out: '', err: '' };
    child.stdout.on('data', (d) => { result.out += d; });
    child.stderr.on('data', (d) => { result.err += d; });
    result.done = new Promise((resolve) => child.on('close', (code) => resolve({ code, out: result.out, err: result.err })));
    return result;
  };
  return { dir, write, start, run: (...args) => start(...args).done };
}

/** Fake board: `route(url, hits)` renvoie { status, body, headers, hang }. */
async function serve(route) {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const hits = requests.filter((r) => r.url === req.url).length;
    const { status = 200, body = '', headers = {}, hang } = route(req.url, hits);
    if (hang) return;
    res.writeHead(status, { 'content-type': 'text/html', ...headers }).end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  after(() => { server.closeAllConnections(); server.close(); });
  return { base: `http://127.0.0.1:${server.address().port}/`, requests };
}

const FAST = { minDelayMs: 0, maxDelayMs: 0, maxRetries: 2, backoff: { baseMs: 1, factor: 1, maxMs: 5 } };
const topicHtml = (id) => `<div id="p${id}0" class="post"><div class="postbody"><div class="content">Name ${id}</div></div></div>`;
const forumHtml = (ids) => `<div class="forumbg">${ids.map((id) => `<a class="topictitle" href="./viewtopic.php?t=${id}">x</a>`).join('')}</div>`;

test('html-dir: discover, crawl, export', async () => {
  const p = project({ baseUrl: 'https://forum.example.com/', forums: [7], transport: { htmlDir: HTML } });
  const found = await p.run('discover', '--list');
  assert.equal(found.code, 0, found.err);
  assert.deepEqual(found.out.trim().split('\n').map((u) => u.split('t=')[1]), ['101', '102', '103']);
  const crawled = await p.run('crawl');
  assert.match(crawled.err, /pending=0 done=3 challenged=0 failed=0/);
  assert.equal((await p.run('export')).code, 0);
  const posts = JSON.parse(readFileSync(path.join(p.dir, 'data/exports/posts.json'), 'utf8'));
  assert.deepEqual(posts.map((x) => [x.topicId, x.firstLine, x.aka, x.born]), [
    [101, 'Sample Model', 'First Alias, Second Alias', '1 January 1990'],
    [103, 'Other Person AKA: OP Born: 1985', 'OP', '1985'],
  ]);
  assert.deepEqual(Object.keys(posts[0]), ['forumId', 'topicId', 'start', 'url', 'postId', 'author', 'postIndex', 'firstLine', 'aka', 'born', 'images']);
  const nd = await p.run('export', '--format', 'ndjson', '--out', '-');
  assert.equal(nd.out.trim().split('\n').length, 2);
  // A page missing from the folder stays pending and the command finishes.
  p.write({ baseUrl: 'https://forum.example.com/', forums: [8], transport: { htmlDir: HTML } });
  assert.match((await p.run('discover')).err, /1 page\(s\) missing/);
});

test('fetch: retries, permanent failures, cookies limited to the origin', async () => {
  const { base, requests } = await serve((url, hits) => {
    if (url.includes('viewforum')) return { body: forumHtml([1, 2, 3]) };
    if (url.endsWith('t=1')) return hits < 3 ? { status: 503 } : { body: topicHtml(1) };
    if (url.endsWith('t=2')) return { status: 404 };
    return { status: 500 };
  });
  const p = project({ baseUrl: base, forums: [7], rateLimit: FAST, transport: { mode: 'fetch', cookies: { a: '1' }, userAgent: 'UA' } });
  assert.equal((await p.run('discover')).code, 0);
  const r = await p.run('crawl');
  assert.equal(r.code, 0);
  assert.match(r.err, /pending=0 done=1 challenged=0 failed=2/);
  const hits = (t) => requests.filter((q) => q.url.endsWith(`t=${t}`)).length;
  assert.deepEqual([hits(1), hits(2), hits(3)], [3, 1, 3]);
  assert.equal(requests[0].headers.cookie, 'a=1');
  assert.equal(requests[0].headers['user-agent'], 'UA');
  // Second run: nothing is requested again.
  const before = requests.length;
  await p.run('crawl');
  assert.equal(requests.length, before);
});

for (const [name, reply] of [
  ['HTTP 403', { status: 403, body: 'no' }],
  ['HTTP 429', { status: 429 }],
  ['challenge HTML with 200', { body: '<title>Just a moment...</title>Enable JavaScript and cookies to continue' }],
]) {
  test(`challenge (${name}): immediate stop, then resume`, async () => {
    let open = false;
    const { base, requests } = await serve((url) => {
      if (url.includes('viewforum')) return { body: forumHtml([1, 2, 3]) };
      return url.endsWith('t=2') && !open ? reply : { body: topicHtml(url.split('t=')[1]) };
    });
    const p = project({ baseUrl: base, forums: [7], rateLimit: FAST, transport: { mode: 'fetch' } });
    await p.run('discover');
    const r = await p.run('crawl');
    assert.equal(r.code, 2);
    assert.match(r.err, /pending=1 done=1 challenged=1 failed=0/);
    assert.equal(requests.length, 3, 'no request after the challenge, no retry');
    open = true;
    assert.match((await p.run('crawl', '--retry-challenged')).err, /pending=0 done=3 challenged=0/);
  });
}

test('SIGINT: clean stop, current page left pending, lock released', async () => {
  let hang = true;
  const { base, requests } = await serve((url) => {
    if (url.includes('viewforum')) return { body: forumHtml([1, 2]) };
    return url.endsWith('t=2') && hang ? { hang: true } : { body: topicHtml(1) };
  });
  const p = project({ baseUrl: base, forums: [7], rateLimit: FAST, transport: { mode: 'fetch' } });
  await p.run('discover');
  const job = p.start('crawl');
  while (!requests.some((r) => r.url.endsWith('t=2'))) await new Promise((r) => setTimeout(r, 20));
  const second = await p.run('crawl');
  assert.equal(second.code, 1);
  assert.match(second.err, /already running/);
  job.child.kill('SIGINT');
  const stopped = await job.done;
  assert.equal(stopped.code, 130);
  assert.match(stopped.err, /pending=1 done=1/);
  hang = false;
  assert.match((await p.run('crawl')).err, /pending=0 done=2/);
});

test('discover stopped by a challenge: resumes at the right page', async () => {
  let open = false;
  const { base, requests } = await serve((url) => {
    if (!url.includes('start=')) return { body: `${forumHtml([1])}<div class="pagination"><a rel="next" href="./viewforum.php?f=7&start=25">n</a></div>` };
    return open ? { body: forumHtml([2]) } : { status: 403 };
  });
  const p = project({ baseUrl: base, forums: [7], rateLimit: FAST, transport: { mode: 'fetch' } });
  assert.equal((await p.run('discover')).code, 2);
  open = true;
  assert.equal((await p.run('discover')).code, 0);
  assert.deepEqual(requests.map((r) => r.url), ['/viewforum.php?f=7', '/viewforum.php?f=7&start=25', '/viewforum.php?f=7&start=25']);
});

test('onlyFirstPost: false follows topic pagination, maxPages limits the forum', async () => {
  const { base, requests } = await serve((url) => {
    if (url.includes('viewforum')) return { body: `${forumHtml([1])}<div class="pagination"><a rel="next" href="./viewforum.php?f=7&start=25">n</a></div>` };
    return { body: url.includes('start=') ? topicHtml(2) : `${topicHtml(1)}<div class="pagination"><a rel="next" href="./viewtopic.php?t=1&start=1">n</a></div>` };
  });
  const p = project({ baseUrl: base, forums: [{ id: 7, maxPages: 1 }], onlyFirstPost: false, rateLimit: { ...FAST, concurrency: 2 }, transport: { mode: 'fetch' } });
  await p.run('discover');
  assert.equal(requests.length, 1);
  assert.match((await p.run('crawl')).err, /done=2/);
  const { out } = await p.run('export', '--format', 'ndjson', '--out', '-');
  assert.deepEqual(out.trim().split('\n').map((l) => JSON.parse(l).postIndex), [0, 1]);
});

test('downloadImages: runs after the crawl, challenged host put on hold', async () => {
  const images = await serve(() => ({ status: 403 }));
  const { base } = await serve((url) => {
    if (url === '/ok.png') return { body: 'PNG', headers: { 'content-type': 'image/png' } };
    if (url === '/page.png') return { body: '<html>' };
    return { body: `<div id="p1" class="post"><div class="content">N<img src="/ok.png"><img src="/page.png"><img src="${images.base}a.png"><img src="${images.base}b.png"></div></div>` };
  });
  const p = project({ baseUrl: base, downloadImages: true, rateLimit: FAST, transport: { mode: 'fetch', cookies: 'secret=1' } });
  writeFileSync(path.join(p.dir, 'in.json'), JSON.stringify([{ url: `${base}viewtopic.php?t=1`, firstLine: 'N' }]));
  await p.run('import-json', path.join(p.dir, 'in.json'));
  const r = await p.run('crawl', '--refresh');
  assert.equal(r.code, 2, r.err);
  assert.match(r.err, /\[images\] pending=1 done=1 challenged=1 failed=1/);
  const files = readdirSync(path.join(p.dir, 'data/images'));
  assert.equal(files.length, 1);
  assert.match(files[0], /^[0-9a-f]{40}\.png$/);
  assert.equal(images.requests.length, 1);
  assert.equal(images.requests[0].headers.cookie, undefined, 'cookies are never sent to another host');
});

test('usage errors', async () => {
  const p = project({ transport: { mode: 'browser-import' } });
  for (const args of [['nope'], ['crawl'], ['crawl', '--limit', '0'], ['export', '--format', 'xml'], ['discover', 'x']]) {
    assert.equal((await p.run(...args)).code, 1, args.join(' '));
  }
});

test('a page that crashes parsing is marked failed and the rest continues', async () => {
  const bomb = `<div class="post"><div class="content">${'<div>'.repeat(50_000)}x`;
  const { base } = await serve((url) => ({ body: url.includes('viewforum') ? forumHtml([1, 2]) : url.endsWith('t=1') ? bomb : topicHtml(2) }));
  const p = project({ baseUrl: base, forums: [7], rateLimit: FAST, transport: { mode: 'fetch' } });
  await p.run('discover');
  const r = await p.run('crawl');
  assert.equal(r.code, 0);
  assert.match(r.err, /pending=0 done=1 challenged=0 failed=1/, r.err);
});

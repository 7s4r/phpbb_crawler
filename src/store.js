// SQLite persistence: page queue, posts, images. node:sqlite if available, otherwise better-sqlite3.
import { createHash } from 'node:crypto';
import { mkdirSync, openSync, closeSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import path from 'node:path';
import { isMasked } from './filters.js';
import { forumUrl, topicUrl } from './urls.js';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS pages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK (kind IN ('forum', 'topic')),
  url TEXT NOT NULL UNIQUE,
  board TEXT NOT NULL,
  forum_id INTEGER,
  topic_id INTEGER,
  start INTEGER NOT NULL DEFAULT 0,
  depth INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'challenged')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS pages_queue ON pages (kind, status, id);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  board TEXT, forum_id INTEGER, topic_id INTEGER, start INTEGER, url TEXT,
  post_id INTEGER, post_index INTEGER,
  author TEXT, first_line TEXT, aka TEXT, born TEXT,
  images TEXT NOT NULL DEFAULT '[]', text TEXT, source TEXT, updated_at TEXT
);
CREATE INDEX IF NOT EXISTS posts_topic ON posts (board, topic_id);
CREATE TABLE IF NOT EXISTS images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  url TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'challenged')),
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT, file TEXT, updated_at TEXT
);
`;

const now = () => new Date().toISOString();

async function openDatabase(file) {
  let DatabaseSync;
  try {
    // node:sqlite emits an "experimental" warning that is of no use to the user.
    const emit = process.emitWarning;
    process.emitWarning = (warning, ...rest) => (/SQLite/.test(String(warning)) ? undefined : emit.call(process, warning, ...rest));
    try {
      ({ DatabaseSync } = await import('node:sqlite'));
    } finally {
      process.emitWarning = emit;
    }
  } catch {
    // Node < 22.13
  }
  if (DatabaseSync) return new DatabaseSync(file);
  try {
    const { default: Database } = await import('better-sqlite3');
    return new Database(file);
  } catch (err) {
    throw new Error(`no SQLite engine: use Node ≥ 22.13 or install better-sqlite3 (${err.message})`);
  }
}

export async function openStore(dir) {
  mkdirSync(dir, { recursive: true });
  return new Store(await openDatabase(path.join(dir, 'state.sqlite')), dir);
}

export class Store {
  #statements = new Map();

  constructor(db, dir) {
    this.db = db;
    this.dir = dir;
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    db.exec(SCHEMA);
  }

  #sql(text) {
    let statement = this.#statements.get(text);
    if (!statement) this.#statements.set(text, (statement = this.db.prepare(text)));
    return statement;
  }

  close() {
    this.#statements.clear();
    this.db.close();
  }

  /** Runs fn (synchronous) atomically. */
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ------------------------------------------------------------ pages

  /** @returns {boolean} true if the page is new */
  addForumPage({ board, forumId, start = 0, depth = 0 }) {
    return this.#sql(`INSERT OR IGNORE INTO pages (kind, url, board, forum_id, start, depth, updated_at)
      VALUES ('forum', ?, ?, ?, ?, ?, ?)`).run(forumUrl(board, forumId, start), board, forumId, start, depth, now()).changes > 0;
  }

  addTopicPage({ board, topicId, forumId = null, start = 0 }) {
    return this.#sql(`INSERT OR IGNORE INTO pages (kind, url, board, forum_id, topic_id, start, updated_at)
      VALUES ('topic', ?, ?, ?, ?, ?, ?)`).run(topicUrl(board, topicId, start), board, forumId, topicId, start, now()).changes > 0;
  }

  /** Next pending page after `afterId`; the cursor avoids looping on a page left pending. */
  nextPage(kind, afterId) {
    return this.#sql(`SELECT * FROM pages WHERE kind = ? AND status = 'pending' AND id > ? ORDER BY id LIMIT 1`).get(kind, afterId) ?? null;
  }

  markPage(id, status, { error = null, attempts = 0 } = {}) {
    this.#sql('UPDATE pages SET status = ?, error = ?, attempts = attempts + ?, updated_at = ? WHERE id = ?')
      .run(status, error, attempts, now(), id);
  }

  markTopicDone(board, topicId, start = 0) {
    this.#sql(`UPDATE pages SET status = 'done', error = NULL, updated_at = ? WHERE url = ?`).run(now(), topicUrl(board, topicId, start));
  }

  dropFollowingPages() {
    this.#sql(`DELETE FROM pages WHERE kind = 'topic' AND start > 0 AND status <> 'done'`).run();
  }

  /** Puts pages of a kind with any of the given statuses back to pending. */
  requeue(kind, statuses) {
    let count = 0;
    for (const status of statuses) {
      count += Number(this.#sql(`UPDATE pages SET status = 'pending', error = NULL WHERE kind = ? AND status = ?`).run(kind, status).changes);
    }
    return count;
  }

  /** Prepares discovery: resumes an unfinished forum, restarts a finished one. */
  prepareForums(forums, { restart = false } = {}) {
    this.transaction(() => {
      const wanted = new Set(forums.map((f) => `${f.board}|${f.forumId}`));
      const states = this.#sql(`SELECT board, forum_id, SUM(status <> 'done') AS open FROM pages WHERE kind = 'forum' GROUP BY board, forum_id`).all();
      const resumable = new Set();
      for (const row of states) {
        const key = `${row.board}|${row.forum_id}`;
        if (!restart && wanted.has(key) && row.open > 0) resumable.add(key);
        else this.#sql(`DELETE FROM pages WHERE kind = 'forum' AND board = ? AND forum_id = ?`).run(row.board, row.forum_id);
      }
      for (const forum of forums) {
        if (!resumable.has(`${forum.board}|${forum.forumId}`)) this.addForumPage(forum);
      }
      this.requeue('forum', ['failed', 'challenged']);
    });
  }

  topics() {
    return this.#sql(`SELECT url, board, forum_id AS forumId, topic_id AS topicId, status, error FROM pages WHERE kind = 'topic' AND start = 0 ORDER BY id`).all();
  }

  problems(limit = 10) {
    return this.#sql(`SELECT url, status, error FROM pages WHERE status IN ('failed', 'challenged') ORDER BY updated_at DESC LIMIT ?`).all(limit);
  }

  counts(kind) {
    const rows = kind === 'image'
      ? this.#sql('SELECT status, COUNT(*) AS n FROM images GROUP BY status').all()
      : this.#sql('SELECT status, COUNT(*) AS n FROM pages WHERE kind = ? GROUP BY status').all(kind);
    const counts = { pending: 0, done: 0, challenged: 0, failed: 0 };
    for (const row of rows) counts[row.status] = Number(row.n);
    return counts;
  }

  // ------------------------------------------------------------ posts

  /** Inserts or merges a post. @returns {'added'|'merged'} */
  savePost(post, source) {
    const row = this.#findPost(post);
    const merged = row ? mergePost(toPost(row), post) : { ...post, images: [...new Set(post.images ?? [])] };
    const values = [
      postKey(merged), merged.board ?? null, merged.forumId ?? null, merged.topicId ?? null, merged.start ?? 0, merged.url ?? null,
      merged.postId ?? null, merged.postIndex ?? null, merged.author ?? null, merged.firstLine ?? null, merged.aka ?? null,
      merged.born ?? null, JSON.stringify(merged.images), merged.text ?? null, source, now(),
    ];
    if (row) {
      this.#sql(`UPDATE posts SET key = ?, board = ?, forum_id = ?, topic_id = ?, start = ?, url = ?, post_id = ?, post_index = ?,
        author = ?, first_line = ?, aka = ?, born = ?, images = ?, text = ?, source = ?, updated_at = ? WHERE id = ?`).run(...values, row.id);
      return 'merged';
    }
    this.#sql(`INSERT INTO posts (key, board, forum_id, topic_id, start, url, post_id, post_index, author, first_line, aka, born,
      images, text, source, updated_at) VALUES (${values.map(() => '?').join(', ')})`).run(...values);
    return 'added';
  }

  /** Same key, or same position in the topic when one of the two copies has no postId. */
  #findPost(post) {
    const exact = this.#sql('SELECT * FROM posts WHERE key = ?').get(postKey(post));
    if (exact || !post.topicId) return exact ?? null;
    const sameTopic = this.#sql('SELECT * FROM posts WHERE board = ? AND topic_id = ? ORDER BY id').all(post.board, post.topicId);
    return sameTopic.find((row) => {
      if (post.postId && row.post_id) return false;
      if (post.postIndex != null && row.post_index != null) return post.postIndex === row.post_index;
      return post.firstLine != null && post.firstLine === row.first_line && (post.born ?? null) === row.born;
    }) ?? null;
  }

  posts() {
    return this.#sql('SELECT * FROM posts ORDER BY forum_id, topic_id, post_index, id').all().map(toPost);
  }

  // ------------------------------------------------------------ images

  addImage(url) {
    return this.#sql('INSERT OR IGNORE INTO images (url, updated_at) VALUES (?, ?)').run(url, now()).changes > 0;
  }

  nextImage(afterId) {
    return this.#sql(`SELECT * FROM images WHERE status = 'pending' AND id > ? ORDER BY id LIMIT 1`).get(afterId) ?? null;
  }

  markImage(id, status, { error = null, file = null, attempts = 0 } = {}) {
    this.#sql('UPDATE images SET status = ?, error = ?, file = COALESCE(?, file), attempts = attempts + ?, updated_at = ? WHERE id = ?')
      .run(status, error, file, attempts, now(), id);
  }

  requeueImages(statuses) {
    let count = 0;
    for (const status of statuses) count += Number(this.#sql(`UPDATE images SET status = 'pending', error = NULL WHERE status = ?`).run(status).changes);
    return count;
  }

  // ------------------------------------------------------------ lock

  /** One crawler per storageDir: two processes would double the request rate. @returns {() => void} */
  lock() {
    const file = path.join(this.dir, 'crawl.lock');
    for (let attempt = 0; ; attempt++) {
      try {
        const fd = openSync(file, 'wx');
        writeSync(fd, String(process.pid));
        closeSync(fd);
        return () => unlinkSync(file);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        const pid = Number(readFileSync(file, 'utf8'));
        if (attempt > 0 || isAlive(pid)) throw new Error(`a crawl is already running (PID ${pid}); if not, delete ${file}`);
        unlinkSync(file); // lock left by a dead process
      }
    }
  }
}

function isAlive(pid) {
  if (!pid || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function postKey(post) {
  const content = () => createHash('sha1').update(`${post.firstLine ?? ''}\n${post.born ?? ''}`).digest('hex');
  if (post.topicId && post.postId) return `p:${post.board}:${post.topicId}:${post.postId}`;
  if (post.topicId && post.postIndex != null) return `i:${post.board}:${post.topicId}:${post.postIndex}`;
  if (post.topicId) return `c:${post.board}:${post.topicId}:${content()}`;
  return `c:${content()}`;
}

const toPost = (row) => ({
  board: row.board, forumId: row.forum_id, topicId: row.topic_id, start: row.start, url: row.url,
  postId: row.post_id, postIndex: row.post_index, author: row.author,
  firstLine: row.first_line, aka: row.aka, born: row.born,
  images: JSON.parse(row.images), text: row.text,
});

/** The latest value wins, unless it is empty or masked ("*****" as seen by a guest). */
function mergePost(old, incoming) {
  const out = { ...old };
  for (const [key, value] of Object.entries(incoming)) {
    if (key === 'images' || value === null || value === undefined || value === '') continue;
    if (isMasked(value) && old[key]) continue;
    out[key] = value;
  }
  // Do not replace readable text with its masked version.
  if (old.text && isMasked(incoming.firstLine) && !isMasked(old.firstLine)) out.text = old.text;
  out.images = [...new Set([...old.images, ...(incoming.images ?? [])])];
  return out;
}

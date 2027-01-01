import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { boardUrl, looseKey, parsePageUrl, toInt } from './urls.js';

export const TRANSPORT_MODES = ['html-dir', 'fetch', 'browser-import'];

const DEFAULTS = {
  baseUrl: null,
  forums: [],
  onlyFirstPost: true,
  storageDir: './data',
  downloadImages: false,
  dedupeBy: 'post',
  transport: {
    mode: 'html-dir',
    htmlDir: './html',
    importDir: './imports',
    userAgent: 'phpbb-crawler/0.1 (local archiver)',
    headers: {},
    cookies: '',
    timeoutMs: 30_000,
  },
  rateLimit: {
    minDelayMs: 3000,
    maxDelayMs: 8000,
    concurrency: 1,
    maxRetries: 3,
    backoff: { baseMs: 5000, factor: 2, maxMs: 120_000 },
  },
  parser: { removeBlockquotes: true, removeSignatures: true },
  filters: {
    excludeAuthors: [],
    includeKeywords: [],
    excludeKeywords: [],
    ignoreMasked: true,
    onlyNumeric: false,
  },
};

export class ConfigError extends Error {}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Recursive merge; an unknown key is an error, to catch typos. */
function merge(defaults, input, prefix = '') {
  const out = { ...defaults };
  for (const [key, value] of Object.entries(input)) {
    if (key.startsWith('$') || key.startsWith('_')) continue; // free-form comments
    const name = prefix + key;
    if (!(key in defaults)) throw new ConfigError(`unknown key: "${name}"`);
    if (value === undefined) continue;
    if (isObject(defaults[key]) && name !== 'transport.headers') {
      if (!isObject(value)) throw new ConfigError(`"${name}" must be an object`);
      out[key] = merge(defaults[key], value, `${name}.`);
    } else {
      out[key] = value;
    }
  }
  return out;
}

export async function loadConfig(file) {
  const abs = path.resolve(file ?? (existsSync('config.js') && !existsSync('config.json') ? 'config.js' : 'config.json'));
  if (!existsSync(abs)) {
    throw new ConfigError(`file not found: ${abs} (copy config.example.json to config.json)`);
  }
  let raw;
  if (/\.[cm]?js$/.test(abs)) {
    raw = (await import(pathToFileURL(abs).href)).default;
  } else {
    try {
      raw = JSON.parse(await readFile(abs, 'utf8'));
    } catch (err) {
      throw new ConfigError(`invalid JSON in ${abs}: ${err.message}`);
    }
  }
  return resolveConfig(raw, path.dirname(abs));
}

export function resolveConfig(raw, baseDir = process.cwd()) {
  if (!isObject(raw)) throw new ConfigError('the configuration must be an object');
  const cfg = merge(DEFAULTS, raw);
  const check = (ok, message) => {
    if (!ok) throw new ConfigError(message);
  };
  const number = (value, name, min, max = Infinity) =>
    check(Number.isFinite(value) && value >= min && value <= max,
      `"${name}" must be a number ≥ ${min}${max === Infinity ? '' : ` and ≤ ${max}`}`);

  for (const key of ['onlyFirstPost', 'downloadImages']) check(typeof cfg[key] === 'boolean', `"${key}" must be a boolean`);
  for (const key of ['removeBlockquotes', 'removeSignatures']) check(typeof cfg.parser[key] === 'boolean', `"parser.${key}" must be a boolean`);
  for (const key of ['ignoreMasked', 'onlyNumeric']) check(typeof cfg.filters[key] === 'boolean', `"filters.${key}" must be a boolean`);
  for (const key of ['excludeAuthors', 'includeKeywords', 'excludeKeywords']) {
    const list = cfg.filters[key];
    check(Array.isArray(list) && list.every((v) => typeof v === 'string' && v.trim()), `"filters.${key}" must be an array of non-empty strings`);
  }
  check(['post', 'content'].includes(cfg.dedupeBy), '"dedupeBy" must be "post" or "content"');

  const rl = cfg.rateLimit;
  number(rl.minDelayMs, 'rateLimit.minDelayMs', 0);
  number(rl.maxDelayMs, 'rateLimit.maxDelayMs', rl.minDelayMs);
  check(Number.isInteger(rl.concurrency), '"rateLimit.concurrency" must be an integer');
  number(rl.concurrency, 'rateLimit.concurrency', 1, 4);
  check(Number.isInteger(rl.maxRetries), '"rateLimit.maxRetries" must be an integer');
  number(rl.maxRetries, 'rateLimit.maxRetries', 0, 20);
  number(rl.backoff.baseMs, 'rateLimit.backoff.baseMs', 0);
  number(rl.backoff.factor, 'rateLimit.backoff.factor', 1);
  number(rl.backoff.maxMs, 'rateLimit.backoff.maxMs', rl.backoff.baseMs);

  const tr = cfg.transport;
  check(TRANSPORT_MODES.includes(tr.mode), `"transport.mode" must be one of: ${TRANSPORT_MODES.join(', ')}`);
  check(isObject(tr.headers) && Object.values(tr.headers).every((v) => typeof v === 'string'), '"transport.headers" must be an object of strings');
  check(typeof tr.cookies === 'string' || isObject(tr.cookies), '"transport.cookies" must be a string or a { name: value } object');
  if (isObject(tr.cookies)) tr.cookies = Object.entries(tr.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
  number(tr.timeoutMs, 'transport.timeoutMs', 1);

  check(Array.isArray(cfg.forums), '"forums" must be an array');
  if (cfg.baseUrl !== null) {
    try {
      cfg.baseUrl = boardUrl(cfg.baseUrl);
    } catch {
      throw new ConfigError('"baseUrl" must be an absolute URL');
    }
  }
  cfg.forums = cfg.forums.map((entry, i) => resolveForum(entry, i, cfg.baseUrl));
  cfg.baseUrl ??= cfg.forums[0]?.board ?? null;

  cfg.storageDir = path.resolve(baseDir, cfg.storageDir);
  tr.htmlDir = path.resolve(baseDir, tr.htmlDir);
  tr.importDir = path.resolve(baseDir, tr.importDir);
  return cfg;
}

/** Accepts 12, "12", a viewforum.php URL, or { id | url, start, maxPages }. */
function resolveForum(entry, index, baseUrl) {
  const where = `forums[${index}]`;
  const spec = isObject(entry) ? entry : { [/^\d+$/.test(String(entry)) ? 'id' : 'url']: entry };
  for (const key of Object.keys(spec)) {
    if (!['id', 'url', 'start', 'maxPages'].includes(key)) throw new ConfigError(`unknown key: "${where}.${key}"`);
  }
  let board = baseUrl;
  let forumId = toInt(spec.id);
  let start = spec.start ?? 0;
  if (spec.url !== undefined) {
    const page = parsePageUrl(spec.url, baseUrl ?? undefined);
    if (page?.kind !== 'forum' || page.forumId === null) throw new ConfigError(`${where}: expected a viewforum.php?f=… URL`);
    board = page.board;
    forumId = page.forumId;
    start = spec.start ?? page.start;
  }
  if (forumId === null) throw new ConfigError(`${where}: invalid forum ID`);
  if (!board) throw new ConfigError(`${where}: "baseUrl" is required when a forum is given by ID`);
  const maxPages = spec.maxPages ?? null;
  if (toInt(start) === null) throw new ConfigError(`${where}.start must be an integer ≥ 0`);
  if (maxPages !== null && !(Number.isInteger(maxPages) && maxPages > 0)) throw new ConfigError(`${where}.maxPages must be an integer > 0`);
  return { board: alignBoard(board, baseUrl), forumId, start: Number(start), maxPages };
}

/** Maps the same board seen over http/https or with/without www to baseUrl. */
export function alignBoard(board, baseUrl) {
  return baseUrl && looseKey(board) === looseKey(baseUrl) ? baseUrl : board;
}

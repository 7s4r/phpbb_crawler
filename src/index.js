#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { ConfigError, loadConfig } from './config.js';
import { crawl, discover, downloadImages, log } from './crawler.js';
import { FORMATS, exportPosts } from './exporter.js';
import { importJson } from './importer.js';
import { openStore } from './store.js';
import { createTransport } from './transport.js';

const HELP = `Usage: node src/index.js <command> [options]

Commands
  discover               list the topics of the configured forums and queue them
      --list             then print all known URLs to stdout
      --refresh          restart from the first page even if a run is unfinished
  crawl                  process pending topics (resumes automatically)
      --limit N          stop after N pages
      --retry-failed     requeue failed pages
      --retry-challenged requeue pages blocked by a challenge
      --refresh          also crawl finished topics again
  import-json [paths]    merge browser exports (default: transport.importDir)
  export                 write results to <storageDir>/exports
      --format F         json, ndjson, images (repeatable; default: all three)
      --out FILE         output file, or - for stdout (single --format)
      --with-text        include the full post text
  download-images        download images (--retry-failed, --retry-challenged)
  status                 show counters and the latest problems

Common options
  -c, --config FILE      default: config.json, otherwise config.js
  -h, --help

Exit codes: 0 ok, 1 error, 2 stopped by a challenge, 130 interrupted`;

const SHARED = { config: { type: 'string', short: 'c' }, help: { type: 'boolean', short: 'h' } };
const RETRY = { 'retry-failed': { type: 'boolean' }, 'retry-challenged': { type: 'boolean' } };
const COMMANDS = {
  discover: { list: { type: 'boolean' }, refresh: { type: 'boolean' } },
  crawl: { limit: { type: 'string' }, refresh: { type: 'boolean' }, ...RETRY },
  'import-json': {},
  export: { format: { type: 'string', multiple: true }, out: { type: 'string' }, 'with-text': { type: 'boolean' } },
  'download-images': RETRY,
  status: {},
};

class UsageError extends Error {}

function parseCommand(argv) {
  const [command, ...rest] = argv;
  if (!command || ['-h', '--help', 'help'].includes(command)) return { help: true };
  if (!Object.hasOwn(COMMANDS, command)) throw new UsageError(`unknown command: ${command}`);
  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: { ...SHARED, ...COMMANDS[command] }, allowPositionals: command === 'import-json' });
  } catch (err) {
    throw new UsageError(err.message);
  }
  const { values, positionals } = parsed;
  if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) throw new UsageError('--limit expects an integer > 0');
  for (const format of values.format ?? []) if (!FORMATS.includes(format)) throw new UsageError(`unknown --format: ${format}`);
  if (values.out && values.format?.length !== 1) throw new UsageError('--out requires exactly one --format');
  return { command, values, paths: positionals, help: values.help };
}

const requeueOf = (values) => [
  ...(values['retry-failed'] ? ['failed'] : []),
  ...(values['retry-challenged'] ? ['challenged'] : []),
  ...(values.refresh ? ['done'] : []),
];

function report({ outcome, missing }) {
  if (missing) log(`${missing} page(s) missing from the HTML folder, left pending`);
  if (outcome === 'interrupted') {
    log('Interrupted. State saved, run the same command again to resume.');
    return 130;
  }
  if (outcome === 'challenged') {
    log('Stopped: the site requires verification or is rate limiting. State saved.\n'
      + 'Wait, or pass the challenge in your browser and use import-json. Then: --retry-challenged.');
    return 2;
  }
  return 0;
}

async function run({ command, values, paths }, cfg, store, signal) {
  if (command === 'status') {
    for (const [label, kind] of [['forums', 'forum'], ['topics', 'topic'], ['images', 'image']]) {
      const c = store.counts(kind);
      console.log(`${label}: pending=${c.pending} done=${c.done} challenged=${c.challenged} failed=${c.failed}`);
    }
    for (const p of store.problems()) console.log(`  ${p.status} ${p.url} (${p.error})`);
    return 0;
  }
  if (command === 'import-json') {
    const r = await importJson({ cfg, store, paths });
    log(`${r.files} file(s): ${r.added} added, ${r.merged} merged, ${r.skipped} skipped, ${r.errors} with errors`);
    return r.errors ? 1 : 0;
  }
  if (command === 'export') {
    const r = await exportPosts({ cfg, store, formats: values.format ?? FORMATS, out: values.out, withText: values['with-text'] });
    for (const w of r.written) log(`${w.format}: ${w.count} → ${w.file}`);
    log(`${r.kept} post(s) kept, ${r.filtered} dropped by filters`);
    return 0;
  }

  const unlock = store.lock();
  try {
    if (command === 'download-images') return report(await downloadImages({ cfg, store, signal, requeue: requeueOf(values) }));

    const transport = createTransport(cfg);
    if (!transport) throw new UsageError('transport.mode = "browser-import": nothing to download, use import-json');

    if (command === 'discover') {
      if (!cfg.forums.length) throw new ConfigError('"forums" is empty');
      const result = await discover({ cfg, store, transport, signal, restart: values.refresh });
      log(`${result.added} new topic(s)`);
      if (values.list) for (const topic of store.topics()) console.log(topic.url);
      return report(result);
    }

    const result = await crawl({ cfg, store, transport, signal, limit: values.limit ? Number(values.limit) : undefined, requeue: requeueOf(values) });
    const code = report(result);
    if (code !== 0 || !cfg.downloadImages) return code;
    return report(await downloadImages({ cfg, store, signal }));
  } finally {
    unlock();
  }
}

async function main() {
  const args = parseCommand(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const cfg = await loadConfig(args.values.config);
  const store = await openStore(cfg.storageDir);
  const controller = new AbortController();
  const onSignal = () => {
    if (controller.signal.aborted) process.exit(130); // second Ctrl+C: exit immediately
    log('\nStopping…');
    controller.abort();
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    return await run(args, cfg, store, controller.signal);
  } finally {
    store.close();
  }
}

try {
  process.exitCode = await main();
} catch (err) {
  const expected = err instanceof ConfigError || err instanceof UsageError;
  log(`${err instanceof ConfigError ? 'Configuration error' : 'Error'}: ${expected || !process.env.DEBUG ? err.message : err.stack}`);
  if (err instanceof UsageError) log('Help: node src/index.js --help');
  process.exitCode = 1;
}

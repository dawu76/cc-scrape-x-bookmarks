#!/usr/bin/env bun
// Searches the bookmark databases: keyword (default), --semantic, --hybrid, or
// --like <id>, optionally reranked with --rerank. With no query it lists bookmarks matching the filters, newest first.
// Run `bun search-bookmarks.ts --help` for options.
import { existsSync } from 'fs';
import { join } from 'path';
import { parseArgs } from 'util';
import {
  type Filters, type Result, embeddingStatus, hybridSearch, keywordSearch, listBookmarks,
  listTopics, openDatabases, queryText, semanticSearch, similarToBookmark
} from './bookmark-query.ts';

const USAGE = `Usage: bun search-bookmarks.ts [query] [--semantic | --hybrid | --like <id>]
  [--from user] [--since YYYY-MM-DD] [--until YYYY-MM-DD]
  [--saved-since YYYY-MM-DD] [--saved-until YYYY-MM-DD]
  [--min-likes N] [--min-views N] [--ticker T] [--media photo|video|any]
  [--quotes] [--topic N] [--rerank] [--limit 20] [--json]
  bun search-bookmarks.ts --list-topics
Write negative numbers with =, e.g. --topic=-1 for bookmarks that fit no topic.
  [--db ./data/bookmarks.db] [--embeddings-db ./data/embeddings.db] [--topics-db ./data/topics.db]`;

const LLM_INSTALL = 'llm is not installed. Run: uv tool install llm --with llm-sentence-transformers';

export function embedQuery(text: string, model: string): Float32Array {
  const bin = process.env.LLM_BIN ?? 'llm';
  let proc;
  try {
    proc = Bun.spawnSync([bin, 'embed', '-m', model, '-c', queryText(model, text)]);
  } catch {
    throw new Error(LLM_INSTALL);
  }
  if (proc.exitCode !== 0) {
    const lines = proc.stderr.toString().trim().split('\n').filter(Boolean);
    throw new Error(`llm embed failed: ${lines[lines.length - 1] ?? `exit code ${proc.exitCode}`}`);
  }
  return new Float32Array(JSON.parse(proc.stdout.toString()));
}

// --rerank rescores this many candidates, so it can promote results the base search ranked lower
export const RERANK_POOL = 50;

export function rerankResults(query: string, results: Result[], limit: number): Result[] {
  if (results.length === 0) return [];
  const cmd = process.env.RERANK_BIN
    ? [process.env.RERANK_BIN]
    : ['uv', 'run', '--quiet', join(import.meta.dir, 'rerank.py')];
  const candidates = results.map(r => ({ id: r.id, text: r.quotedText ? `${r.text}\n\n${r.quotedText}` : r.text }));
  let proc;
  try {
    proc = Bun.spawnSync(cmd, { stdin: new TextEncoder().encode(JSON.stringify({ query, candidates })) });
  } catch {
    throw new Error('uv is not installed. See https://docs.astral.sh/uv/');
  }
  if (proc.exitCode !== 0) {
    const lines = proc.stderr.toString().trim().split('\n').filter(Boolean);
    throw new Error(`Reranking failed: ${lines[lines.length - 1] ?? `exit code ${proc.exitCode}`}`);
  }
  const byId = new Map(results.map(r => [r.id, r]));
  const scored = JSON.parse(proc.stdout.toString()) as { id: string; score: number }[];
  return scored
    .filter(s => byId.has(s.id))
    .map(s => ({ ...byId.get(s.id)!, score: s.score }))
    .slice(0, limit);
}

function toNumber(value: string | undefined, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n)) throw new Error(`${flag} needs a number, got "${value}"`);
  return n;
}

function format(r: Result): string {
  const text = [r.text, r.quotedText && `[quoting @${r.quotedUsername}: ${r.quotedText}]`]
    .filter(Boolean).join(' ').replace(/\s+/g, ' ');
  return [
    `${r.createdAt.slice(0, 10)} @${r.username} ♥${r.likes} · ${r.score.toFixed(3)}`,
    text.length > 280 ? `${text.slice(0, 279)}…` : text,
    r.url
  ].join('\n');
}

function main() {
  const { values: o, positionals } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      semantic: { type: 'boolean' }, hybrid: { type: 'boolean' }, like: { type: 'string' },
      from: { type: 'string' }, since: { type: 'string' }, until: { type: 'string' },
      'saved-since': { type: 'string' }, 'saved-until': { type: 'string' },
      'min-likes': { type: 'string' }, 'min-views': { type: 'string' },
      ticker: { type: 'string' }, media: { type: 'string' }, quotes: { type: 'boolean' },
      rerank: { type: 'boolean' }, topic: { type: 'string' }, 'list-topics': { type: 'boolean' },
      limit: { type: 'string', default: '20' }, json: { type: 'boolean' },
      db: { type: 'string', default: './data/bookmarks.db' },
      'embeddings-db': { type: 'string', default: './data/embeddings.db' },
      'topics-db': { type: 'string', default: './data/topics.db' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (o.help) {
    console.log(USAGE);
    return;
  }
  if (o.media && !['photo', 'video', 'any'].includes(o.media)) {
    throw new Error(`--media must be photo, video or any, got "${o.media}"`);
  }
  if (!existsSync(o.db!)) throw new Error(`${o.db} not found. Run: bun build-db.ts`);

  const query = positionals.join(' ').trim();
  const limit = toNumber(o.limit, '--limit')!;
  if (o.rerank && (!query || o.like)) throw new Error('--rerank needs a search query');
  const pool = o.rerank ? Math.max(limit, RERANK_POOL) : limit;
  const filters: Filters = {
    from: o.from, since: o.since, until: o.until,
    savedSince: o['saved-since'], savedUntil: o['saved-until'],
    minLikes: toNumber(o['min-likes'], '--min-likes'), minViews: toNumber(o['min-views'], '--min-views'),
    ticker: o.ticker, media: o.media as Filters['media'], quotesOnly: o.quotes,
    topic: toNumber(o.topic, '--topic')
  };
  const db = openDatabases({ db: o.db!, embeddingsDb: o['embeddings-db'], topicsDb: o['topics-db'] });

  if (o['list-topics']) {
    for (const t of listTopics(db)) console.log(`${t.topicId}  ${t.size}  ${t.terms.join(', ')}`.trimEnd());
    return;
  }

  let results: Result[];
  if (o.like || o.semantic || o.hybrid) {
    const status = embeddingStatus(db);
    if (status.missing > 0) {
      console.error(`⚠️  ${status.missing} bookmarks have no embedding yet. Run ./embed-bookmarks.sh`);
    }
    if (o.like) {
      results = similarToBookmark(db, o.like, filters, pool);
    } else {
      if (!query) throw new Error(`--${o.semantic ? 'semantic' : 'hybrid'} needs a search query`);
      const vector = embedQuery(query, status.model);
      results = o.semantic
        ? semanticSearch(db, vector, filters, pool)
        : hybridSearch(db, query, vector, filters, pool);
    }
  } else {
    results = query ? keywordSearch(db, query, filters, pool) : listBookmarks(db, filters, limit);
  }
  if (o.rerank) results = rerankResults(query, results, limit);

  if (o.json) {
    for (const r of results) console.log(JSON.stringify(r));
  } else {
    console.log(results.map(format).join('\n\n'));
  }
}

if (import.meta.main) {
  try {
    main();
  } catch (error) {
    console.error(`❌ ${(error as Error).message}`);
    process.exit(1);
  }
}

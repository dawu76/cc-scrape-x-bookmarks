// Search functions over the databases built by build-db.ts.
// search-bookmarks.ts is the CLI; this file holds the logic so tests can call it directly.
import { Database } from 'bun:sqlite';
import { existsSync } from 'fs';

export interface Filters {
  from?: string;                 // username, case-insensitive, no leading @
  since?: string; until?: string;            // YYYY-MM-DD on created_at, inclusive
  savedSince?: string; savedUntil?: string;  // YYYY-MM-DD on captured_at, inclusive
  minLikes?: number; minViews?: number;
  ticker?: string;               // case-insensitive, no leading $
  media?: 'photo' | 'video' | 'any';
  quotesOnly?: boolean;
  topic?: number;
}

export interface Result {
  id: string; url: string; username: string; displayName: string | null;
  text: string; quotedUsername: string | null; quotedText: string | null;
  createdAt: string; capturedAt: string | null; likes: number; views: number;
  score: number;                 // higher is better; meaning depends on the search mode
}

export const BM25_WEIGHTS = [1.0, 0.5, 2.0, 1.0]; // text, quoted_text, username, display_name

const COLUMNS = `b.id, b.url, b.username, b.display_name, b.text, b.quoted_username, b.quoted_text,
  b.created_at, b.captured_at, b.likes, b.views`;

type Params = Record<string, string | number>;

function toResult(row: any, score: number): Result {
  return {
    id: row.id, url: row.url, username: row.username, displayName: row.display_name,
    text: row.text, quotedUsername: row.quoted_username, quotedText: row.quoted_text,
    createdAt: row.created_at, capturedAt: row.captured_at, likes: row.likes, views: row.views,
    score
  };
}

const quote = (term: string) => `"${term.replace(/"/g, '""')}"`;
// word* becomes a prefix search
const term = (text: string) => text.endsWith('*') && text.length > 1 ? `${quote(text.slice(0, -1))}*` : quote(text);

// Turns what a person types into an FTS5 query that can't raise a syntax error.
// Every term is quoted, so punctuation like AT&T or it's is safe. Excluded
// terms go last because FTS5's NOT needs a term on its left. Terms are ANDed;
// anyTerm ORs them instead, for a question typed in plain words.
export function toFtsQuery(input: string, options: { anyTerm?: boolean } = {}): string {
  const tokens: { text: string; phrase: boolean; excluded?: boolean }[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) { i++; continue; }
    const excludedPhrase = input.startsWith('-"', i);
    if (input[i] === '"' || excludedPhrase) {
      const start = excludedPhrase ? i + 2 : i + 1;
      const end = input.indexOf('"', start);
      const stop = end === -1 ? input.length : end;
      const text = input.slice(start, stop).trim();
      if (text) tokens.push({ text, phrase: true, excluded: excludedPhrase });
      i = stop + 1;
      continue;
    }
    let j = i;
    while (j < input.length && !/\s/.test(input[j])) j++;
    tokens.push({ text: input.slice(i, j), phrase: false });
    i = j;
  }

  const parts: string[] = [];
  const excluded: string[] = [];
  const lastIsTerm = () => parts.length > 0 && !/^(AND|OR|NOT)$/.test(parts[parts.length - 1]);
  const addTerm = (t: string) => {
    if (options.anyTerm && lastIsTerm()) parts.push('OR');
    parts.push(t);
  };
  tokens.forEach((token, index) => {
    const { text } = token;
    if (token.phrase) { token.excluded ? excluded.push(quote(text)) : addTerm(quote(text)); return; }
    const isOperator = text === 'AND' || text === 'OR' || text === 'NOT';
    if (isOperator && lastIsTerm() && index < tokens.length - 1) { parts.push(text); return; }
    if (text.startsWith('-') && text.length > 1) { excluded.push(term(text.slice(1))); return; }
    addTerm(term(text));
  });

  // Drop an operator left dangling at the end, e.g. "nvidia OR -crypto"
  while (parts.length > 0 && /^(AND|OR|NOT)$/.test(parts[parts.length - 1])) parts.pop();
  if (parts.length === 0) {
    throw new Error(excluded.length > 0
      ? "A search needs at least one term that isn't excluded"
      : 'Search query is empty');
  }
  // NOT binds tighter than OR, so group the rest or an exclusion only covers the last OR branch
  const included = excluded.length > 0 && parts.length > 1 ? `(${parts.join(' ')})` : parts.join(' ');
  return [included, ...excluded.map(e => `NOT ${e}`)].join(' ');
}

export function filterSql(f: Filters): { where: string; params: Params } {
  const conditions: string[] = [];
  const params: Params = {};
  const add = (condition: string, name: string, value: string | number) => {
    conditions.push(condition);
    params[`$${name}`] = value;
  };

  if (f.from) add('b.username = $from', 'from', f.from.replace(/^@/, ''));
  if (f.since) add('b.created_at >= $since', 'since', f.since);
  if (f.until) add("b.created_at < date($until, '+1 day')", 'until', f.until);
  if (f.savedSince) add('b.captured_at >= $savedSince', 'savedSince', f.savedSince);
  if (f.savedUntil) add("b.captured_at < date($savedUntil, '+1 day')", 'savedUntil', f.savedUntil);
  if (f.minLikes != null) add('b.likes >= $minLikes', 'minLikes', f.minLikes);
  if (f.minViews != null) add('b.views >= $minViews', 'minViews', f.minViews);
  if (f.ticker) {
    add('b.id IN (SELECT bookmark_id FROM tickers WHERE ticker = upper($ticker))', 'ticker', f.ticker.replace(/^\$/, ''));
  }
  if (f.media === 'photo') conditions.push('b.photo_count > 0');
  if (f.media === 'video') conditions.push('b.video_count > 0');
  if (f.media === 'any') conditions.push('b.photo_count + b.video_count > 0');
  if (f.quotesOnly) conditions.push('b.is_quote = 1');
  if (f.topic != null) {
    add('b.id IN (SELECT bookmark_id FROM topics.bookmark_topics WHERE topic_id = $topic)', 'topic', f.topic);
  }

  return { where: conditions.length > 0 ? conditions.join(' AND ') : '1=1', params };
}

const LIKES_WEIGHT = 0.1;
const HALF_LIFE_DAYS = 365;

// Orders keyword results. relevance is -bm25, so higher means a better text match.
// Likes add a log-scaled boost (1,000 likes ≈ ×1.7), and the score halves every
// HALF_LIFE_DAYS. A missing or future date counts as new.
export function rankScore(relevance: number, likes: number, ageDays: number): number {
  const age = Number.isFinite(ageDays) ? Math.max(0, ageDays) : 0;
  return relevance * (1 + LIKES_WEIGHT * Math.log1p(Math.max(0, likes))) * Math.pow(0.5, age / HALF_LIFE_DAYS);
}

const DAY_MS = 86_400_000;

const NO_TOPICS = 'No topics found. Run: uv run analyze_topics.py';

// Filters that read an attached database need it to be there
function checkFilters(db: Database, f: Filters) {
  if (f.topic != null && !isAttached(db, 'topics')) throw new Error(NO_TOPICS);
}

export function keywordSearch(db: Database, query: string, f: Filters, limit: number,
                              options: { anyTerm?: boolean } = {}): Result[] {
  checkFilters(db, f);
  const { where, params } = filterSql(f);
  const rows = db.query(`
    SELECT ${COLUMNS}, bm25(bookmarks_fts, ${BM25_WEIGHTS.join(', ')}) AS bm25
    FROM bookmarks_fts JOIN bookmarks b ON b.rowid = bookmarks_fts.rowid
    WHERE bookmarks_fts MATCH $match AND ${where}
    ORDER BY bm25 LIMIT $pool`).all({
    ...params, $match: toFtsQuery(query, options), $pool: Math.max(limit * 5, 200)
  }) as any[];

  const now = Date.now();
  return rows
    .map(row => toResult(row, rankScore(-row.bm25, row.likes, (now - Date.parse(row.created_at)) / DAY_MS)))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function listBookmarks(db: Database, f: Filters, limit: number): Result[] {
  checkFilters(db, f);
  const { where, params } = filterSql(f);
  const rows = db.query(`SELECT ${COLUMNS} FROM bookmarks b WHERE ${where}
    ORDER BY b.created_at DESC LIMIT $limit`).all({ ...params, $limit: limit }) as any[];
  return rows.map(row => toResult(row, 0));
}

export const COLLECTION = 'bookmarks';
const RRF_K = 60;
const HYBRID_POOL = 200;
const NO_EMBEDDINGS = 'No embeddings found. Run ./embed-bookmarks.sh';

// Opens bookmarks.db read-only and attaches the embeddings and topics databases
// that exist. They are separate files because bookmarks.db is rebuilt every run.
export function openDatabases(paths: { db: string; embeddingsDb?: string; topicsDb?: string }): Database {
  const db = new Database(paths.db, { readonly: true });
  if (paths.embeddingsDb && existsSync(paths.embeddingsDb)) db.run('ATTACH DATABASE ? AS emb', [paths.embeddingsDb]);
  if (paths.topicsDb && existsSync(paths.topicsDb)) db.run('ATTACH DATABASE ? AS topics', [paths.topicsDb]);
  return db;
}

export function isAttached(db: Database, name: string): boolean {
  return (db.query('PRAGMA database_list').all() as { name: string }[]).some(row => row.name === name);
}

function collection(db: Database): { id: number; model: string } {
  if (!isAttached(db, 'emb')) throw new Error(NO_EMBEDDINGS);
  // A file that llm never wrote to has no tables
  const tables = db.query("SELECT count(*) AS n FROM emb.sqlite_master WHERE name IN ('collections', 'embeddings')").get() as any;
  if (tables.n < 2) throw new Error(NO_EMBEDDINGS);
  if (!db.query("SELECT 1 FROM main.sqlite_master WHERE name = 'passages'").get()) {
    throw new Error('bookmarks.db has no passages table. Run: bun build-db.ts');
  }
  const row = db.query('SELECT id, model FROM emb.collections WHERE name = ?').get(COLLECTION) as any;
  if (!row) throw new Error(NO_EMBEDDINGS);
  return row;
}

// llm stores vectors as packed little-endian float32. Copy the bytes, because
// a Float32Array view needs 4-byte alignment and a blob may not have it.
export function decodeVector(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) {
    throw new Error(`Vector length mismatch: ${a.length} vs ${b.length}. Re-run ./embed-bookmarks.sh`);
  }
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA === 0 || normB === 0 ? 0 : dot / Math.sqrt(normA * normB);
}

export function embeddingStatus(db: Database): { model: string; embedded: number; missing: number } {
  const { id, model } = collection(db);
  // A bookmark counts as missing if any of its passages has no embedding
  const row = db.query(`SELECT count(*) AS total, coalesce(sum(missing > 0), 0) AS missing FROM (
      SELECT p.bookmark_id, sum(e.id IS NULL) AS missing
      FROM passages p LEFT JOIN emb.embeddings e ON e.id = p.passage_id AND e.collection_id = ?
      GROUP BY p.bookmark_id)`).get(id) as any;
  return { model, embedded: row.total - row.missing, missing: row.missing };
}

// Exact search: scores every passage of every filtered bookmark, about 39k
// vectors in tens of ms. A bookmark scores as its best passage.
function nearest(db: Database, queryVec: Float32Array, f: Filters, limit: number, excludeId?: string): Result[] {
  const { id } = collection(db);
  checkFilters(db, f);
  const { where, params } = filterSql(f);
  const rows = db.query(`SELECT ${COLUMNS}, e.embedding
    FROM passages p
    JOIN emb.embeddings e ON e.id = p.passage_id AND e.collection_id = $collection
    JOIN bookmarks b ON b.id = p.bookmark_id
    WHERE ${where}`).all({ ...params, $collection: id }) as any[];
  const best = new Map<string, { row: any; score: number }>();
  for (const row of rows) {
    if (row.id === excludeId) continue;
    const score = cosineSimilarity(decodeVector(row.embedding), queryVec);
    if (score > (best.get(row.id)?.score ?? -Infinity)) best.set(row.id, { row, score });
  }
  return [...best.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ row, score }) => toResult(row, score));
}

export function semanticSearch(db: Database, queryVec: Float32Array, f: Filters, limit: number): Result[] {
  return nearest(db, queryVec, f, limit);
}

// Uses the bookmark's first passage, which is the whole bookmark unless it is long
export function similarToBookmark(db: Database, id: string, f: Filters, limit: number): Result[] {
  const { id: collectionId } = collection(db);
  const row = db.query('SELECT embedding FROM emb.embeddings WHERE collection_id = ? AND id = ?')
    .get(collectionId, id) as any;
  if (!row) {
    if (!db.query('SELECT 1 FROM bookmarks WHERE id = ?').get(id)) throw new Error(`Bookmark ${id} not found`);
    throw new Error(`Bookmark ${id} has no embedding. Run ./embed-bookmarks.sh`);
  }
  return nearest(db, decodeVector(row.embedding), f, limit, id);
}

// Reciprocal rank fusion: each list adds 1 / (60 + rank) for the bookmarks it ranks.
// The keyword list matches any term: ANDing every word of a question usually matches nothing.
export function hybridSearch(db: Database, query: string, queryVec: Float32Array, f: Filters, limit: number): Result[] {
  const fused = new Map<string, Result>();
  for (const list of [keywordSearch(db, query, f, HYBRID_POOL, { anyTerm: true }), semanticSearch(db, queryVec, f, HYBRID_POOL)]) {
    list.forEach((result, index) => {
      const entry = fused.get(result.id) ?? { ...result, score: 0 };
      entry.score += 1 / (RRF_K + index + 1);
      fused.set(result.id, entry);
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

// Some models retrieve better when a search query, but not the stored text,
// starts with an instruction. Keyed by the model ID that embeddings.db records.
const BGE_QUERY_PREFIX = 'Represent this sentence for searching relevant passages: ';
export const QUERY_PREFIXES: Record<string, string> = {
  'sentence-transformers/BAAI/bge-small-en-v1.5': BGE_QUERY_PREFIX,
  'sentence-transformers/BAAI/bge-base-en-v1.5': BGE_QUERY_PREFIX,
  'sentence-transformers/BAAI/bge-large-en-v1.5': BGE_QUERY_PREFIX
};

export function queryText(model: string, text: string): string {
  return (QUERY_PREFIXES[model] ?? '') + text;
}

// Largest topics first; -1 (bookmarks that fit no topic) last
export function listTopics(db: Database): { topicId: number; label: string; size: number; terms: string[] }[] {
  if (!isAttached(db, 'topics')) throw new Error(NO_TOPICS);
  const rows = db.query(`SELECT topic_id, label, size, terms FROM topics.topics
    ORDER BY topic_id = -1, size DESC, topic_id`).all() as any[];
  return rows.map(r => ({ topicId: r.topic_id, label: r.label, size: r.size, terms: JSON.parse(r.terms) }));
}

// Fills empty periods between the first and last so a trend has no silent gaps
function nextPeriod(period: string): string {
  if (period.length === 4) return String(Number(period) + 1);
  const [year, month] = period.split('-').map(Number);
  return month === 12 ? `${year + 1}-01` : `${year}-${String(month + 1).padStart(2, '0')}`;
}

// Matching bookmarks per month or year of the tweet date. Counts by captured_at
// would be misleading: the first scrape stamped most of the collection 2025-10.
export function countBy(db: Database, query: string, f: Filters, period: 'month' | 'year'): { period: string; count: number }[] {
  checkFilters(db, f);
  const { where, params } = filterSql(f);
  const from = query
    ? 'bookmarks_fts JOIN bookmarks b ON b.rowid = bookmarks_fts.rowid WHERE bookmarks_fts MATCH $match AND'
    : 'bookmarks b WHERE';
  const rows = db.query(`SELECT substr(b.created_at, 1, ${period === 'month' ? 7 : 4}) AS period, count(*) AS count
    FROM ${from} ${where} GROUP BY period ORDER BY period`)
    .all(query ? { ...params, $match: toFtsQuery(query) } : params) as { period: string; count: number }[];
  const counts = new Map(rows.filter(r => /^\d{4}(-\d{2})?$/.test(r.period)).map(r => [r.period, r.count]));
  const periods = [...counts.keys()];
  if (periods.length === 0) return [];
  const result = [];
  for (let p = periods[0]; p <= periods[periods.length - 1]; p = nextPeriod(p)) {
    result.push({ period: p, count: counts.get(p) ?? 0 });
  }
  return result;
}

// Search functions over the databases built by build-db.ts.
// search-bookmarks.ts is the CLI; this file holds the logic so tests can call it directly.
import type { Database } from 'bun:sqlite';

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

// Turns what a person types into an FTS5 query that can't raise a syntax error.
// Every term is quoted, so punctuation like AT&T or it's is safe. Excluded
// terms go last because FTS5's NOT needs a term on its left.
export function toFtsQuery(input: string): string {
  const tokens: { text: string; phrase: boolean }[] = [];
  let i = 0;
  while (i < input.length) {
    if (/\s/.test(input[i])) { i++; continue; }
    if (input[i] === '"') {
      const end = input.indexOf('"', i + 1);
      const stop = end === -1 ? input.length : end;
      const text = input.slice(i + 1, stop).trim();
      if (text) tokens.push({ text, phrase: true });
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
  tokens.forEach((token, index) => {
    const { text } = token;
    if (token.phrase) { parts.push(quote(text)); return; }
    const isOperator = text === 'AND' || text === 'OR' || text === 'NOT';
    const lastIsTerm = parts.length > 0 && !/^(AND|OR|NOT)$/.test(parts[parts.length - 1]);
    if (isOperator && lastIsTerm && index < tokens.length - 1) { parts.push(text); return; }
    if (text.startsWith('-') && text.length > 1) { excluded.push(quote(text.slice(1))); return; }
    if (text.endsWith('*') && text.length > 1) { parts.push(`${quote(text.slice(0, -1))}*`); return; }
    parts.push(quote(text));
  });

  // Drop an operator left dangling at the end, e.g. "nvidia OR -crypto"
  while (parts.length > 0 && /^(AND|OR|NOT)$/.test(parts[parts.length - 1])) parts.pop();
  if (parts.length === 0) {
    throw new Error(excluded.length > 0
      ? "A search needs at least one term that isn't excluded"
      : 'Search query is empty');
  }
  return [parts.join(' '), ...excluded.map(term => `NOT ${term}`)].join(' ');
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

  return { where: conditions.length > 0 ? conditions.join(' AND ') : '1=1', params };
}

// Orders keyword results. relevance is -bm25, so higher means a better text match.
export function rankScore(relevance: number, likes: number, ageDays: number): number {
  // TODO(owner): decide how much engagement and age should count against text relevance.
  return relevance;
}

const DAY_MS = 86_400_000;

export function keywordSearch(db: Database, query: string, f: Filters, limit: number): Result[] {
  const { where, params } = filterSql(f);
  const rows = db.query(`
    SELECT ${COLUMNS}, bm25(bookmarks_fts, ${BM25_WEIGHTS.join(', ')}) AS bm25
    FROM bookmarks_fts JOIN bookmarks b ON b.rowid = bookmarks_fts.rowid
    WHERE bookmarks_fts MATCH $match AND ${where}
    ORDER BY bm25 LIMIT $pool`).all({
    ...params, $match: toFtsQuery(query), $pool: Math.max(limit * 5, 200)
  }) as any[];

  const now = Date.now();
  return rows
    .map(row => toResult(row, rankScore(-row.bm25, row.likes, (now - Date.parse(row.created_at)) / DAY_MS)))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function listBookmarks(db: Database, f: Filters, limit: number): Result[] {
  const { where, params } = filterSql(f);
  const rows = db.query(`SELECT ${COLUMNS} FROM bookmarks b WHERE ${where}
    ORDER BY b.created_at DESC LIMIT $limit`).all({ ...params, $limit: limit }) as any[];
  return rows.map(row => toResult(row, 0));
}

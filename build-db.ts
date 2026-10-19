#!/usr/bin/env bun
// Rebuilds the SQLite search database from the canonical bookmark collection.
// The JSON stays the source of truth: this file is thrown away and rebuilt on
// every run. It is written to <db>.tmp and renamed into place, so a failed
// build leaves the previous database working.
import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { extname, join } from 'path';

const SCHEMA = `
CREATE TABLE bookmarks (
  id TEXT PRIMARY KEY,            -- tweet IDs exceed 2^53
  url TEXT NOT NULL,
  username TEXT NOT NULL COLLATE NOCASE,
  display_name TEXT,
  is_verified INTEGER NOT NULL,
  text TEXT NOT NULL,
  created_at TEXT NOT NULL,       -- tweet timestamp, ISO 8601
  captured_at TEXT,               -- earliest capture, approximate bookmark date
  replies INTEGER NOT NULL, retweets INTEGER NOT NULL, likes INTEGER NOT NULL,
  bookmark_count INTEGER NOT NULL, views INTEGER NOT NULL,
  is_retweet INTEGER NOT NULL, is_quote INTEGER NOT NULL,
  quoted_id TEXT, quoted_username TEXT, quoted_text TEXT,
  quoted_unavailable INTEGER NOT NULL DEFAULT 0,
  photo_count INTEGER NOT NULL,
  video_count INTEGER NOT NULL    -- includes animated_gif
);
CREATE INDEX bookmarks_username ON bookmarks(username);
CREATE INDEX bookmarks_created_at ON bookmarks(created_at);
CREATE INDEX bookmarks_captured_at ON bookmarks(captured_at);
CREATE INDEX bookmarks_likes ON bookmarks(likes);

CREATE TABLE media (
  bookmark_id TEXT NOT NULL, media_id TEXT NOT NULL, from_quote INTEGER NOT NULL,
  type TEXT NOT NULL, url TEXT NOT NULL,
  local_path TEXT,                -- data/media/<file> when downloaded, else NULL
  PRIMARY KEY (bookmark_id, media_id, from_quote)
);
CREATE TABLE tickers (
  bookmark_id TEXT NOT NULL, ticker TEXT NOT NULL,
  PRIMARY KEY (bookmark_id, ticker)
);
CREATE INDEX tickers_ticker ON tickers(ticker);

CREATE VIRTUAL TABLE bookmarks_fts USING fts5(
  text, quoted_text, username, display_name,
  content='bookmarks', content_rowid='rowid', tokenize='porter unicode61'
);
-- What embed-bookmarks.sh embeds. A bookmark's first passage has the bookmark's
-- ID; a long bookmark's later passages are <id>#2, <id>#3...
CREATE TABLE passages (
  passage_id TEXT PRIMARY KEY, bookmark_id TEXT NOT NULL, seq INTEGER NOT NULL, content TEXT NOT NULL
);
CREATE INDEX passages_bookmark ON passages(bookmark_id);
CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
`;

// $NVDA, $BRK.B; skips dollar amounts like $100
const TICKER = /\$([A-Za-z]{1,6}(?:\.[A-Za-z])?)(?![A-Za-z0-9])/g;

export function extractTickers(text: string): string[] {
  const found = new Set<string>();
  for (const match of text.matchAll(TICKER)) found.add(match[1].toUpperCase());
  return [...found];
}

// X escapes only these three in tweet text. &amp; goes last so "&amp;lt;" stays "&lt;".
export function decodeEntities(text: string): string {
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

// The bge models read at most 512 tokens, about 1,800 characters of English and
// fewer of numbers and tickers. 1,200 leaves room; the overlap keeps a sentence
// cut at a boundary whole in one of the two passages.
export const PASSAGE_CHARS = 1200;
const PASSAGE_OVERLAP = 200;

export function splitPassages(content: string): string[] {
  if (content.length <= PASSAGE_CHARS) return [content];
  const passages: string[] = [];
  const isSpace = (i: number) => /\s/.test(content[i]);
  let start = 0;
  while (start < content.length) {
    let end = Math.min(start + PASSAGE_CHARS, content.length);
    if (end < content.length) {
      // Cut at the last space in the second half, or mid-word if there is none
      let k = end;
      while (k > start + PASSAGE_CHARS / 2 && !isSpace(k)) k--;
      if (isSpace(k)) end = k;
    }
    const passage = content.slice(start, end).trim();
    if (passage) passages.push(passage);
    if (end >= content.length) break;
    // Start the next passage at the first word boundary inside the overlap
    let next = end - PASSAGE_OVERLAP;
    while (next < end && !isSpace(next)) next++;
    start = next < end ? next + 1 : end - PASSAGE_OVERLAP;
  }
  return passages;
}

export function buildDatabase(inputPath: string, dbPath: string, mediaDir: string) {
  if (!existsSync(inputPath)) throw new Error(`Input file not found: ${inputPath}`);
  const data = JSON.parse(readFileSync(inputPath, 'utf8'));
  if (!Array.isArray(data?.bookmarks)) {
    throw new Error(`Invalid input: expected { bookmarks: [...] } in ${inputPath}`);
  }

  // Downloaded photos are named <media id><ext> (see download-media.ts)
  const mediaFiles = new Map<string, string>();
  if (existsSync(mediaDir)) {
    for (const file of readdirSync(mediaDir)) {
      mediaFiles.set(file.slice(0, file.length - extname(file).length), join(mediaDir, file));
    }
  }

  const tmpPath = `${dbPath}.tmp`;
  if (existsSync(tmpPath)) unlinkSync(tmpPath);
  const db = new Database(tmpPath);
  const counts = { bookmarks: 0, media: 0, tickers: 0 };

  try {
    db.run(SCHEMA);
    const insertBookmark = db.prepare(`INSERT OR REPLACE INTO bookmarks VALUES (
      $id, $url, $username, $display_name, $is_verified, $text, $created_at, $captured_at,
      $replies, $retweets, $likes, $bookmark_count, $views, $is_retweet, $is_quote,
      $quoted_id, $quoted_username, $quoted_text, $quoted_unavailable, $photo_count, $video_count)`);
    const insertMedia = db.prepare(`INSERT OR REPLACE INTO media VALUES
      ($bookmark_id, $media_id, $from_quote, $type, $url, $local_path)`);
    const insertTicker = db.prepare('INSERT OR IGNORE INTO tickers VALUES ($bookmark_id, $ticker)');
    const insertPassage = db.prepare('INSERT OR REPLACE INTO passages VALUES (?, ?, ?, ?)');

    db.transaction(() => {
      for (const b of data.bookmarks) {
        if (!b?.id) continue;
        const id = String(b.id);
        const quote = b.quotedTweet ?? null;
        const media: any[] = b.media ?? [];
        const text = decodeEntities(b.text ?? '');
        const quotedText = quote?.text != null ? decodeEntities(quote.text) : null;
        insertBookmark.run({
          $id: id,
          $url: b.url ?? '',
          $username: b.username ?? '',
          $display_name: b.displayName ?? null,
          $is_verified: b.isVerified ? 1 : 0,
          $text: text,
          $created_at: b.timestamp ?? '',
          $captured_at: b.capturedAt ?? null,
          $replies: b.metrics?.replies ?? 0,
          $retweets: b.metrics?.retweets ?? 0,
          $likes: b.metrics?.likes ?? 0,
          $bookmark_count: b.metrics?.bookmarks ?? 0,
          $views: b.metrics?.views ?? 0,
          $is_retweet: b.isRetweet ? 1 : 0,
          $is_quote: b.isQuoteTweet ? 1 : 0,
          $quoted_id: quote?.id != null ? String(quote.id) : null,
          $quoted_username: quote?.username ?? null,
          $quoted_text: quotedText,
          $quoted_unavailable: quote?.unavailable ? 1 : 0,
          $photo_count: media.filter(m => m.type === 'photo').length,
          $video_count: media.filter(m => m.type === 'video' || m.type === 'animated_gif').length
        });
        counts.bookmarks++;

        splitPassages(quotedText != null ? `${text}\n\n${quotedText}` : text).forEach((content, i) => {
          insertPassage.run(i === 0 ? id : `${id}#${i + 1}`, id, i + 1, content);
        });

        const items = [
          ...media.map(m => [m, 0] as const),
          ...(quote?.media ?? []).map((m: any) => [m, 1] as const)
        ];
        for (const [m, fromQuote] of items) {
          if (!m?.id || !m.url) continue;
          insertMedia.run({
            $bookmark_id: id, $media_id: String(m.id), $from_quote: fromQuote,
            $type: m.type ?? '', $url: m.url, $local_path: mediaFiles.get(String(m.id)) ?? null
          });
          counts.media++;
        }

        for (const ticker of extractTickers(`${b.text ?? ''} ${quote?.text ?? ''}`)) {
          insertTicker.run({ $bookmark_id: id, $ticker: ticker });
          counts.tickers++;
        }
      }
    })();

    db.run("INSERT INTO bookmarks_fts(bookmarks_fts) VALUES('rebuild')");
    const info = db.prepare('INSERT INTO build_info VALUES (?, ?)');
    info.run('source', inputPath);
    info.run('source_exported_at', data.exported_at ?? null);
    info.run('built_at', new Date().toISOString());
    info.run('count', String(counts.bookmarks));
    db.close();
  } catch (error) {
    db.close();
    if (existsSync(tmpPath)) unlinkSync(tmpPath);
    throw error;
  }

  renameSync(tmpPath, dbPath);
  return counts;
}

if (import.meta.main) {
  const inputPath = process.argv[2] || './data/x-bookmarks-latest.json';
  const dbPath = process.argv[3] || './data/bookmarks.db';
  const mediaDir = process.env.MEDIA_DIR || './data/media';
  try {
    const counts = buildDatabase(inputPath, dbPath, mediaDir);
    console.log(`✅ Wrote ${counts.bookmarks} bookmarks (${counts.media} media, ${counts.tickers} ticker mentions) to ${dbPath}`);
  } catch (error) {
    console.error(`❌ ${(error as Error).message}`);
    process.exit(1);
  }
}

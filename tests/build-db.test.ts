import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDatabase, extractTickers, PASSAGE_CHARS, splitPassages } from "../build-db.ts";

function bookmark(id: string, ts: string, extra: object = {}) {
  return {
    id, url: `https://x.com/u/status/${id}`, username: "u", displayName: "U",
    isVerified: false, text: `t${id}`, timestamp: ts,
    metrics: { replies: 0, retweets: 0, likes: 0, bookmarks: 0, views: 0 },
    media: [], isRetweet: false, isQuoteTweet: false, quotedTweet: null,
    capturedAt: ts, source: "graphql-api",
    ...extra
  };
}

// Writes a collection file and returns paths for a build into the same temp dir
function setup(bookmarks: object[]) {
  const dir = mkdtempSync(join(tmpdir(), "bm-db-"));
  const input = join(dir, "latest.json");
  const db = join(dir, "bookmarks.db");
  const media = join(dir, "media");
  mkdirSync(media);
  writeFileSync(input, JSON.stringify({ exported_at: "2026-10-18T00:00:00.000Z", bookmarks }));
  return { dir, input, db, media };
}

function query(dbPath: string, sql: string) {
  const db = new Database(dbPath, { readonly: true });
  try {
    return db.query(sql).all() as any[];
  } finally {
    db.close();
  }
}

test("extractTickers returns uppercase, deduplicated tickers in order", () => {
  expect(extractTickers("$nvda and $BRK.B, $100, $NVDA")).toEqual(["NVDA", "BRK.B"]);
});

test("stores IDs above 2^53 exactly", () => {
  const { input, db, media } = setup([bookmark("2111615777241530540", "2026-10-18T00:30:07.000Z")]);
  buildDatabase(input, db, media);
  const rows = query(db, "select id from bookmarks");
  expect(rows[0].id).toBe("2111615777241530540");
  expect(typeof rows[0].id).toBe("string");
});

test("maps metrics, quote and media", () => {
  const { input, db, media } = setup([bookmark("10", "2026-10-01T00:00:00.000Z", {
    metrics: { replies: 45, retweets: 71, likes: 1280, bookmarks: 265, views: 64589 },
    isQuoteTweet: true,
    media: [
      { id: "m1", type: "photo", url: "https://pbs.twimg.com/media/a.jpg" },
      { id: "m2", type: "animated_gif", url: "https://pbs.twimg.com/tweet_video_thumb/b.jpg" }
    ],
    quotedTweet: {
      id: "20", username: "q", text: "quoted words",
      media: [{ id: "m3", type: "photo", url: "https://pbs.twimg.com/media/c.jpg" }]
    }
  })]);
  writeFileSync(join(media, "m1.jpg"), "x");
  buildDatabase(input, db, media);

  const [b] = query(db, "select * from bookmarks");
  expect(b.likes).toBe(1280);
  expect(b.views).toBe(64589);
  expect(b.is_quote).toBe(1);
  expect(b.quoted_text).toBe("quoted words");
  expect(b.quoted_username).toBe("q");
  expect(b.photo_count).toBe(1);
  expect(b.video_count).toBe(1);

  const m = query(db, "select * from media order by media_id");
  expect(m.length).toBe(3);
  expect(m.find(r => r.media_id === "m3").from_quote).toBe(1);
  expect(m.find(r => r.media_id === "m1").local_path.endsWith("m1.jpg")).toBe(true);
  expect(m.find(r => r.media_id === "m2").local_path).toBeNull();
});

test("indexes quoted text with stemming", () => {
  const { input, db, media } = setup([
    bookmark("1", "2026-10-01T00:00:00.000Z", { quotedTweet: { id: "9", text: "memory chips are scarce" } }),
    bookmark("2", "2026-10-02T00:00:00.000Z")
  ]);
  buildDatabase(input, db, media);
  const rows = query(db, "select count(*) as n from bookmarks_fts where bookmarks_fts match 'chip'");
  expect(rows[0].n).toBe(1);
});

test("decodes the HTML entities X escapes in tweet text", () => {
  const { input, db, media } = setup([bookmark("1", "2026-01-01T00:00:00.000Z", {
    text: "AT&amp;T &lt;3 $T &gt; &amp;lt;",
    isQuoteTweet: true, quotedTweet: { id: "9", username: "q", text: "Q&amp;A" }
  })]);
  buildDatabase(input, db, media);
  expect(query(db, "SELECT text, quoted_text FROM bookmarks")).toEqual([
    { text: "AT&T <3 $T > &lt;", quoted_text: "Q&A" }
  ]);
});

const LONG = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" "); // about 5,000 chars

test("splitPassages keeps short content whole", () => {
  expect(splitPassages("short text")).toEqual(["short text"]);
});

test("splitPassages splits long content at spaces, with overlap", () => {
  const passages = splitPassages(LONG);
  expect(passages.length).toBeGreaterThan(3);
  for (const p of passages) {
    expect(p.length).toBeLessThanOrEqual(PASSAGE_CHARS);
    expect(p.split(" ").every(w => /^word\d+$/.test(w))).toBe(true);
  }
  expect(new Set(passages.flatMap(p => p.split(" ")))).toEqual(new Set(LONG.split(" ")));
  for (let i = 1; i < passages.length; i++) {
    expect(passages[i - 1].split(" ")).toContain(passages[i].split(" ")[0]);
  }
});

test("splitPassages cuts a run with no spaces", () => {
  const passages = splitPassages("x".repeat(3000));
  expect(passages.length).toBeGreaterThan(1);
  expect(passages.every(p => p.length <= PASSAGE_CHARS && p.length > 0)).toBe(true);
});

test("passages: short bookmarks keep their ID, long ones get #2, #3...", () => {
  const ts = "2026-01-01T00:00:00.000Z";
  const { input, db, media } = setup([
    bookmark("1", ts, { isQuoteTweet: true, quotedTweet: { id: "9", username: "q", text: "Q&amp;A" } }),
    bookmark("2", ts, { text: LONG })
  ]);
  buildDatabase(input, db, media);
  const rows = query(db, "SELECT passage_id, bookmark_id, seq, content FROM passages ORDER BY bookmark_id, seq");
  // Same content embed-bookmarks.sh embedded before passages, so existing embeddings stay valid
  expect(rows[0]).toEqual({ passage_id: "1", bookmark_id: "1", seq: 1, content: "t1\n\nQ&A" });
  const long = rows.filter(r => r.bookmark_id === "2");
  expect(long.map(r => r.passage_id)).toEqual(splitPassages(LONG).map((_, i) => i === 0 ? "2" : `2#${i + 1}`));
  expect(long.map(r => r.content)).toEqual(splitPassages(LONG));
});

test("tickers table holds one row per bookmark and ticker", () => {
  const { input, db, media } = setup([bookmark("1", "2026-10-01T00:00:00.000Z", {
    text: "buying $AMD", quotedTweet: { id: "9", text: "$amd earnings" }
  })]);
  buildDatabase(input, db, media);
  expect(query(db, "select bookmark_id, ticker from tickers")).toEqual([{ bookmark_id: "1", ticker: "AMD" }]);
});

test("a failed build leaves the existing db intact", () => {
  const { dir, input, db, media } = setup([bookmark("1", "2026-10-01T00:00:00.000Z")]);
  buildDatabase(input, db, media);

  const bad = join(dir, "bad.json");
  writeFileSync(bad, JSON.stringify({ nope: 1 }));
  const proc = Bun.spawnSync(["bun", "build-db.ts", bad, db], {
    cwd: import.meta.dir + "/..", env: { ...process.env, MEDIA_DIR: media }
  });
  expect(proc.exitCode).toBe(1);
  expect(query(db, "select count(*) as n from bookmarks")[0].n).toBe(1);
  expect(existsSync(db + ".tmp")).toBe(false);
});

test("missing input exits 1", () => {
  const { db } = setup([]);
  const proc = Bun.spawnSync(["bun", "build-db.ts", "/nonexistent.json", db], { cwd: import.meta.dir + "/.." });
  expect(proc.exitCode).toBe(1);
});

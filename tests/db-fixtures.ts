// Shared fixtures for the search tests: a small bookmarks.db and an llm-style embeddings.db.
import { Database } from "bun:sqlite";
import { mkdtempSync, mkdirSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { buildDatabase } from "../build-db.ts";

export function bookmark(id: string, username: string, text: string, created: string, captured: string, extra: object = {}) {
  return {
    id, url: `https://x.com/${username}/status/${id}`, username, displayName: username.toUpperCase(),
    isVerified: false, text, timestamp: created,
    metrics: { replies: 0, retweets: 0, likes: 0, bookmarks: 0, views: 0 },
    media: [], isRetweet: false, isQuoteTweet: false, quotedTweet: null,
    capturedAt: captured, source: "graphql-api",
    ...extra
  };
}

const metrics = (likes: number, views = 0) => ({ replies: 0, retweets: 0, likes, bookmarks: 0, views });

export const FIXTURE = [
  bookmark("1", "alice", "Nvidia capex keeps rising $NVDA", "2026-03-31T23:00:00.000Z", "2026-10-01T00:00:00.000Z", {
    metrics: metrics(5000, 90000),
    media: [{ id: "p1", type: "photo", url: "https://pbs.twimg.com/media/p1.jpg" }]
  }),
  bookmark("2", "bob", "crypto and nvidia", "2026-04-02T00:00:00.000Z", "2026-04-03T00:00:00.000Z", {
    metrics: metrics(10), isQuoteTweet: true, quotedTweet: { id: "9", username: "q", text: "rate cuts coming" }
  }),
  bookmark("3", "carol", "AT&T it's covid-19 news about semiconductors", "2026-01-15T00:00:00.000Z", "2026-01-16T00:00:00.000Z", {
    metrics: metrics(300),
    media: [{ id: "v1", type: "video", url: "https://pbs.twimg.com/media/v1.jpg" }]
  }),
  bookmark("4", "dave", "Fed rate cuts are coming", "2026-02-01T00:00:00.000Z", "2026-02-02T00:00:00.000Z", {
    metrics: metrics(50)
  }),
  bookmark("5", "alice", "unrelated gardening", "2026-05-01T00:00:00.000Z", "2026-05-02T00:00:00.000Z", {
    metrics: metrics(1)
  })
];

// Builds a bookmarks.db from bookmark objects and returns its path
export function buildFixture(bookmarks: object[] = FIXTURE) {
  const dir = mkdtempSync(join(tmpdir(), "bm-query-"));
  const input = join(dir, "latest.json");
  const media = join(dir, "media");
  mkdirSync(media);
  writeFileSync(input, JSON.stringify({ bookmarks }));
  const dbPath = join(dir, "bookmarks.db");
  buildDatabase(input, dbPath, media);
  return { dir, dbPath };
}

// Writes an embeddings.db with llm's table layout (llm/embeddings_migrations.py).
// vectors maps bookmark ID to its embedding.
export function createEmbeddingsDb(path: string, model: string, vectors: Record<string, number[]>) {
  const db = new Database(path);
  db.run(`CREATE TABLE collections (id INTEGER PRIMARY KEY, name TEXT UNIQUE, model TEXT)`);
  db.run(`CREATE TABLE embeddings (collection_id INTEGER, id TEXT, embedding BLOB, content TEXT,
    content_blob BLOB, content_type TEXT, content_hash BLOB, metadata TEXT, updated INTEGER,
    PRIMARY KEY (collection_id, id))`);
  db.run("INSERT INTO collections VALUES (1, 'bookmarks', ?)", [model]);
  const insert = db.prepare("INSERT INTO embeddings (collection_id, id, embedding, updated) VALUES (1, ?, ?, 0)");
  for (const [id, vector] of Object.entries(vectors)) {
    insert.run(id, new Uint8Array(new Float32Array(vector).buffer));
  }
  db.close();
  return path;
}

export const FIXTURE_MODEL = "sentence-transformers/BAAI/bge-small-en-v1.5";

// Vectors for FIXTURE; bookmark 4 has none, so it counts as missing
export const FIXTURE_VECTORS: Record<string, number[]> = {
  "1": [1, 0, 0], "2": [0.9, 0.1, 0], "3": [0, 1, 0], "5": [0, 0, 1]
};

// Writes a topics.db in analyze_topics.py's layout. assignments maps bookmark ID to topic.
export function createTopicsDb(path: string, assignments: Record<string, number>,
                               topics: { id: number; label: string; terms: string[] }[]) {
  const db = new Database(path);
  db.run(`CREATE TABLE topics (topic_id INTEGER PRIMARY KEY, label TEXT NOT NULL, size INTEGER NOT NULL,
    terms TEXT NOT NULL, representative_ids TEXT NOT NULL)`);
  db.run("CREATE TABLE bookmark_topics (bookmark_id TEXT PRIMARY KEY, topic_id INTEGER NOT NULL, probability REAL)");
  for (const [id, topic] of Object.entries(assignments)) {
    db.run("INSERT INTO bookmark_topics VALUES (?, ?, 1.0)", [id, topic]);
  }
  for (const t of topics) {
    const size = Object.values(assignments).filter(a => a === t.id).length;
    db.run("INSERT INTO topics VALUES (?, ?, ?, ?, '[]')", [t.id, t.label, size, JSON.stringify(t.terms)]);
  }
  db.close();
  return path;
}

export const FIXTURE_TOPICS = [
  { id: -1, label: "outliers", terms: [] },
  { id: 0, label: "0_nvidia_capex", terms: ["nvidia", "capex"] },
  { id: 3, label: "3_rate_cuts", terms: ["rate", "cuts"] }
];
// Topic 0 is the largest, then outliers, then topic 3
export const FIXTURE_ASSIGNMENTS: Record<string, number> = { "1": 0, "2": 0, "3": -1, "4": 3, "5": -1 };

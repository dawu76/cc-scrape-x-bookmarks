# Bookmark Search Database Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the 35k-bookmark collection fast to search, filter, summarize and group by topic, by deriving SQLite databases from `data/x-bookmarks-latest.json` after every scrape.

**Architecture:** The JSON collection stays the only source of truth. `build-db.ts` rebuilds `data/bookmarks.db` (flat columns, media, tickers, FTS5 index) from it in a few seconds. `llm embed-multi` keeps `data/embeddings.db` up to date incrementally. `analyze_topics.py` (BERTopic) writes `data/topics.db`. A Bun CLI, `search-bookmarks.ts`, attaches all three and runs keyword, semantic and hybrid searches with filters. Datasette gives a browsable UI over the same files.

**Tech Stack:** Bun 1.3 + `bun:sqlite` (FTS5 built in), TypeScript, `bun test`; `llm` 0.36 + `llm-sentence-transformers` (installed with `uv tool`); Python 3.13 via `uv run` with PEP 723 inline deps for BERTopic and the `sentence-transformers` cross-encoder reranker; `datasette<1` via `uvx`.

**Spec:** No separate spec. The design came out of a chat on 2026-10-18 and is recorded in "Design decisions" below. Executors should treat that section as the spec.

## Design decisions

1. **SQLite over LanceDB or DuckDB.** It's one file format that Bun (`bun:sqlite`), `llm`, Datasette and Python's `sqlite3` all read. At 35k rows every option answers in milliseconds, so the choice is about tooling, not speed.
2. **Three database files, not one.** `bookmarks.db` is thrown away and rebuilt on every run, which keeps `build-db.ts` simple (no migrations, no upserts). Embeddings take minutes to compute and are updated incrementally by `llm`, so they live in `embeddings.db`, which a rebuild never touches. Topics are an occasional, slow refit, so they get `topics.db`. The search CLI uses `ATTACH` to join across all three.
3. **No sqlite-vec.** It needs Homebrew SQLite loaded through `Database.setCustomSQLite` (macOS system SQLite blocks extensions, verified 2026-10-18) and would be the repo's first npm dependency. Brute-force cosine over 35k × 384 floats takes tens of milliseconds in TypeScript.
4. **Embedding model `BAAI/bge-small-en-v1.5`** (384 dims, 512-token window). Only 40 of 35,684 bookmarks contain CJK text, so an English model is fine. The 512-token window covers long posts (p99 tweet length is about 3,100 chars) better than MiniLM's 256.
5. **Embedded content is the tweet text plus the quoted tweet's text.** The username is left out. Filters handle authors, and author names would pull unrelated posts by the same person closer together.
6. **FTS5 with `porter unicode61` tokenizer**, so `chip` matches `chips`. The tokenizer drops `$`, so `$NVDA` and `NVDA` match the same rows. For exact ticker filtering, tickers get their own table (6,861 bookmarks contain a `$TICKER`).
7. **Hybrid search uses reciprocal rank fusion** with k = 60 over the top 200 of each list.
8. **Keyword ranking blends relevance with engagement and age through one function, `rankScore`.** How much likes and recency should count is the owner's call (Task 2 marks it as a user contribution).
9. **Search queries get the model's query prefix; stored bookmarks don't.** BGE models retrieve better when a short query starts with `Represent this sentence for searching relevant passages: `. The prefix depends on the model, so it lives in a lookup table keyed by the model ID that `embeddings.db` records. Models not in the table get no prefix.
10. **Reranking is opt-in (`--rerank`).** A cross-encoder (`BAAI/bge-reranker-base`) rescores the top 50 candidates from any search mode by reading the query and each bookmark together. It runs as a Python subprocess per search, which costs a few seconds of model loading. That's fine for a deliberate "best results" search but too slow to be the default.

## Global Constraints

- Runtime is Bun. **No `package.json`, no npm dependencies.** Use only `bun:sqlite`, `node:*` and Bun built-ins. Do not call `Database.setCustomSQLite` or `loadExtension`.
- Python appears only in `analyze_topics.py` and `rerank.py` (PEP 723 headers, `requires-python = ">=3.11,<3.14"` because `umap-learn`'s numba dependency and PyTorch lag new Python releases) and in `llm`, installed with `uv tool install llm --with llm-sentence-transformers`.
- Python tests run with `uv run --python 3.13 --with pytest --with numpy pytest tests -q`. Heavy imports (`bertopic`, `sentence_transformers`) happen inside functions, so tests never load them.
- **Tweet and media IDs are TEXT in every table, parameter and variable.** They exceed 2^53 (for example `2111615777241530540`). Never let one pass through `Number`, `parseInt`, or an INTEGER column.
- Never read `data/x-bookmarks-latest.json` (43 MB) into model context. Inspect it with `jq` or scripts.
- Nothing in this plan writes to `data/x-bookmarks-latest.json`. Derived files: `data/bookmarks.db`, `data/embeddings.db`, `data/topics.db`. `data/` is already gitignored.
- Rebuilt databases are written to `<path>.tmp` and then `renameSync`'d into place, so a failed or interrupted build leaves the previous file intact.
- Embedding collection name: `bookmarks`. Model ID in `llm`: `sentence-transformers/BAAI/bge-small-en-v1.5`.
- Script CLI style follows `export-seed-ids.ts`: positional path arguments with `./data/...` defaults, `❌` error lines on stderr with exit code 1, and a `✅` summary line on success.
- Comments, docs and commit messages follow `~/.claude/CLAUDE.md` writing style (plain, direct, no filler words).
- Work on branch `feat/bookmark-search-db`, created from `main`. Commit at the end of each task.

## Review Focus

1. **Search text that FTS5 can't parse** (`AT&T`, `it's`, `$NVDA`, an unclosed `"`, a query that is only `-crypto`): a friendly result or message, never an `fts5: syntax error` stack trace. Pinned in Task 2 (`toFtsQuery` tests) and Task 4 (CLI exit message).
2. **IDs above 2^53**: a bookmark ID round-trips through `bookmarks.db`, `embeddings.db` joins and `topics.db` unchanged. Pinned in Task 1, Task 6 (reranker output) and Task 7.
3. **Semantic search or reranking before setup** (no `embeddings.db`, `llm` not installed, `uv` not installed): a message naming the exact command to run, with keyword search still working. Pinned in Task 4 and Task 6.
4. **New bookmarks not yet embedded**: semantic results would quietly leave them out. The CLI prints how many are missing and which command fixes it. Pinned in Task 3 (`embeddingStatus`) and Task 4 (stderr warning).
5. **A build that fails midway**: the previous `bookmarks.db` keeps working. Pinned in Task 1.

---

### Task 1: Build `bookmarks.db` from the JSON collection

**Files:**
- Create: `build-db.ts`
- Test: `tests/build-db.test.ts`

**Interfaces:**
- Produces:
  - `extractTickers(text: string): string[]`: uppercase and deduplicated, in order of first appearance.
  - `buildDatabase(inputPath: string, dbPath: string, mediaDir: string): { bookmarks: number; media: number; tickers: number }`: throws `Error` on a missing or invalid input file.
  - CLI: `bun build-db.ts [input] [db]`, defaulting to `./data/x-bookmarks-latest.json` and `./data/bookmarks.db`, with `MEDIA_DIR` defaulting to `./data/media`. Guard with `if (import.meta.main)` so tests can import the functions.
  - Schema (later tasks query these names exactly):

```sql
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
CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);  -- source, source_exported_at, built_at, count
```

- [ ] **Step 1: Write the failing tests** in `tests/build-db.test.ts`. Reuse the `bookmark(id, ts)` fixture shape from `tests/combine.test.ts`, and run against temp dirs.
  - `extractTickers("$nvda and $BRK.B, $100, $NVDA")` → `["NVDA", "BRK.B"]`.
  - "stores IDs above 2^53 exactly": build from one bookmark with id `"2111615777241530540"`. `select id from bookmarks` returns exactly that string, and `typeof` is `"string"`.
  - "maps metrics, quote and media": a quote tweet with likes 1280, a photo and an `animated_gif` in its own media, and a photo in `quotedTweet.media`. Expect `likes = 1280`, `is_quote = 1`, `quoted_text` set, `photo_count = 1`, `video_count = 1`, and 3 `media` rows, one of them with `from_quote = 1`. Put a file named `<media id>.jpg` in the temp media dir and expect that row's `local_path` to end with it.
  - "indexes quoted text with stemming": `select count(*) from bookmarks_fts where bookmarks_fts match 'chip'` is 1 when only `quotedTweet.text` contains "chips".
  - "tickers table": a bookmark whose text and quoted text both contain `$AMD` yields a single `tickers` row `('<id>', 'AMD')`.
  - "a failed build leaves the existing db intact": build once successfully, then run the CLI with an input file containing `{"nope": 1}`. Expect exit 1, the original db still answers `select count(*) from bookmarks` = 1, and no `.tmp` file remains.
  - "missing input exits 1": `Bun.spawnSync(["bun", "build-db.ts", "/nonexistent.json", <tmp db>])` → exit code 1.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test tests/build-db.test.ts`. Expected: FAIL (module not found).

- [ ] **Step 3: Implement `build-db.ts`.** Delete any stale `<db>.tmp`, create the schema, and insert everything inside one transaction with prepared statements. Use `INSERT OR REPLACE` for bookmarks. Then run `INSERT INTO bookmarks_fts(bookmarks_fts) VALUES('rebuild')`, write `build_info`, close, and `renameSync` over `<db>`. On any error, remove the tmp file and rethrow. Ticker regex: `/\$([A-Za-z]{1,6}(?:\.[A-Za-z])?)(?![A-Za-z0-9])/g`. List `mediaDir` once with `readdirSync` to fill `local_path`. File names are `<media id><ext>` (see `download-media.ts`'s `fileName`). Missing optional fields become NULL, and missing metrics become 0. CLI prints `✅ Wrote <n> bookmarks (<m> media, <t> ticker mentions) to <db>`.

- [ ] **Step 4: Run the tests and confirm they pass.** Run `bun test tests/build-db.test.ts`. Expected: PASS. Then run `bun test` (whole suite still green).

- [ ] **Step 5: Run it on the real collection.** Run `time bun build-db.ts`, then `sqlite3 data/bookmarks.db "select count(*) from bookmarks; select count(distinct bookmark_id) from tickers;"`. Expected: the count equals `jq '.bookmarks | length' data/x-bookmarks-latest.json` (35,684 on 2026-10-18), about 6,861 bookmarks have tickers, and the run takes under 10s.

- [ ] **Step 6: Commit**

```bash
git add build-db.ts tests/build-db.test.ts
git commit -m "feat: build a SQLite search database from the bookmark collection"
```

---

### Task 2: Keyword search with filters

**Files:**
- Create: `bookmark-query.ts`
- Test: `tests/bookmark-query.test.ts`

**Interfaces:**
- Consumes: the Task 1 schema, and `buildDatabase` for fixtures.
- Produces (all exported from `bookmark-query.ts`):

```ts
export interface Filters {
  from?: string;                 // username, case-insensitive, no leading @
  since?: string; until?: string;            // YYYY-MM-DD on created_at, inclusive
  savedSince?: string; savedUntil?: string;  // YYYY-MM-DD on captured_at, inclusive
  minLikes?: number; minViews?: number;
  ticker?: string;               // case-insensitive, no leading $
  media?: 'photo' | 'video' | 'any';
  quotesOnly?: boolean;
  topic?: number;                // added in Task 7
}
export interface Result {
  id: string; url: string; username: string; displayName: string | null;
  text: string; quotedUsername: string | null; quotedText: string | null;
  createdAt: string; capturedAt: string | null; likes: number; views: number;
  score: number;                 // higher is better; meaning depends on the search mode
}
export const BM25_WEIGHTS = [1.0, 0.5, 2.0, 1.0]; // text, quoted_text, username, display_name
export function toFtsQuery(input: string): string;  // throws Error on empty or only-excluded input
export function filterSql(f: Filters): { where: string; params: Record<string, string | number> }
                                                    // references alias `b`; where is "1=1" when empty
export function rankScore(relevance: number, likes: number, ageDays: number): number;
export function keywordSearch(db: Database, query: string, f: Filters, limit: number): Result[];
export function listBookmarks(db: Database, f: Filters, limit: number): Result[]; // newest created_at first
```

`toFtsQuery` rules:
- Text in double quotes is one phrase. An unclosed quote runs to the end of the input.
- Uppercase `AND`, `OR` and `NOT` pass through as operators.
- `-word` becomes `NOT "word"`.
- `word*` becomes `"word"*`.
- Every other token becomes `"token"`, with inner `"` doubled.

- [ ] **Step 1: Write the failing tests.**
  - `toFtsQuery("nvidia capex")` → `'"nvidia" "capex"'`
  - `toFtsQuery("nvidia -crypto")` → `'"nvidia" NOT "crypto"'`
  - `toFtsQuery('"rate cuts" OR fed')` → `'"rate cuts" OR "fed"'`
  - `toFtsQuery("semi*")` → `'"semi"*'`
  - `toFtsQuery('"unclosed phrase')` → `'"unclosed phrase"'`
  - `toFtsQuery("-crypto")` and `toFtsQuery("  ")` both throw.
  - "punctuation never breaks FTS": for each of `AT&T`, `it's`, `$NVDA`, `covid-19`, `a"b`, `keywordSearch` against a fixture db returns an array without throwing.
  - Filters, each against a 5-bookmark fixture built with `buildDatabase`. `from: "ALICE"` matches username `alice`. `until: "2026-03-31"` includes a tweet at `2026-03-31T23:00:00.000Z`. `minLikes`. `ticker: "nvda"`. `media: "photo"`. `quotesOnly`. `savedSince` filters on `captured_at`, not `created_at`.
  - `rankScore` contract, which holds for any reasonable blend: with likes and age equal, higher relevance scores higher; with relevance and age equal, more likes scores at least as high.
  - `listBookmarks` with no filters returns newest `created_at` first.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test tests/bookmark-query.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement everything except the body of `rankScore`.** `keywordSearch` selects the top `max(limit * 5, 200)` rows by `bm25(bookmarks_fts, ...BM25_WEIGHTS)` with filters applied, sets `relevance = -bm25`, re-sorts with `rankScore`, and slices to `limit`. Ticker filter: `b.id IN (SELECT bookmark_id FROM tickers WHERE ticker = upper($ticker))`. Date upper bounds use `< date($until, '+1 day')`. Use named parameters only, never string concatenation of user input. Temporarily set `rankScore` to `return relevance;` so the tests pass.

- [ ] **Step 4: USER CONTRIBUTION. Write `rankScore`.** This is where the owner decides whether a search shows the best text match or the most popular one, and how much age counts against a post. Leave a `// TODO(owner)` comment and the placeholder body in place, and ask the owner to write the 5-10 line body. It must satisfy the contract tests from Step 1. Mention the options: log-dampened likes (`Math.log1p(likes)`) so viral posts don't swamp relevance, and an optional recency decay with a half-life in days.

- [ ] **Step 5: Run the tests and confirm they pass.** Run `bun test tests/bookmark-query.test.ts`, then `bun test`. Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add bookmark-query.ts tests/bookmark-query.test.ts
git commit -m "feat: add keyword search and filters over the bookmark database"
```

---

### Task 3: Semantic and hybrid search over `llm` embeddings

**Files:**
- Modify: `bookmark-query.ts`
- Test: `tests/bookmark-query.test.ts` (new `describe("semantic")` block)

**Interfaces:**
- Consumes: `Filters`, `Result`, `filterSql`, `keywordSearch` (Task 2).
- `llm` schema in `embeddings.db` (from `llm/embeddings_migrations.py`, checked 2026-10-18):
  - `collections(id INTEGER PK, name TEXT UNIQUE, model TEXT)`
  - `embeddings(collection_id INTEGER, id TEXT, embedding BLOB, content TEXT, content_blob BLOB, content_type TEXT, content_hash BLOB, metadata TEXT, updated INTEGER, PK(collection_id, id))`
  - `embedding` is little-endian float32 (`struct.pack("<" + "f"*n)`).
- Produces:

```ts
export const COLLECTION = 'bookmarks';
export function openDatabases(paths: { db: string; embeddingsDb?: string; topicsDb?: string }): Database;
       // opens db readonly; ATTACHes embeddingsDb AS emb and topicsDb AS topics when the file exists
export function decodeVector(blob: Uint8Array): Float32Array;  // copies, since blobs may be unaligned
export function cosineSimilarity(a: Float32Array, b: Float32Array): number;
       // throws Error("Vector length mismatch: <a.length> vs <b.length>. Re-run ./embed-bookmarks.sh") when lengths differ
export function embeddingStatus(db: Database): { model: string; embedded: number; missing: number };
       // missing = bookmarks with no row in emb.embeddings for COLLECTION
export function semanticSearch(db: Database, queryVec: Float32Array, f: Filters, limit: number): Result[];
export function similarToBookmark(db: Database, id: string, f: Filters, limit: number): Result[]; // excludes id itself
export function hybridSearch(db: Database, query: string, queryVec: Float32Array, f: Filters, limit: number): Result[];
       // RRF: score = sum over lists of 1 / (60 + rank), rank starting at 1, top 200 of each list
```

All three throw `Error` whose message contains `./embed-bookmarks.sh` when `emb` isn't attached or the collection doesn't exist. `score` is the cosine similarity for semantic results and the RRF sum for hybrid results.

- [ ] **Step 1: Write the failing tests.** Add a fixture helper that creates an `embeddings.db` with the two `llm` tables above and writes 3-dim vectors as `new Uint8Array(new Float32Array(v).buffer)`.
  - `decodeVector` round-trips `[0.5, -1, 2]` from a blob taken from the middle of a larger buffer (byteOffset 1).
  - `cosineSimilarity` of a 3-dim and a 4-dim vector throws, with `Vector length mismatch: 3 vs 4` in the message. `semanticSearch` with a 4-dim query against the 3-dim fixture throws the same error rather than returning results.
  - `semanticSearch` with query `[1,0,0]` orders bookmarks with vectors `[1,0,0]`, `[0.9,0.1,0]` and `[0,1,0]` in that order.
  - Filters apply to semantic results (`from` excludes the closest match).
  - `similarToBookmark("<id of [1,0,0]>")` doesn't return that ID.
  - `hybridSearch`: a bookmark ranked first in both lists comes first, and a bookmark that matches only the keyword still appears.
  - `embeddingStatus` reports `missing: 1` when one of four bookmarks has no embedding, plus the collection's model.
  - Without an attached `emb`, `semanticSearch` throws with `./embed-bookmarks.sh` in the message.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test tests/bookmark-query.test.ts`. Expected: FAIL on the new tests only.

- [ ] **Step 3: Implement.** Semantic search pulls `(b.*, e.embedding)` from `bookmarks b JOIN emb.embeddings e ON e.id = b.id` with filters applied, scores everything in TypeScript, and sorts. No vector index is needed at this size.

- [ ] **Step 4: Run the tests and confirm they pass.** Run `bun test`. Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add bookmark-query.ts tests/bookmark-query.test.ts
git commit -m "feat: add semantic and hybrid search over llm embeddings"
```

---

### Task 4: `search-bookmarks.ts` CLI

**Files:**
- Create: `search-bookmarks.ts`
- Test: `tests/search-cli.test.ts`

**Interfaces:**
- Consumes: everything exported by `bookmark-query.ts`.
- Produces this CLI (parsed with `util.parseArgs`):

```
bun search-bookmarks.ts [query] [--semantic | --hybrid | --like <id>]
  [--from user] [--since D] [--until D] [--saved-since D] [--saved-until D]
  [--min-likes N] [--min-views N] [--ticker T] [--media photo|video|any]
  [--quotes] [--topic N] [--limit 20] [--json]
  [--db ./data/bookmarks.db] [--embeddings-db ./data/embeddings.db] [--topics-db ./data/topics.db]
```

  - Mode: a query alone means keyword. `--semantic` or `--hybrid` embeds the query. `--like` takes a bookmark ID. No query and no `--like` means `listBookmarks`.
  - `embedQuery(text: string, model: string): Float32Array` is exported. It runs `${process.env.LLM_BIN ?? "llm"} embed -m <model> -c <queryText(model, text)>` and parses the JSON array on stdout. The model comes from `embeddingStatus(db).model`, never hardcoded.
  - `QUERY_PREFIXES: Record<string, string>` and `queryText(model: string, text: string): string` are exported from `bookmark-query.ts`. The table maps `sentence-transformers/BAAI/bge-small-en-v1.5`, `sentence-transformers/BAAI/bge-base-en-v1.5` and `sentence-transformers/BAAI/bge-large-en-v1.5` to `"Represent this sentence for searching relevant passages: "`. Unknown models return the text unchanged. Only `--semantic` and `--hybrid` queries use it. `--like` reuses a stored vector and never embeds text.
  - Human output, one block per result: `<YYYY-MM-DD> @<username> ♥<likes> · <score to 3 dp>`, then the text cut to 280 chars on one line, then the URL.
  - `--json` prints one `Result` per line as JSON, full text, for piping to `jq` or reading by Claude.
  - When `embeddingStatus().missing > 0` in semantic, hybrid or like mode, print to stderr: `⚠️  <n> bookmarks have no embedding yet. Run ./embed-bookmarks.sh`.
  - Errors exit 1 with one `❌` line and no stack trace:
    - Missing db: `❌ <db> not found. Run: bun build-db.ts`.
    - `llm` not found (spawn ENOENT): `❌ llm is not installed. Run: uv tool install llm --with llm-sentence-transformers`.
    - Errors thrown by `toFtsQuery` or `semanticSearch`: their message.

- [ ] **Step 1: Write the failing tests.** Spawn the CLI with `cwd` set to the repo root and fixture dbs in a temp dir. For the fake `LLM_BIN`, write a temp shell script `#!/bin/sh\necho '[1,0,0]'` and `chmodSync` it to 0o755.
  - Keyword search prints the matching URL and exits 0.
  - `--json` output: every line passes `JSON.parse` and has `id` as a string.
  - `--semantic "anything"` with the fake `LLM_BIN` ranks the `[1,0,0]` bookmark first.
  - "adds the BGE query prefix": the fixture collection's model is `sentence-transformers/BAAI/bge-small-en-v1.5`, and the fake `LLM_BIN` also writes its arguments to a file (`printf '%s\n' "$@" > "$ARGS_FILE"`). After `--semantic "rate cuts"`, the argument after `-c` is exactly `Represent this sentence for searching relevant passages: rate cuts`.
  - `queryText("some/other-model", "rate cuts")` → `"rate cuts"`.
  - `--semantic` with `--embeddings-db` pointing to a missing file → exit 1, stderr contains `./embed-bookmarks.sh`.
  - `LLM_BIN=/nonexistent` with `--semantic` → exit 1, stderr contains `uv tool install llm`.
  - `bun search-bookmarks.ts -- "-crypto"` → exit 1 with one `❌` line, and stderr doesn't contain `at ` (no stack trace).
  - Missing `--db` → exit 1, stderr contains `bun build-db.ts`.
  - The stderr warning appears when one fixture bookmark has no embedding.

- [ ] **Step 2: Run the tests and confirm they fail.** Run `bun test tests/search-cli.test.ts`. Expected: FAIL.

- [ ] **Step 3: Implement `search-bookmarks.ts`.** Keep it thin: parse args, map them to `Filters`, call `bookmark-query.ts`, and print.

- [ ] **Step 4: Run the tests and confirm they pass.** Run `bun test`. Expected: PASS.

- [ ] **Step 5: Smoke test on real data.** `bun search-bookmarks.ts "energy europe" --since 2026-09-01 --limit 5` prints 5 results. `bun search-bookmarks.ts --ticker NVDA --min-likes 1000 --limit 3 --json | jq -r .url` prints 3 URLs. `time bun search-bookmarks.ts nvidia --limit 20` finishes in under 1s.

- [ ] **Step 6: Commit**

```bash
git add search-bookmarks.ts tests/search-cli.test.ts
git commit -m "feat: add search-bookmarks CLI"
```

---

### Task 5: `embed-bookmarks.sh`

**Files:**
- Create: `embed-bookmarks.sh` (executable)

**Interfaces:**
- Consumes: `data/bookmarks.db` (Task 1).
- Produces: `data/embeddings.db` with collection `bookmarks`, which Tasks 3, 4 and 7 read. Env overrides: `BOOKMARKS_DB`, `EMBEDDINGS_DB`, `EMBED_MODEL`.

This is a wrapper around an external tool and a 100 MB model, so it has no automated test. It's checked by the real run in Steps 2 and 3.

- [ ] **Step 1: Write the script** with `set -euo pipefail`. It runs these checks in order, each failing with a `❌` line naming the fix:
  1. `command -v llm` is found, otherwise print `uv tool install llm --with llm-sentence-transformers`.
  2. `$BOOKMARKS_DB` exists, otherwise print `bun build-db.ts`.
  3. Register the model if `llm embed-models` doesn't list `sentence-transformers/BAAI/bge-small-en-v1.5`: run `llm sentence-transformers register BAAI/bge-small-en-v1.5`.
  4. If `$EMBEDDINGS_DB` already has collection `bookmarks` with a different model (`sqlite3 "$EMBEDDINGS_DB" "select model from collections where name='bookmarks'"`), stop and tell the user to delete `$EMBEDDINGS_DB` to switch models.

  Then run:

```bash
llm embed-multi bookmarks -m "$MODEL" -d "$EMBEDDINGS_DB" \
  --attach bm "$BOOKMARKS_DB" --batch-size 64 \
  --sql "select id, text || coalesce(char(10) || char(10) || quoted_text, '') as content from bm.bookmarks"
```

  Finish by printing `✅ Embeddings: <count> in <EMBEDDINGS_DB>`, with the count from `sqlite3`.

- [ ] **Step 2: First real run.** Run `uv tool install llm --with llm-sentence-transformers` if needed, then `time ./embed-bookmarks.sh`. Expected: count = 35,684, in roughly 3-10 minutes on Apple silicon. Note the actual time in the commit message body.

- [ ] **Step 3: Check that it's incremental and works end to end.**
  - `time ./embed-bookmarks.sh` again finishes in well under a minute, because `llm` skips rows whose content hash hasn't changed.
  - `bun search-bookmarks.ts --like 2111615777241530540 --limit 5` returns posts about European economics or energy, judged by eye.
  - `bun search-bookmarks.ts --hybrid "AI capex bubble" --limit 5` returns relevant posts and prints no missing-embedding warning.

- [ ] **Step 4: Commit**

```bash
chmod +x embed-bookmarks.sh
git add embed-bookmarks.sh
git commit -m "feat: add embed-bookmarks.sh for incremental llm embeddings"
```

---

### Task 6: Optional cross-encoder reranking (`--rerank`)

**Files:**
- Create: `rerank.py`
- Create: `tests/test_rerank.py`
- Modify: `search-bookmarks.ts`
- Test: `tests/search-cli.test.ts`

**Interfaces:**
- Consumes: the `Result` type and the search functions (Tasks 2-3), and the CLI (Task 4).
- Produces:
  - `rerank.py` with a PEP 723 header (`requires-python = ">=3.11,<3.14"`, dependency `sentence-transformers>=3`):
    - `load_model(name: str)` returns `sentence_transformers.CrossEncoder(name, max_length=512)`. The import happens inside this function.
    - `rerank(query: str, candidates: list[dict], model) -> list[dict]`. `model` is anything with `.predict(pairs: list[tuple[str, str]]) -> list[float]`. Returns `[{"id": str, "score": float}]` sorted by score descending. IDs are returned unchanged as strings.
    - CLI: reads `{"query": str, "candidates": [{"id": str, "text": str}], "model": str?}` as JSON on stdin and writes the `rerank` result as JSON on stdout. The default model is `BAAI/bge-reranker-base`.
  - In `search-bookmarks.ts`:
    - `RERANK_POOL = 50`.
    - `rerankResults(query: string, results: Result[], limit: number): Result[]` spawns `process.env.RERANK_BIN` if set, otherwise `["uv", "run", "--quiet", "rerank.py"]`. It sends each candidate's text as `text`, plus two newlines and `quotedText` when present. It reorders by the returned scores, sets `Result.score` to the reranker score, and slices to `limit`.
    - `--rerank` flag: the base search (keyword, semantic or hybrid) fetches `max(limit, RERANK_POOL)` results, then reranks them.
  - Errors, each exiting 1 with a single `❌` line:
    - `--rerank` without query text (list mode or `--like`): `❌ --rerank needs a search query`.
    - `uv` missing (spawn ENOENT): `❌ uv is not installed. See https://docs.astral.sh/uv/`.
    - Reranker exits non-zero: `❌ Reranking failed: <last non-empty stderr line>`.

- [ ] **Step 1: Write the failing Python test** in `tests/test_rerank.py`. Pass a stub model whose `predict` returns `[0.1, 0.9, 0.5]`. `rerank("q", [{"id": "2111615777241530540", ...}, {"id": "b", ...}, {"id": "c", ...}], stub)` returns IDs in the order `["b", "c", "2111615777241530540"]`, the large ID stays a string, and the stub received `("q", <text>)` pairs.

- [ ] **Step 2: Write the failing CLI tests.** For the fake `RERANK_BIN`, write an executable temp script `#!/usr/bin/env bun` that reads the stdin JSON and scores candidates in reverse input order.
  - `nvidia --rerank` with a 3-match fixture returns them in reverse keyword order.
  - Each `--json` line's `score` equals the fake reranker's score.
  - The fake script records the number of candidates it received. With `--limit 2` and 3 fixture matches, it receives 3 (the pool is larger than the limit), and output has 2 lines.
  - `--rerank` with no query → exit 1, stderr contains `needs a search query`.
  - A `RERANK_BIN` that prints `boom` to stderr and exits 2 → exit 1, stderr contains `Reranking failed: boom`.

- [ ] **Step 3: Run both test sets and confirm they fail.** Run the Python test command from Global Constraints and `bun test tests/search-cli.test.ts`. Expected: FAIL on the new tests.

- [ ] **Step 4: Implement `rerank.py` and the CLI changes.**

- [ ] **Step 5: Run the tests and confirm they pass.** Run `bun test` and the Python test command. Expected: PASS.

- [ ] **Step 6: Real check.** The first run downloads `bge-reranker-base` (about 1.1 GB). For three queries (`"AI capex bubble"`, `"european energy crisis"`, `"why rates stay high"`), compare `--hybrid "<q>" --limit 10` against `--hybrid "<q>" --limit 10 --rerank` and note, judged by eye, whether the top 5 got more relevant. Record the per-search time with `time`; expect a few seconds once the model is cached. Put both notes in the commit body. If reranking doesn't visibly help, say so in the commit body. The flag stays either way, because it's opt-in.

- [ ] **Step 7: Commit**

```bash
git add rerank.py tests/test_rerank.py search-bookmarks.ts tests/search-cli.test.ts
git commit -m "feat: add optional cross-encoder reranking to search"
```

---

### Task 7: Topic analysis with BERTopic

**Files:**
- Create: `analyze_topics.py` (underscore, so the test can import it)
- Create: `tests/test_analyze_topics.py`
- Modify: `bookmark-query.ts` (topic filter, `listTopics`)
- Modify: `search-bookmarks.ts` (`--list-topics`)
- Test: `tests/bookmark-query.test.ts`, `tests/search-cli.test.ts`

**Interfaces:**
- Consumes: `data/bookmarks.db`, `data/embeddings.db`.
- Produces `data/topics.db`:

```sql
CREATE TABLE topics (topic_id INTEGER PRIMARY KEY, label TEXT NOT NULL, size INTEGER NOT NULL,
                     terms TEXT NOT NULL,              -- JSON array of top 10 terms
                     representative_ids TEXT NOT NULL); -- JSON array of up to 3 bookmark IDs (strings)
CREATE TABLE bookmark_topics (bookmark_id TEXT PRIMARY KEY, topic_id INTEGER NOT NULL, probability REAL);
CREATE TABLE topic_months (topic_id INTEGER, month TEXT, count INTEGER,  -- month = YYYY-MM of captured_at
                           PRIMARY KEY (topic_id, month));
CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);  -- model, min_topic_size, n_docs, outlier_share, built_at
```

  Topic `-1` holds outliers (label `outliers`). Topic IDs change between refits, so nothing should store them long term.
- Python functions in `analyze_topics.py`. `bertopic`, `umap` and `hdbscan` are imported inside `fit_topics` only, so tests can import the module cheaply.
  - `load_inputs(bookmarks_db: str, embeddings_db: str, collection: str = "bookmarks") -> tuple[list[str], list[str], np.ndarray, list[str | None]]` returns ids, docs, a float32 n×d matrix, and captured_at months. It covers only bookmarks that have embeddings, in the same order across all four.
  - `fit_topics(docs, embeddings, min_topic_size: int) -> tuple[list[int], list[float], dict[int, dict]]`
  - `write_results(topics_db: str, ids, topics, probs, topic_info: dict[int, dict], months) -> None` writes to `.tmp` and then renames.
  - CLI: `uv run analyze_topics.py [--min-topic-size 40]`.
- TypeScript additions:
  - `Filters.topic` → `b.id IN (SELECT bookmark_id FROM topics.bookmark_topics WHERE topic_id = $topic)`. It throws with `uv run analyze_topics.py` in the message when `topics` isn't attached.
  - `listTopics(db): { topicId: number; label: string; size: number; terms: string[] }[]`, ordered by size descending, with `-1` last.

Fixed BERTopic settings (record them in `build_info`):
- `UMAP(n_neighbors=15, n_components=5, min_dist=0.0, metric="cosine", random_state=42)`
- `HDBSCAN(min_cluster_size=min_topic_size, metric="euclidean", cluster_selection_method="eom", prediction_data=True)`
- `CountVectorizer(stop_words="english", min_df=5, ngram_range=(1, 2))`
- Precomputed embeddings are passed to `fit_transform`. Map BERTopic's representative docs back to IDs with a text-to-first-ID dict.

PEP 723 header: `requires-python = ">=3.11,<3.14"`, with dependencies `bertopic>=0.16`, `numpy`, `scikit-learn`, `umap-learn` and `hdbscan`.

- [ ] **Step 1: Write the failing Python tests** in `tests/test_analyze_topics.py`, using temp sqlite files made with the stdlib `sqlite3` and `llm`'s table layout from Task 3.
  - `load_inputs` returns IDs as `str` and keeps `"2111615777241530540"` exact. It skips a bookmark that has no embedding. Embeddings decode to the original float32 values. Months come out as `"2026-10"`.
  - `write_results` with fake topics `[0, 0, -1]` writes 3 `bookmark_topics` rows and `topics` rows for 0 and -1, keeps `representative_ids` as a JSON array of strings, and writes `topic_months` counts.

- [ ] **Step 2: Run and confirm they fail.** Run the Python test command from Global Constraints. Expected: FAIL (module not found).

- [ ] **Step 3: Implement `analyze_topics.py`.** It prints `✅ <k> topics, <outlier %> outliers, <n> bookmarks → data/topics.db`.

- [ ] **Step 4: Run the Python tests and confirm they pass.** Same command as Step 2. Expected: PASS.

- [ ] **Step 5: Write the failing TypeScript tests** with a fixture `topics.db`. `keywordSearch` with `topic: 3` returns only topic-3 bookmarks. `listTopics` orders by size with `-1` last. `--topic 3` without a topics db → exit 1 with `uv run analyze_topics.py` in stderr. `--list-topics` prints `<id>  <size>  <terms joined by ", ">` per line.

- [ ] **Step 6: Implement the TypeScript changes, then run `bun test`.** Expected: PASS.

- [ ] **Step 7: Real run.** Run `time uv run analyze_topics.py`, then `bun search-bookmarks.ts --list-topics | head -20`. Expected: between 30 and 400 topics, outliers under about 50% (print the actual share), and readable top terms. Note the topic count, outlier share and runtime in the commit body. If outliers exceed 50%, try `--min-topic-size 25` once and record both results.

- [ ] **Step 8: Commit**

```bash
git add analyze_topics.py tests/test_analyze_topics.py bookmark-query.ts search-bookmarks.ts tests/bookmark-query.test.ts tests/search-cli.test.ts
git commit -m "feat: add BERTopic topic analysis and topic filters"
```

---

### Task 8: Datasette browser and pipeline docs

**Files:**
- Create: `view-db.sh` (executable), `datasette-metadata.json`
- Modify: `CLAUDE.md` (new Step 10, new "🔎 Querying the collection" section, Tests section)
- Modify: `README.md` (short section pointing to Step 10)
- Modify: `.claude/skills/x-bookmarks/SKILL.md`. This file is untracked and local only, so don't commit it.

**Interfaces:**
- Consumes: every file and command from Tasks 1-7.

- [ ] **Step 1: Write `datasette-metadata.json`.** Under `databases.bookmarks.tables.bookmarks`, set `fts_table: "bookmarks_fts"`, `fts_pk: "rowid"`, `sort_desc: "created_at"`, `facets: ["username", "is_quote"]` and `size: 50`. Write `view-db.sh`, which runs `uvx --from 'datasette<1' datasette data/bookmarks.db` plus `data/topics.db` when it exists, with `--metadata datasette-metadata.json -p 8081 --open`. Port 8081 avoids clashing with `view-bookmarks.sh` on 8080. Check the port with `lsof` the same way `view-bookmarks.sh` does.

- [ ] **Step 2: Verify.** Start `./view-db.sh` in the background. `curl -s 'http://127.0.0.1:8081/bookmarks/bookmarks.json?_search=nvidia&_size=1&_shape=array' | jq length` prints `1`. Stop the server.

- [ ] **Step 3: Update `CLAUDE.md`.**
  - **Step 10: Build the search database**, run on every run after Step 9:
    1. `bun build-db.ts` (seconds).
    2. `./embed-bookmarks.sh` (minutes the first time, then only new bookmarks).
    3. Optionally, `uv run analyze_topics.py` when you want fresh topics. It refits everything and topic IDs change.

    Expected output lines for each.
  - **🔎 Querying the collection**, written for Claude:
    - Use `bun search-bookmarks.ts ... --json --limit N`, or `sqlite3 data/bookmarks.db` for counts and aggregates.
    - Never read the JSON collection for a question.
    - For summaries, fetch at most about 200 results and summarize those.
    - Topic workflow: `--list-topics`, then `--topic N --json`.
    - Include four example queries: keyword with filters, semantic, `--hybrid ... --rerank` (noting it's slower and best when quality matters more than speed), and a `sqlite3` aggregate (bookmarks per month by `captured_at`).
  - **Tests section:** mention the new test files and the Python test command from Global Constraints.

- [ ] **Step 4: Mirror Step 10 and the querying section** in `.claude/skills/x-bookmarks/SKILL.md`, matching that file's existing structure.

- [ ] **Step 5: Final check.** Run `bun test` (all pass) and the Python test command from Global Constraints (all pass). Then run the full Step 10 sequence once more from a clean state: `rm data/bookmarks.db && bun build-db.ts && ./embed-bookmarks.sh`. Expected: embedding is incremental (fast) even though `bookmarks.db` was rebuilt, which confirms that keeping embeddings in a separate file works.

- [ ] **Step 6: Commit**

```bash
chmod +x view-db.sh
git add view-db.sh datasette-metadata.json CLAUDE.md README.md
git commit -m "docs: add search database step and Datasette viewer"
```

---

## Out of scope

- LLM-written topic labels and summaries. Claude can label topics in-session from `--list-topics` output and representative bookmarks. Automate it later if that gets repetitive.
- Changes to `bookmark-viewer.html`.
- sqlite-vec, LanceDB, DuckDB (see Design decisions 1 and 3).
- Image search over `data/media`.

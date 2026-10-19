# Search Internals

How the bookmark search database is built and queried, and why it works the
way it does. This is for anyone changing `build-db.ts`, `bookmark-query.ts`,
`search-bookmarks.ts`, `analyze_topics.py` or `rerank.py`. The steps for
running it live in [CLAUDE.md](../CLAUDE.md) (Step 10 and "Querying the
Collection"); the embedding model choice and its costs are in
[embedding-models.md](embedding-models.md).

Numbers below were measured on 2026-10-18 and 2026-10-19 against a
collection of 35,684 bookmarks on an Apple silicon Mac.

## Overview

```
data/x-bookmarks-latest.json   (source of truth, written by combine-bookmarks.ts)
        │
        ├─ bun build-db.ts ──────────► data/bookmarks.db    rebuilt from scratch, ~1 s
        │                                 bookmarks, media, tickers, bookmarks_fts, passages
        │
        ├─ ./embed-bookmarks.sh ─────► data/embeddings.db   incremental, llm embed-multi
        │                                 one vector per passage
        │
        └─ uv run analyze_topics.py ─► data/topics.db       occasional full refit, ~40 s
                                          topics, bookmark_topics, topic_months

bun search-bookmarks.ts  opens bookmarks.db read-only, ATTACHes the other two
                         as emb and topics, and caches query vectors in
                         data/query-cache.db
```

`search-bookmarks.ts` is a thin CLI: it parses options and prints results.
The search logic lives in `bookmark-query.ts` so tests can call it directly.

## Storage

### SQLite, in three files

SQLite was picked over LanceDB and DuckDB because Bun (`bun:sqlite`), `llm`,
Datasette and Python's `sqlite3` all read it, and the repo needs no npm
dependency for it. At 35k rows every option answers in milliseconds, so the
choice was about tooling.

The data is split by how often each part changes and how expensive it is to
rebuild:

| File | Rebuilt | Why it's separate |
|---|---|---|
| `bookmarks.db` | Every run, from scratch | No migrations or upserts to get wrong: delete it and run `bun build-db.ts` |
| `embeddings.db` | Incrementally by `llm` | A full embed takes about 13 minutes; rebuilding `bookmarks.db` must never throw that away |
| `topics.db` | When you ask for it | A refit renumbers every topic |

The search CLI joins them with `ATTACH DATABASE`. Missing optional files are
fine: keyword search works with only `bookmarks.db`, and the semantic and
topic options say which command creates the file they need.

All three builds write to `<file>.tmp` and rename it into place (`llm` manages
`embeddings.db` itself), so a crash mid-build leaves the previous file
working.

### What goes into `bookmarks.db`

- **IDs are TEXT everywhere.** Tweet IDs such as `2111615777241530540` are
  above 2^53, so a JavaScript `Number` or an INTEGER column would round them.
- **HTML entities are decoded.** X escapes `<`, `>` and `&` in tweet text
  (2,819 bookmarks had them). `decodeEntities` turns them back into
  characters, replacing `&amp;` last so a literal `&amp;lt;` stays `&lt;`.
- **Tickers get their own table.** FTS5's tokenizer drops `$`, so a text
  search for `$NVDA` also matches the word "nvda". `extractTickers` finds
  `$NVDA` and `$BRK.B` but skips dollar amounts like `$100`, giving 15,407
  mentions in 7,185 bookmarks. `--ticker NVDA` filters on that table.
- **Media rows record the downloaded file** (`local_path`) when
  `download-media.ts` saved it, so Datasette and SQL can find the image.
- **`created_at` is the tweet date; `captured_at` is not a reliable bookmark
  date.** The first scrape stamped 28,030 bookmarks with October 2025, so
  `captured_at` mostly shows when a bookmark was scraped. Counts and trends
  use `created_at`.

## Keyword search

### Index

`bookmarks_fts` is an FTS5 external-content table over `text`, `quoted_text`,
`username` and `display_name`, using the `porter unicode61` tokenizer, so
`chip` matches `chips` and accents fold. Results are ranked by `bm25()` with
column weights `[1.0, 0.5, 2.0, 1.0]` (`BM25_WEIGHTS`): a match in the
author's username counts double, and a match in the quoted tweet counts half,
since the quote is context rather than what the bookmark says.

### Query syntax

`toFtsQuery` turns what a person types into an FTS5 query that can't raise a
syntax error. Raw FTS5 rejects things people type all the time (`AT&T`,
`it's`, an unclosed quote, a query that is only `-crypto`), so every term is
quoted and the parser handles the rest:

| Typed | Meaning |
|---|---|
| `capex nvidia` | both words (AND) |
| `"rate cuts"` | the phrase |
| `semi*` | prefix |
| `-crypto`, `-"rate cuts"`, `-semi*` | exclude |
| `nvidia OR amd` | either; `AND`, `OR`, `NOT` work in capitals between terms |

Exclusions move to the end because FTS5's `NOT` needs a term on its left.
When there are exclusions and more than one included term, the included part
is wrapped in parentheses. Without them, `nvidia OR amd -crypto` would parse
as `nvidia OR (amd NOT crypto)`, since `NOT` binds tighter than `OR`.

`search-bookmarks.ts` uses Node's `parseArgs`, which reads an unquoted
`-crypto` as an unknown option. The error message shows the quoted form to
type instead.

### Ranking: `rankScore`

BM25 alone ranks a 2019 reply with 3 likes the same as a widely shared post
from last month if the wording matches equally well. Keyword results are
reordered by:

```
score = relevance × (1 + 0.1 × ln(1 + likes)) × 0.5^(age in days / 365)
```

`relevance` is `-bm25`, so higher is better. The likes term grows slowly:
100 likes gives ×1.46, 1,000 gives ×1.69, 10,000 gives ×1.92. Age halves
the score every year. A missing or future date counts as age 0.

FTS5 can't sort by this formula, so the query fetches the best
`max(limit × 5, 200)` rows by BM25 and reorders those. A bookmark has to be
in the BM25 top 200 to be ranked at all.

The constants are `LIKES_WEIGHT` and `HALF_LIFE_DAYS` in `bookmark-query.ts`.

### Filters

`filterSql` builds one parameterized `WHERE` clause that every search mode
shares, so `--from`, dates, likes, views, ticker, media, quotes and topic
behave the same in keyword, semantic, hybrid and `--like` searches. Date
filters are inclusive: `--until 2026-01-31` covers the whole day. With no
query, the CLI lists matching bookmarks newest first.

## Passages

Embedding models read a fixed number of tokens and silently ignore the rest.
The bge models stop at 512 tokens, about 1,800 characters of English and
fewer of tickers and numbers. Long posts are common in this collection (the
longest bookmark is 24,917 characters), so without splitting, the end of a
long thread could never match a search.

`build-db.ts` writes a `passages` table, and `embed-bookmarks.sh` embeds
passages rather than bookmarks:

- Content is the tweet text plus the quoted tweet's text. The username is
  left out: filters handle authors, and names would pull unrelated posts by
  one person together.
- Bookmarks up to 1,200 characters (`PASSAGE_CHARS`) are one passage.
  Longer ones are cut into 1,200-character pieces at the last whitespace in
  the second half of the window, overlapping by about 200 characters
  (`PASSAGE_OVERLAP`) so a sentence cut at a boundary is whole in one of the
  two pieces.
- A bookmark's first passage has the bookmark's own ID; later ones are
  `<id>#2`, `<id>#3` and so on. That keeps `--like <id>` and the topic join
  working with a plain ID lookup.

The result is 39,987 passages for 35,684 bookmarks; 2,161 bookmarks have more
than one, and the longest has 25. In one test, a long thread whose relevant
part came late moved from #200 to #3 once passages were in place.

1,200 characters rather than about 1,800 leaves room for text that tokenizes
poorly, such as tickers, numbers and URLs.

## Semantic search

### Embedding

Vectors come from [`llm`](https://llm.datasette.io/) with the
`llm-sentence-transformers` plugin. `llm embed-multi` stores a content hash
per row and skips rows whose text hasn't changed, which makes re-runs after a
scrape take under a minute. It stores each vector as packed little-endian
float32; `decodeVector` copies the bytes before viewing them as a
`Float32Array`, because a SQLite blob isn't guaranteed to be 4-byte aligned.

The collection records its model name. The search CLI reads that name and
embeds the query with the same model, so the stored vectors and the query
vector always match. `embed-bookmarks.sh` refuses to add a second model's
vectors to an existing collection.

### Query prefix

BGE models retrieve better when a search query, but not the stored text,
starts with `Represent this sentence for searching relevant passages: `.
`QUERY_PREFIXES` maps model IDs to their prefix; `queryText` adds it. Models
not in the table get the plain query.

### Query vector cache

`llm embed` starts Python and torch on every call, which takes about 6–7
seconds. Query vectors are cached in `data/query-cache.db`, keyed by
`(model, query text)`, so running the same query again with different
filters takes about 0.2 seconds. The key includes the model, so a model
switch never returns an old vector. If the cache can't be opened or written,
the CLI prints a warning and embeds without it.

### Scoring

Search is exact: `nearest` loads every passage vector that passes the
filters and computes cosine similarity in TypeScript. With 39,987 vectors a
cached semantic search finishes in about 0.2 seconds, so an approximate index
isn't needed. `sqlite-vec` was ruled out because macOS's system SQLite blocks
extensions, which would mean loading Homebrew SQLite through
`Database.setCustomSQLite`, plus adding the repo's first npm dependency.

A bookmark's score is its best passage's score. The alternative, averaging
passages, would penalize a long thread for having parts that are about
something else.

`--like <id>` uses the stored vector of the bookmark's first passage and
leaves the bookmark itself out of the results.

### Missing embeddings

New bookmarks have no vectors until `embed-bookmarks.sh` runs, and a
semantic search would leave them out without any sign. `embeddingStatus`
counts bookmarks with any unembedded passage, and the CLI prints a warning
with the fix whenever that count is above zero.

## Hybrid search

`--hybrid` runs a keyword search and a semantic search, each for the top 200,
and merges them with reciprocal rank fusion: each list adds
`1 / (60 + rank)` for every bookmark it returns. RRF uses ranks only, so it
doesn't need BM25 scores and cosine similarities to be on the same scale.
k = 60 is the value from the original RRF paper; a larger k flattens the
difference between rank 1 and rank 20.

The keyword half ORs the words instead of ANDing them. People type questions
into hybrid search: "is the AI capex bubble going to burst" matches 0
bookmarks when every word is required. With OR, BM25 still ranks bookmarks
with more and rarer matching words first, and the semantic half covers
meaning. Plain keyword search keeps AND, since there you're narrowing.

## Reranking

`--rerank` sends the top 50 candidates (`RERANK_POOL`) from any search mode
to `rerank.py`, which scores each `(query, bookmark)` pair with the
`BAAI/bge-reranker-base` cross-encoder. An embedding model encodes the query
and the bookmark separately; a cross-encoder reads them together, so it
judges relevance better but has to run once per candidate at search time.

It runs as a `uv run` subprocess that loads the model each time, which adds
several seconds per search. That's why it's opt-in. Candidates go in and
scores come out as JSON on stdin and stdout, with IDs as strings.

## Counting over time

`--count-by month|year` counts the bookmarks matching a keyword query and
filters, grouped by the tweet's `created_at`. It fills months or years with
no matches with 0 between the first and last period, so a quiet stretch
shows as zeros rather than disappearing from the chart. It only works with
keyword search and filters: semantic search returns a ranked top N, not a
set of matches, so there is nothing to count.

## Topics

`analyze_topics.py` fits [BERTopic](https://maartengr.github.io/BERTopic/) on
the stored embeddings and writes `topics.db`. It reuses the vectors from
`embeddings.db` rather than embedding again, using each bookmark's first
passage.

The pipeline and the choices in it:

1. **UMAP** reduces the vectors to 5 dimensions (`n_neighbors=15`,
   `min_dist=0`, cosine, `random_state=42`).
2. **HDBSCAN** clusters them with `min_cluster_size` 40
   (`--min-topic-size`). The default "eom" cluster selection put 34,867 of
   35,684 bookmarks into one cluster, so this uses "leaf", which finds many
   small topics but leaves most bookmarks as outliers.
3. **Outlier reassignment** (`reassign_outliers`): an outlier joins its
   nearest topic when it is at least as similar to that topic's centroid as
   the 10th-percentile member is (`REASSIGN_PERCENTILE`). On 2026-10-19 this
   moved 20,630 bookmarks into topics and left 4,569 (13%) as topic -1.
   Their `probability` is NULL, because HDBSCAN's probability describes the
   original clustering, in which they were outliers.
4. **Topic terms** come from c-TF-IDF over the text of each topic's
   bookmarks:
   - The text has @handles and t.co links removed first (`clean_for_terms`).
     Both repeat inside one topic and rarely elsewhere, so c-TF-IDF ranked
     them as top terms. The clustering itself uses the embeddings, so this
     only changes the term lists.
   - Stop words are scikit-learn's English list plus `EXTRA_STOP_WORDS`:
     contractions written without apostrophes (`dont`, `im`) and filler such
     as `amp`, `just` and `like` that topped several topics.
   - `min_df` is 1. BERTopic fits the vectorizer on one document per topic,
     so `min_df` counts topics, and any higher value would drop words that
     appear in only one topic, which are its most distinctive.
   - Terms include two-word phrases (`ngram_range=(1, 2)`).

The result was 73 topics on 2026-10-19. Every refit renumbers the topics, so
a topic number is only good until the next refit. `build_info` records the
parameters each `topics.db` was built with.

`topic_months` counts each topic's bookmarks by tweet month (`created_at`),
not `captured_at`, for the October 2025 reason described above.
`--topic N --count-by month` gives the same trend with other filters
applied.

## Errors and setup messages

Every part that depends on something optional says which command fixes it,
instead of failing with a stack trace:

| Situation | Message points to |
|---|---|
| No `bookmarks.db`, or no `passages` table | `bun build-db.ts` |
| No `embeddings.db`, or an empty one | `./embed-bookmarks.sh` |
| Some bookmarks not embedded | `./embed-bookmarks.sh` (warning; results still print) |
| `llm` not installed | the `uv tool install` command |
| No `topics.db` with `--topic` or `--list-topics` | `uv run analyze_topics.py` |
| `uv` missing for `--rerank` | the uv install page |
| Vector length mismatch | `./embed-bookmarks.sh` |

## Tuning knobs

| Constant | File | Value | Effect |
|---|---|---|---|
| `BM25_WEIGHTS` | `bookmark-query.ts` | 1, 0.5, 2, 1 | weight of text, quoted text, username, display name |
| `LIKES_WEIGHT` | `bookmark-query.ts` | 0.1 | how much likes lift keyword results |
| `HALF_LIFE_DAYS` | `bookmark-query.ts` | 365 | how fast keyword results fade with age |
| `RRF_K` | `bookmark-query.ts` | 60 | flatness of hybrid fusion |
| `HYBRID_POOL` | `bookmark-query.ts` | 200 | candidates from each half of hybrid search |
| `QUERY_PREFIXES` | `bookmark-query.ts` | BGE prefix | per-model query instruction |
| `RERANK_POOL` | `search-bookmarks.ts` | 50 | candidates the cross-encoder rescores |
| `PASSAGE_CHARS` | `build-db.ts` | 1,200 | passage length; tied to the model's token window |
| `PASSAGE_OVERLAP` | `build-db.ts` | 200 | overlap between passages |
| `MODEL` | `embed-bookmarks.sh` | bge-base | see [embedding-models.md](embedding-models.md) |
| `--min-topic-size` | `analyze_topics.py` | 40 | smaller gives more, finer topics |
| `UMAP_PARAMS` | `analyze_topics.py` | see above | topic shape |
| `REASSIGN_PERCENTILE` | `analyze_topics.py` | 10 | lower moves more outliers into topics |
| `EXTRA_STOP_WORDS` | `analyze_topics.py` | list | words kept out of topic terms |

After changing a passage setting, run `bun build-db.ts` and
`./embed-bookmarks.sh`; `llm` re-embeds only passages whose text changed.
After changing a topic setting, refit with `uv run analyze_topics.py`.

## Known limitations

- **Keyword ranking only sees the BM25 top 200.** A bookmark with weak text
  relevance but many likes can't reach the results.
- **`--like` uses only the first passage** of a long bookmark.
- **Topics use only the first passage** of the 2,161 long bookmarks.
- **Bookmark dates are approximate.** `captured_at` is the earliest scrape
  that saw a bookmark, and for most of the collection that was the first
  scrape.
- **Only about 40 bookmarks contain CJK, kana or Hangul text**, and the
  English-only model handles them poorly.
- **The first query of each new wording takes about 7 seconds**, almost all
  of it starting `llm`.

## Tests

`bun test` covers `build-db.ts` (schema, entities, tickers, passages, atomic
rebuild), `bookmark-query.ts` (query parsing, filters, ranking, cosine,
passages, fusion, counting) and `search-bookmarks.ts` end to end, with
`LLM_BIN` and `RERANK_BIN` pointing at fake scripts so no model loads. The
Python tests cover the reranker's input and output, loading embeddings,
outlier reassignment, term cleaning, probabilities and `topics.db` writing,
without loading BERTopic or a model:

```bash
bun test
uv run --python 3.13 --with pytest --with numpy pytest tests -q
```

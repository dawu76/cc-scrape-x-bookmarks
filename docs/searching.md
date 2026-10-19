# Searching Your Bookmarks

How to find, filter, count and browse bookmarks with `search-bookmarks.ts`,
Datasette and SQL. For how search works inside, see
[search-internals.md](search-internals.md).

## Before you start

The search tools read databases built from `data/x-bookmarks-latest.json`.
Build them once, and again after every scrape (CLAUDE.md Step 10 does this):

```bash
bun build-db.ts            # keyword search and filters; about a second
./embed-bookmarks.sh       # search by meaning; ~13 min the first time, under a minute after
uv run analyze_topics.py   # topics; optional, about 40 seconds
```

What each one makes possible:

| You ran | You can use |
|---|---|
| `bun build-db.ts` | keyword search, filters, `--count-by`, Datasette, SQL |
| `./embed-bookmarks.sh` | also `--semantic`, `--hybrid`, `--like` |
| `uv run analyze_topics.py` | also `--list-topics`, `--topic` |

`embed-bookmarks.sh` needs `llm` once:
`uv tool install --python 3.13 llm --with llm-sentence-transformers`.
`--rerank` and topics need [uv](https://docs.astral.sh/uv/).

Run everything from the repo root.

## Quick start

```bash
bun search-bookmarks.ts "capex"                                  # keyword
bun search-bookmarks.ts "capex -crypto" --since 2026-01-01       # with exclusion and a filter
bun search-bookmarks.ts --semantic "europe energy crisis"        # by meaning
bun search-bookmarks.ts --hybrid "is the AI capex bubble going to burst" --rerank
bun search-bookmarks.ts --from dampedspring --min-likes 500      # no query: newest first
bun search-bookmarks.ts "tariffs" --count-by year                # trend
```

## Choosing a search mode

| Mode | Use it when | Speed |
|---|---|---|
| keyword (default) | You know words or a name that will be in the text | instant |
| `--semantic "text"` | You know the idea but not the wording | ~7 s for a new query, 0.2 s repeated |
| `--hybrid "text"` | You're asking a question in plain words, or aren't sure | same as semantic |
| `--like <id>` | You have one good bookmark and want more like it | instant |
| add `--rerank` | You want the best top 20 and can wait | adds several seconds |
| no query | You want to browse by filters only, newest first | instant |

Some things to know:

- **Keyword search needs every word** unless you write `OR`. A long question
  usually matches nothing; use `--hybrid` for questions.
- **Semantic search always returns results**, even when nothing is relevant:
  the nonsense query "zzqx flarp" still scores 0.56. Scores only say which
  results are closer, so read the top few before trusting the rest.
- **Hybrid search matches any of your words** on the keyword side, so a
  question works, and adds semantic results on top. It's the best default
  when you're unsure.
- **`--rerank` rescores the top 50** from whichever mode you used with a
  model that reads the query and each bookmark together. It helps most with
  `--hybrid` and questions.
- **A query's first semantic run takes about 7 seconds** while `llm` loads.
  Running it again, even with different filters or `--limit`, takes about
  0.2 seconds because the query's vector is cached. Changing any character of
  the query text means a new vector.

## Keyword syntax

| Write | Finds |
|---|---|
| `capex nvidia` | both words |
| `"rate cuts"` | the exact phrase |
| `semi*` | words starting with `semi` |
| `nvidia OR amd` | either word (`AND`, `OR`, `NOT` in capitals) |
| `-crypto` | excludes the word |
| `-"rate cuts"` | excludes the phrase |
| `-semi*` | excludes words starting with `semi` |

- Words match their stems: `chip` finds `chips`, `cut` finds `cuts`.
- Matching is case-insensitive, and punctuation is safe to type: `AT&T`,
  `it's` and unbalanced quotes all work.
- Search covers the tweet text, the quoted tweet's text, the username and
  the display name. Username matches rank highest, quoted text lowest.
- **Quote the whole query when it contains `-word`.** The shell passes
  `nvidia -crypto` as two arguments and `-crypto` looks like an option:
  write `bun search-bookmarks.ts "nvidia -crypto"`.
- `$NVDA` and `NVDA` match the same text. To find bookmarks that actually
  tag a ticker, use `--ticker NVDA`.
- Results are ordered by text match, lifted by likes and lowered by age
  (the score halves for every year since the tweet).

## Filters

Filters work with every mode, including no query.

| Option | Keeps bookmarks |
|---|---|
| `--from user` | by this author (no `@` needed, any case) |
| `--since 2026-01-01` | tweeted on or after this date |
| `--until 2026-03-31` | tweeted on or before this date (the whole day) |
| `--saved-since`, `--saved-until` | by bookmark date; see the caveat below |
| `--min-likes N` | with at least N likes |
| `--min-views N` | with at least N views |
| `--ticker NVDA` | that mention `$NVDA` (no `$` needed, any case) |
| `--media photo\|video\|any` | with photos, videos or GIFs, or either |
| `--quotes` | that are quote tweets |
| `--topic N` | in topic N (from `--list-topics`); `--topic=-1` for no topic |

Other options:

| Option | Does |
|---|---|
| `--limit N` | results to show; default 20 |
| `--json` | one JSON object per line instead of text |
| `--count-by month\|year` | counts instead of results (see Trends) |
| `--list-topics` | lists topics |
| `--db`, `--embeddings-db`, `--topics-db` | other database paths |
| `-h`, `--help` | usage |

Write negative numbers with `=`, as in `--topic=-1`.

**About `--saved-since` and `--saved-until`:** the bookmark date is when a
scrape first saw the bookmark. The first scrape saw about 28,000 bookmarks in
October 2025, so those all carry that date. These filters are only
meaningful for bookmarks saved after that.

## Reading the output

Text output, one block per result:

```
2026-05-03 @dampedspring ♥343 · 4.113
Timeless and universal really bullish equity drivers 1. Companies don't need …
https://x.com/dampedspring/status/2050947719493988773
```

That's the tweet date, author, likes and score, then the text (with a quoted
tweet as `[quoting @user: …]`, cut at 280 characters) and the link.

With `--json`, each line is one object:

| Field | Meaning |
|---|---|
| `id` | tweet ID, as a string (it's too large for a JSON number) |
| `url` | link to the tweet |
| `username`, `displayName` | author |
| `text` | full tweet text |
| `quotedUsername`, `quotedText` | the quoted tweet, or `null` |
| `createdAt` | tweet time, ISO 8601 |
| `capturedAt` | when a scrape first saw it (see the caveat above) |
| `likes`, `views` | engagement at the last scrape |
| `score` | ranking score; higher is better |

`score` means something different in each mode, so compare it only within one
search:

| Mode | `score` |
|---|---|
| keyword | text match × likes boost × age decay; no fixed range |
| `--semantic`, `--like` | cosine similarity, about 0.3 to 0.9 in practice |
| `--hybrid` | rank fusion, at most about 0.033 |
| `--rerank` | the reranker's relevance score |
| no query | always 0 |

`--json` output works with `jq`:

```bash
bun search-bookmarks.ts "capex" --limit 100 --json | jq -r '.url'
bun search-bookmarks.ts --semantic "fed pivot" --limit 50 --json | jq -s 'map(.likes) | add'
```

If nothing matches, the command prints nothing.

## Common tasks

### Find more like a bookmark

Get its ID from a result's `id` field or the number at the end of its URL,
then:

```bash
bun search-bookmarks.ts --like 2102424935213781181 --limit 20
```

The bookmark itself is left out of its results. Filters apply, so
`--like <id> --since 2026-01-01` finds recent posts on the same subject.

### Browse by topic

```bash
bun search-bookmarks.ts --list-topics
# 49  1980  market, week, stocks, day, short, today, spy, long, time, qqq
#  ↑    ↑   top words
#  topic number, bookmark count

bun search-bookmarks.ts --topic 49 --min-likes 1000 --limit 50
```

Topics are listed largest first; `-1` (last) holds bookmarks that fit no
topic. **Topic numbers change every time `analyze_topics.py` runs**, so look
them up again after a refit and don't save them anywhere.

### Track a subject over time

```bash
bun search-bookmarks.ts "tariffs" --count-by year --since 2024-01-01
# 2024   13  █
# 2025  746  ████████████████████████████████████████
# 2026   63  ███

bun search-bookmarks.ts "nvidia OR nvda" --count-by month --min-likes 100
bun search-bookmarks.ts --topic 49 --count-by month      # a topic's trend
bun search-bookmarks.ts --from dampedspring --count-by year
```

Counts use the tweet date. Periods with no matches show as 0, so gaps are
visible. Add `--json` for `{"period": "2025-04", "count": 31}` lines.
`--count-by` works with keyword queries and filters, not with `--semantic`,
`--hybrid`, `--like` or `--rerank`, which return ranked lists rather than a
set to count.

### Get the best results for a question

```bash
bun search-bookmarks.ts --hybrid "what happens to banks when rates fall" --rerank --limit 20
```

Narrow with filters (`--since`, `--min-likes`) rather than raising
`--limit`.

### Summarize a subject with Claude

Ask Claude in this repo, for example "summarize what my bookmarks say about
AI capex in 2026". It runs the searches with `--json` and summarizes up to
about 200 results. Narrower questions with dates or authors give better
summaries than broad ones.

## Datasette

```bash
./view-db.sh    # opens http://127.0.0.1:8081
```

Datasette gives a browser view of `bookmarks.db` and `topics.db`: full-text
search on the bookmarks table, facets by author and quote, sorting by any
column, and a SQL box. It doesn't do semantic search. Stop it with Ctrl+C.

## SQL

For counts and questions the CLI doesn't cover, query the databases with
`sqlite3`:

```bash
sqlite3 -header -column data/bookmarks.db
```

Tables in `data/bookmarks.db`:

| Table | Holds |
|---|---|
| `bookmarks` | one row per bookmark: text, author, dates, metrics, quote fields, photo and video counts |
| `media` | one row per photo or video; `local_path` is the downloaded file, if any |
| `tickers` | one row per bookmark and `$TICKER` it mentions |
| `bookmarks_fts` | full-text index; use with `MATCH` |
| `passages` | the text pieces that get embedded |

`data/topics.db` has `topics`, `bookmark_topics` (bookmark to topic) and
`topic_months` (bookmarks per topic per tweet month).

Examples:

```sql
-- Most-bookmarked authors
SELECT username, count(*) AS n FROM bookmarks GROUP BY username ORDER BY n DESC LIMIT 20;

-- Most-mentioned tickers since 2026
SELECT t.ticker, count(*) AS n FROM tickers t JOIN bookmarks b ON b.id = t.bookmark_id
WHERE b.created_at >= '2026-01-01' GROUP BY t.ticker ORDER BY n DESC LIMIT 20;

-- Most-liked bookmarks matching a phrase
SELECT b.created_at, b.username, b.likes, b.url FROM bookmarks_fts
JOIN bookmarks b ON b.rowid = bookmarks_fts.rowid
WHERE bookmarks_fts MATCH '"rate cuts"' ORDER BY b.likes DESC LIMIT 20;

-- Bookmarks with downloaded photos from one author
SELECT b.url, m.local_path FROM media m JOIN bookmarks b ON b.id = m.bookmark_id
WHERE b.username = 'dampedspring' AND m.local_path IS NOT NULL;
```

To join topics, attach the file:

```sql
ATTACH 'data/topics.db' AS topics;
SELECT t.topic_id, t.terms, count(*) AS n
FROM topics.bookmark_topics bt JOIN topics.topics t USING (topic_id)
JOIN bookmarks b ON b.id = bt.bookmark_id
WHERE b.created_at >= '2026-01-01' GROUP BY t.topic_id ORDER BY n DESC LIMIT 10;
```

Store and compare IDs as text. They're larger than JavaScript numbers can
hold exactly.

## Troubleshooting

| You see | Do |
|---|---|
| `data/bookmarks.db not found` or `no passages table` | `bun build-db.ts` |
| `No embeddings found` | `./embed-bookmarks.sh` |
| `⚠️ N bookmarks have no embedding yet` | `./embed-bookmarks.sh`; results print, but leave those out |
| `llm is not installed` | `uv tool install --python 3.13 llm --with llm-sentence-transformers` |
| `No topics found` | `uv run analyze_topics.py` |
| `Unknown option. To exclude a word, quote the whole query` | put the query in quotes |
| `A search needs at least one term that isn't excluded` | add a word to search for alongside `-word` |
| A topic number shows the wrong bookmarks | topics were refit; run `--list-topics` again |
| New bookmarks don't show up | run Step 10 after the scrape: `bun build-db.ts`, then `./embed-bookmarks.sh` |

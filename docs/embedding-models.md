# Embedding Models

Which model `embed-bookmarks.sh` uses, what the alternatives cost, and how to
switch. The operational steps live in [CLAUDE.md](../CLAUDE.md) (Step 10).

## Current model

`BAAI/bge-base-en-v1.5` (768 dims, 512-token window), the default since
2026-10-19. Before that it was `BAAI/bge-small-en-v1.5` (384 dims, same
window).

All three BGE v1.5 English sizes read at most 512 tokens, which is why
`build-db.ts` splits bookmarks over 1,200 characters into passages
(`PASSAGE_CHARS`). A model with a different window needs that number
revisited.

Only about 40 of 35,684 bookmarks contain CJK, kana or Hangul text, so an
English-only model is fine.

## Measured cost

All numbers are from an Apple silicon Mac running on the GPU (`mps`), over
39,987 passages (mean 413 characters).

Full runs of `embed-bookmarks.sh`, which is what you wait for:

| Model | Dims | Full run | `embeddings.db` size |
|---|---|---|---|
| bge-small | 384 | about 4 min | 94 MB |
| bge-base | 768 | 12 min 35 s | 168 MB |
| bge-large | 1024 | not run; about 40 min estimated | about 210 MB estimated |

`bench_embeddings.py` encodes the same 1,000 randomly sampled passages with
each model and scales the time to the full table:

| Model | Run 1 (2026-10-18) | Run 2 (2026-10-19) |
|---|---|---|
| bge-small | 91 passages/s, ≈ 7.3 min | 246 passages/s, ≈ 2.7 min |
| bge-base | 27 passages/s, ≈ 24.5 min | 75 passages/s, ≈ 8.9 min |
| bge-large | 9 passages/s, ≈ 77.5 min | not run |

What to take from these:

- **The ratios between sizes are stable; absolute speed is not.** The same
  benchmark on the same machine ran 2.7× faster the second time. The cause
  wasn't found; other load on the machine during run 1 is the likely one. In both runs base was about
  3.3× slower than small, and large was 3× slower than base in run 1.
- **Real runs sit between the two benchmark runs.** `llm embed-multi` also
  hashes content and writes each vector to SQLite, so it runs slower than a
  pure encode on a quiet machine. To estimate a full run, take a real run's
  time and multiply by the ratio: bge-large ≈ 12.5 min × 3 ≈ 40 min.
- **Incremental runs are small for every size.** After a normal scrape only a
  few hundred passages are new, so a run takes under a minute with bge-base
  and about a minute with bge-large.

## Per-query cost does not depend on model size

Loading any of the three models takes 2.1 to 2.4 seconds. A new
`--semantic` or `--hybrid` query takes about 7 seconds with either bge-small
or bge-base, because most of that is starting `llm`, Python and torch. A
repeated query comes from `data/query-cache.db` in about 0.2 seconds.

Searching is a brute-force cosine scan over every passage vector, which stays
well under a second at this size even with 768 or 1,024 dims.

So model size costs you once, when you re-embed everything. It barely
changes how long searches take.

## Why bge-base and not bge-large

On the MTEB retrieval average from the BGE model card, bge-small scores 51.7,
bge-base 53.3 and bge-large 54.3. bge-base buys its 1.6 points for about 3×
the one-time embedding cost; bge-large's extra point costs another 3×, about
40 minutes per full run. `--rerank`
already rescores the top 50 candidates with a cross-encoder, which covers
most of what a larger embedding model would add at the top of the list.

## Switching models

Embed into a second file so search keeps working until the new vectors are
ready, then swap:

```bash
EMBED_MODEL=sentence-transformers/BAAI/bge-large-en-v1.5 \
  EMBEDDINGS_DB=./data/embeddings-new.db ./embed-bookmarks.sh
mv data/embeddings.db data/embeddings-old-backup.db
mv data/embeddings-new.db data/embeddings.db
uv run analyze_topics.py   # topics are fit on the embeddings, so refit them
```

The quick way is `rm data/embeddings.db` followed by
`EMBED_MODEL=<model> ./embed-bookmarks.sh`, but semantic search fails until
the run finishes.

Notes:

- `embed-bookmarks.sh` registers `sentence-transformers/*` models with `llm`
  the first time and refuses to add vectors from a second model to an
  existing collection.
- The search CLI reads the model name from `embeddings.db`, so it embeds
  queries with the right model with no code change. To roll back, move the
  backup file into place.
- The query cache is keyed by model and query text, so it never needs
  clearing.
- BGE models expect search queries to start with an instruction.
  `QUERY_PREFIXES` in `bookmark-query.ts` lists the models that get it. A
  model missing from that table gets the plain query, so add an entry if the
  model's card asks for a prefix.
- Topic numbers change on every refit.
- To make a model the default, change `MODEL` in `embed-bookmarks.sh` and the
  model name and timings in CLAUDE.md and this file.

## Measuring again

```bash
uv run bench_embeddings.py                          # small, base and large
uv run bench_embeddings.py BAAI/bge-base-en-v1.5 --sample 500
```

It reads `data/bookmarks.db` read-only and writes nothing. The first run of
each model downloads its weights from Hugging Face. Run it with the machine
otherwise idle, and compare models within one run rather than across runs.

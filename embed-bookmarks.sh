#!/bin/bash
# Embeds bookmarks into data/embeddings.db with llm. Re-runs only embed
# bookmarks whose text changed or is new: llm skips rows whose content hash
# it already has. Embeddings live apart from bookmarks.db because that file
# is rebuilt on every run.
set -euo pipefail

MODEL="${EMBED_MODEL:-sentence-transformers/BAAI/bge-small-en-v1.5}"
BOOKMARKS_DB="${BOOKMARKS_DB:-./data/bookmarks.db}"
EMBEDDINGS_DB="${EMBEDDINGS_DB:-./data/embeddings.db}"

if ! command -v llm >/dev/null 2>&1; then
  echo "❌ llm is not installed. Run: uv tool install llm --with llm-sentence-transformers" >&2
  exit 1
fi
if [ ! -f "$BOOKMARKS_DB" ]; then
  echo "❌ $BOOKMARKS_DB not found. Run: bun build-db.ts" >&2
  exit 1
fi

# llm-sentence-transformers only knows models it has been told about
if [[ "$MODEL" == sentence-transformers/* ]] && ! llm embed-models | grep -qF "$MODEL"; then
  llm sentence-transformers register "${MODEL#sentence-transformers/}"
fi

# Vectors from two models can't be compared, so never mix them in one collection
if [ -f "$EMBEDDINGS_DB" ]; then
  existing=$(sqlite3 "$EMBEDDINGS_DB" "select model from collections where name = 'bookmarks'" 2>/dev/null || true)
  if [ -n "$existing" ] && [ "$existing" != "$MODEL" ]; then
    echo "❌ $EMBEDDINGS_DB was built with $existing, not $MODEL." >&2
    echo "   To switch models, delete it and run this again: rm $EMBEDDINGS_DB" >&2
    exit 1
  fi
fi

llm embed-multi bookmarks -m "$MODEL" -d "$EMBEDDINGS_DB" \
  --attach bm "$BOOKMARKS_DB" --batch-size 64 \
  --sql "select id, text || coalesce(char(10) || char(10) || quoted_text, '') as content from bm.bookmarks"

count=$(sqlite3 "$EMBEDDINGS_DB" "select count(*) from embeddings e join collections c on c.id = e.collection_id where c.name = 'bookmarks'")
echo "✅ Embeddings: $count in $EMBEDDINGS_DB"

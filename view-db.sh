#!/bin/bash
# Browse the search databases in Datasette: full-text search, facets and SQL.
# Port 8081, so it can run next to view-bookmarks.sh on 8080.
set -euo pipefail
# Paths below are relative to the repo, wherever this is run from
cd "$(dirname "$0")"

PORT=8081
if lsof -i :$PORT >/dev/null 2>&1; then
  echo "❌ Port $PORT is already in use. Stop the other process first (lsof -i :$PORT)."
  exit 1
fi
if [ ! -f data/bookmarks.db ]; then
  echo "❌ data/bookmarks.db not found. Run: bun build-db.ts"
  exit 1
fi

databases=(data/bookmarks.db)
[ -f data/topics.db ] && databases+=(data/topics.db)

echo "🚀 Starting Datasette on http://127.0.0.1:$PORT (Ctrl+C to stop)"
exec uvx --from 'datasette<1' datasette "${databases[@]}" --metadata datasette-metadata.json -p $PORT --open

# /// script
# requires-python = ">=3.11,<3.14"
# dependencies = ["bertopic>=0.16", "numpy", "scikit-learn", "umap-learn", "hdbscan"]
# ///
"""Groups bookmarks into topics with BERTopic, using the embeddings that
embed-bookmarks.sh stored, and writes data/topics.db.

Every run refits from scratch, so topic IDs change between runs. Topic -1
holds bookmarks that fit no topic.

HDBSCAN's default "eom" selection put 34,867 of 35,684 bookmarks in one
cluster (2026-10-18), so this uses "leaf", which finds many small topics but
leaves most bookmarks as outliers. reassign_outliers then moves an outlier
into its nearest topic when it is as close as that topic's own members.

Usage: uv run analyze_topics.py [--min-topic-size 40]
"""
import argparse
import json
import os
import re
import sqlite3
import sys
import time
from collections import Counter
from datetime import datetime, timezone

import numpy as np

UMAP_PARAMS = {"n_neighbors": 15, "n_components": 5, "min_dist": 0.0, "metric": "cosine", "random_state": 42}
# BERTopic fits this on one document per topic, so min_df counts topics; anything
# above 1 would drop the words that appear in only one topic, its most distinctive ones.
VECTORIZER_PARAMS = {"min_df": 1, "ngram_range": (1, 2)}
# Added to scikit-learn's English list: apostrophe-less contractions and filler
# that showed up as top terms in several topics (2026-10-18)
EXTRA_STOP_WORDS = ["dont", "im", "ive", "youre", "thats", "doesnt", "didnt", "isnt", "cant", "wont",
                    "just", "like", "think", "really", "amp", "https"]
# An outlier joins its nearest topic if it is at least as similar to the topic's
# centroid as this percentile of the topic members are to theirs
REASSIGN_PERCENTILE = 10


def load_inputs(bookmarks_db: str, embeddings_db: str, collection: str = "bookmarks"):
    """Returns ids, docs, an n x d float32 matrix and YYYY-MM tweet months,
    for bookmarks that have embeddings, all in the same order."""
    db = sqlite3.connect(bookmarks_db)
    db.execute("ATTACH DATABASE ? AS emb", (embeddings_db,))
    rows = db.execute("""
        SELECT b.id, b.text, b.quoted_text, b.created_at, e.embedding
        FROM bookmarks b
        JOIN emb.embeddings e ON e.id = b.id
        JOIN emb.collections c ON c.id = e.collection_id AND c.name = ?
        ORDER BY b.rowid""", (collection,)).fetchall()
    db.close()

    ids = [str(r[0]) for r in rows]
    # A bookmark's first passage has the bookmark's ID, so the join above uses
    # it; for the few long bookmarks that is their first 1,200 characters.
    # docs keep the full text, which only picks topic terms.
    docs = [r[1] + (f"\n\n{r[2]}" if r[2] else "") for r in rows]
    # llm stores vectors as little-endian float32
    embeddings = np.array([np.frombuffer(r[4], dtype="<f4") for r in rows], dtype=np.float32)
    # Tweet date: captured_at puts most of the collection in 2025-10, the first scrape
    months = [r[3][:7] if r[3] else None for r in rows]
    return ids, docs, embeddings, months


def reassign_outliers(embeddings, topics, percentile: float = REASSIGN_PERCENTILE) -> list[int]:
    labels = np.asarray(topics)
    topic_ids = sorted(set(labels.tolist()) - {-1})
    if not topic_ids:
        return labels.tolist()
    norm = embeddings / np.linalg.norm(embeddings, axis=1, keepdims=True)
    centroids = np.array([norm[labels == t].mean(axis=0) for t in topic_ids])
    centroids /= np.linalg.norm(centroids, axis=1, keepdims=True)

    members = labels != -1
    own = np.searchsorted(topic_ids, labels[members])
    threshold = np.percentile((norm[members] * centroids[own]).sum(axis=1), percentile)

    result = labels.copy()
    outliers = np.flatnonzero(labels == -1)
    sims = norm[outliers] @ centroids.T
    best = sims.argmax(axis=1)
    close = sims[np.arange(len(outliers)), best] >= threshold
    result[outliers[close]] = np.asarray(topic_ids)[best[close]]
    return result.tolist()


# @handles and t.co links occur often inside one topic and almost nowhere else,
# so c-TF-IDF ranks them as top terms. (?<!\w) keeps emails like me@example.com.
NOISE = re.compile(r"(?<!\w)@\w+|https?://t\.co/\S*")


def clean_for_terms(doc: str) -> str:
    """Text used only to pick topic terms; clustering uses the stored embeddings."""
    return " ".join(NOISE.sub(" ", doc).split())


def clear_reassigned_probabilities(probs, before, after) -> list:
    """HDBSCAN's probability means nothing for an outlier that reassign_outliers
    moved into a topic, so those get None (NULL in topics.db)."""
    return [None if b == -1 and a != -1 else p for p, b, a in zip(probs, before, after)]


def vectorizer():
    from sklearn.feature_extraction.text import ENGLISH_STOP_WORDS, CountVectorizer

    return CountVectorizer(stop_words=sorted(ENGLISH_STOP_WORDS.union(EXTRA_STOP_WORDS)), **VECTORIZER_PARAMS)


def fit_topics(docs, embeddings, min_topic_size: int):
    """Returns per-bookmark topics and probabilities, plus label, terms and
    representative doc indexes for each topic."""
    from bertopic import BERTopic
    from hdbscan import HDBSCAN
    from umap import UMAP

    model = BERTopic(
        umap_model=UMAP(**UMAP_PARAMS),
        hdbscan_model=HDBSCAN(min_cluster_size=min_topic_size, metric="euclidean",
                              cluster_selection_method="leaf", prediction_data=True),
        vectorizer_model=vectorizer(),
    )
    hdbscan_topics, probs = model.fit_transform(docs, embeddings)
    topics = reassign_outliers(embeddings, hdbscan_topics)
    model.update_topics(docs, topics=topics, vectorizer_model=vectorizer())

    # BERTopic returns representative docs as text; map them back to positions
    first_index = {}
    for i, doc in enumerate(docs):
        first_index.setdefault(doc, i)

    info = {}
    for row in model.get_topic_info().itertuples():
        topic_id = int(row.Topic)
        words = model.get_topic(topic_id) or []
        info[topic_id] = {
            "label": "outliers" if topic_id == -1 else row.Name,
            "terms": [word for word, _ in words[:10]],
            "representative_indexes": [first_index[d] for d in (model.get_representative_docs(topic_id) or [])[:3]
                                       if d in first_index],
        }
    probabilities = [float(p) for p in probs] if probs is not None else [0.0] * len(docs)
    probabilities = clear_reassigned_probabilities(probabilities, hdbscan_topics, topics)
    return [int(t) for t in topics], probabilities, info


def write_results(topics_db: str, ids, topics, probs, topic_info: dict, months, build_info: dict | None = None):
    tmp = f"{topics_db}.tmp"
    if os.path.exists(tmp):
        os.remove(tmp)
    db = sqlite3.connect(tmp)
    try:
        db.executescript("""
            CREATE TABLE topics (topic_id INTEGER PRIMARY KEY, label TEXT NOT NULL, size INTEGER NOT NULL,
                                 terms TEXT NOT NULL, representative_ids TEXT NOT NULL);
            CREATE TABLE bookmark_topics (bookmark_id TEXT PRIMARY KEY, topic_id INTEGER NOT NULL, probability REAL);
            CREATE INDEX bookmark_topics_topic ON bookmark_topics(topic_id);
            CREATE TABLE topic_months (topic_id INTEGER, month TEXT, count INTEGER, PRIMARY KEY (topic_id, month));
            CREATE TABLE build_info (key TEXT PRIMARY KEY, value TEXT);
        """)
        sizes = Counter(topics)
        db.executemany("INSERT INTO topics VALUES (?, ?, ?, ?, ?)", [
            (t, info["label"], sizes.get(t, 0), json.dumps(info["terms"]),
             json.dumps([str(i) for i in info["representative_ids"]]))
            for t, info in topic_info.items()])
        db.executemany("INSERT INTO bookmark_topics VALUES (?, ?, ?)",
                       [(str(i), t, p) for i, t, p in zip(ids, topics, probs)])
        month_counts = Counter((t, m) for t, m in zip(topics, months) if m)
        db.executemany("INSERT INTO topic_months VALUES (?, ?, ?)",
                       [(t, m, n) for (t, m), n in month_counts.items()])
        db.executemany("INSERT INTO build_info VALUES (?, ?)",
                       [(k, str(v)) for k, v in (build_info or {}).items()])
        db.commit()
    finally:
        db.close()
    os.replace(tmp, topics_db)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--min-topic-size", type=int, default=40)
    parser.add_argument("--bookmarks-db", default="./data/bookmarks.db")
    parser.add_argument("--embeddings-db", default="./data/embeddings.db")
    parser.add_argument("--topics-db", default="./data/topics.db")
    args = parser.parse_args()

    for path, fix in ((args.bookmarks_db, "bun build-db.ts"), (args.embeddings_db, "./embed-bookmarks.sh")):
        if not os.path.exists(path):
            sys.exit(f"❌ {path} not found. Run: {fix}")

    started = time.time()
    ids, docs, embeddings, months = load_inputs(args.bookmarks_db, args.embeddings_db)
    if not ids:
        sys.exit("❌ No embedded bookmarks found. Run: ./embed-bookmarks.sh")
    topics, probs, info = fit_topics([clean_for_terms(d) for d in docs], embeddings, args.min_topic_size)
    for topic in info.values():
        topic["representative_ids"] = [ids[i] for i in topic.pop("representative_indexes")]

    outlier_share = topics.count(-1) / len(topics)
    write_results(args.topics_db, ids, topics, probs, info, months, {
        "min_topic_size": args.min_topic_size,
        "umap": json.dumps(UMAP_PARAMS),
        "hdbscan_selection": "leaf",
        "reassign_percentile": REASSIGN_PERCENTILE,
        "vectorizer": json.dumps(VECTORIZER_PARAMS),
        "extra_stop_words": json.dumps(EXTRA_STOP_WORDS),
        "n_docs": len(ids),
        "outlier_share": f"{outlier_share:.3f}",
        "built_at": datetime.now(timezone.utc).isoformat(),
    })
    k = len([t for t in info if t != -1])
    print(f"✅ {k} topics, {outlier_share:.0%} outliers, {len(ids)} bookmarks → {args.topics_db} "
          f"({time.time() - started:.0f}s)")


if __name__ == "__main__":
    main()

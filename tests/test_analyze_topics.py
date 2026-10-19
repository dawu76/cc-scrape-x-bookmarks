import json
import sqlite3
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from analyze_topics import clean_for_terms, clear_reassigned_probabilities, load_inputs, reassign_outliers, write_results  # noqa: E402

BIG_ID = "2111615777241530540"


def make_dbs(tmp_path):
    bookmarks_db = tmp_path / "bookmarks.db"
    db = sqlite3.connect(bookmarks_db)
    db.execute("CREATE TABLE bookmarks (id TEXT PRIMARY KEY, text TEXT, quoted_text TEXT, created_at TEXT, captured_at TEXT)")
    # captured_at is when a scrape first saw the bookmark, not the tweet date
    db.executemany("INSERT INTO bookmarks VALUES (?, ?, ?, ?, ?)", [
        (BIG_ID, "rate cuts", None, "2024-03-05T09:00:00.000Z", "2025-10-15T16:08:28.110Z"),
        ("b", "chips", "quoted chips", "2023-11-20T00:00:00.000Z", "2025-10-15T00:00:00.000Z"),
        ("c", "no embedding", None, "2023-01-01T00:00:00.000Z", "2025-10-15T00:00:00.000Z"),
    ])
    db.commit()
    db.close()

    embeddings_db = tmp_path / "embeddings.db"
    db = sqlite3.connect(embeddings_db)
    db.execute("CREATE TABLE collections (id INTEGER PRIMARY KEY, name TEXT, model TEXT)")
    db.execute("CREATE TABLE embeddings (collection_id INTEGER, id TEXT, embedding BLOB, PRIMARY KEY (collection_id, id))")
    db.execute("INSERT INTO collections VALUES (1, 'bookmarks', 'm')")
    db.executemany("INSERT INTO embeddings VALUES (1, ?, ?)", [
        (BIG_ID, struct.pack("<3f", 0.5, -1.0, 2.0)),
        ("b", struct.pack("<3f", 1.0, 0.0, 0.0)),
    ])
    db.commit()
    db.close()
    return str(bookmarks_db), str(embeddings_db)


def test_load_inputs_keeps_ids_and_skips_unembedded(tmp_path):
    ids, docs, embeddings, months = load_inputs(*make_dbs(tmp_path))
    assert ids == [BIG_ID, "b"]
    assert all(isinstance(i, str) for i in ids)
    assert docs == ["rate cuts", "chips\n\nquoted chips"]
    assert embeddings.dtype == np.float32
    assert embeddings.tolist() == [[0.5, -1.0, 2.0], [1.0, 0.0, 0.0]]
    assert months == ["2024-03", "2023-11"]


def test_write_results(tmp_path):
    topics_db = tmp_path / "topics.db"
    info = {
        0: {"label": "0_rate_cuts", "terms": ["rate", "cuts"], "representative_ids": ["b"]},
        -1: {"label": "outliers", "terms": [], "representative_ids": []},
    }
    write_results(str(topics_db), [BIG_ID, "b", "c"], [0, 0, -1], [0.9, 0.8, 0.0], info,
                  ["2026-10", "2026-10", "2026-09"], {"model": "m"})
    db = sqlite3.connect(topics_db)
    assert db.execute("SELECT bookmark_id, topic_id FROM bookmark_topics ORDER BY bookmark_id").fetchall() == [
        (BIG_ID, 0), ("b", 0), ("c", -1)]
    assert db.execute("SELECT topic_id, label, size FROM topics ORDER BY topic_id").fetchall() == [
        (-1, "outliers", 1), (0, "0_rate_cuts", 2)]
    assert json.loads(db.execute("SELECT representative_ids FROM topics WHERE topic_id = 0").fetchone()[0]) == ["b"]
    assert db.execute("SELECT topic_id, month, count FROM topic_months ORDER BY topic_id").fetchall() == [
        (-1, "2026-09", 1), (0, "2026-10", 2)]
    assert dict(db.execute("SELECT key, value FROM build_info").fetchall())["model"] == "m"
    assert not (tmp_path / "topics.db.tmp").exists()


def test_reassign_outliers_only_moves_close_outliers():
    a = [[1.0, 0.0, 0.0], [0.98, 0.2, 0.0], [0.98, -0.2, 0.0]]
    b = [[0.0, 1.0, 0.0], [0.2, 0.98, 0.0], [-0.2, 0.98, 0.0]]
    near_a = [0.99, 0.05, 0.0]
    far = [0.0, 0.0, 1.0]
    embeddings = np.array(a + b + [near_a, far], dtype=np.float32)
    topics = [0, 0, 0, 1, 1, 1, -1, -1]
    assert reassign_outliers(embeddings, topics) == [0, 0, 0, 1, 1, 1, 0, -1]


def test_reassign_outliers_without_topics_changes_nothing():
    embeddings = np.array([[1.0, 0.0], [0.0, 1.0]], dtype=np.float32)
    assert reassign_outliers(embeddings, [-1, -1]) == [-1, -1]


def test_reassigned_outliers_get_no_probability():
    before = [0, -1, -1, 1]
    after = [0, 0, -1, 1]
    assert clear_reassigned_probabilities([0.9, 0.0, 0.0, 0.7], before, after) == [0.9, None, 0.0, 0.7]


def test_clean_for_terms_drops_handles_and_tco_links():
    doc = "@dampedspring @BobEUnlimited_ agree, TGA drain https://t.co/PQ2Dn8x and http://t.co/a…"
    assert clean_for_terms(doc) == "agree, TGA drain and"


def test_clean_for_terms_keeps_emails_and_other_links():
    doc = "mail me@example.com, read https://fred.stlouisfed.org/x"
    assert clean_for_terms(doc) == doc
